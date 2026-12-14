import type dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

import type { OutboundDeliveryAttempt } from '@/shared/types.js';

/**
 * The delivery machinery shared by the outbound notification channels (the
 * generic webhook and Discord): the destination address policy, one POST
 * attempt with a hard time budget, and a cap on deliveries in flight.
 *
 * Address policy (same as the voice proxy's server-side URLs): link-local and
 * other cloud metadata, unspecified, multicast and reserved addresses are
 * refused. IP literals are checked by `isBlockedDestinationHost`; hostnames
 * are checked on every resolved address at connect time, and the socket then
 * connects to the address that was checked, so a rebinding DNS answer cannot
 * swap it. Redirects are never followed. TLS certificates are always verified.
 */

// Response bodies are never read for content unless a caller asks; this much
// is drained (or kept) before the connection is dropped.
const MAX_RESPONSE_BYTES = 4096;

// IPv4 destinations a notification must never reach, as [network, prefix length].
const BLOCKED_IPV4_SUBNETS: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this network", incl. 0.0.0.0
  ['169.254.0.0', 16], // link-local, incl. AWS/GCP/Azure metadata
  ['100.100.100.200', 32], // Alibaba Cloud metadata (inside the allowed CGNAT 100.64/10)
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. 255.255.255.255
];

// IPv4-mapped IPv6 forms (::ffff:169.254.169.254, ::ffff:a9fe:a9fe) match the
// IPv4 rules on their own.
const blockedAddresses = new net.BlockList();
for (const [network, prefix] of BLOCKED_IPV4_SUBNETS) {
  blockedAddresses.addSubnet(network, prefix, 'ipv4');
  // The same IPv4 address reached through a NAT64 gateway (64:ff9b::/96).
  blockedAddresses.addSubnet(`64:ff9b::${network}`, 96 + prefix, 'ipv6');
}
blockedAddresses.addAddress('::', 'ipv6'); // unspecified
blockedAddresses.addSubnet('fe80::', 10, 'ipv6'); // link-local
blockedAddresses.addSubnet('ff00::', 8, 'ipv6'); // multicast
blockedAddresses.addAddress('fd00:ec2::254', 'ipv6'); // AWS instance metadata over IPv6
blockedAddresses.addAddress('fd20:ce::254', 'ipv6'); // GCP instance metadata over IPv6

function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return blockedAddresses.check(address, 'ipv4');
  if (family === 6) return blockedAddresses.check(address, 'ipv6');
  return false;
}

/**
 * Used by the webhook and Discord channels when a destination is saved and
 * before every attempt: true when the URL's host is an IP literal the policy
 * refuses. Hostnames return false here and are checked at connect time. The
 * URL parser has already normalized forms like 2852039166 or
 * 0251.0376.0251.0376 to dotted IPv4.
 */
export function isBlockedDestinationHost(url: URL): boolean {
  return isBlockedAddress(url.hostname.replace(/^\[|\]$/g, ''));
}

/**
 * Wraps a DNS lookup so a hostname that resolves to a blocked address fails
 * before the socket connects.
 */
function createGuardedLookup(resolveHost: typeof dns.lookup): net.LookupFunction {
  return (hostname, options, callback) => {
    resolveHost(hostname, options, (error, address, family) => {
      if (error) {
        callback(error, address, family);
        return;
      }

      // http.request asks for every address (`all: true`) when it races IPv4
      // and IPv6, and for a single one otherwise.
      const addresses = Array.isArray(address) ? address.map((entry) => entry.address) : [address];
      if (addresses.some((candidate) => isBlockedAddress(candidate))) {
        const blockedError: NodeJS.ErrnoException = new Error('Notification destination resolves to a blocked address');
        blockedError.code = 'EWEBHOOKBLOCKED';
        callback(blockedError, address, family);
        return;
      }

      callback(null, address, family);
    });
  };
}

function classifyStatus(status: number): Pick<OutboundDeliveryAttempt, 'status' | 'error' | 'retryable'> {
  if (status >= 200 && status < 300) {
    return { status, error: null, retryable: false };
  }
  if (status >= 300 && status < 400) {
    // Redirects are not followed: the Location is a destination nobody checked.
    return { status, error: 'redirect', retryable: false };
  }
  return { status, error: 'httpStatus', retryable: status === 408 || status === 429 || status >= 500 };
}

function classifyRequestError(error: NodeJS.ErrnoException): OutboundDeliveryAttempt {
  const code = typeof error.code === 'string' ? error.code : '';
  if (code === 'EWEBHOOKBLOCKED') {
    return { status: null, error: 'blockedAddress', retryable: false, headers: null, body: null };
  }
  if (/CERT|TLS|SSL|EPROTO|UNABLE_TO_|SIGNATURE/.test(code)) {
    return { status: null, error: 'tls', retryable: false, headers: null, body: null };
  }
  return { status: null, error: 'network', retryable: true, headers: null, body: null };
}

type PostOptions = {
  headers: Record<string, string>;
  timeoutMs: number;
  // Statuses whose (bounded) body the caller needs, e.g. Discord's 429. Every
  // other answer settles as soon as its headers arrive.
  readBodyFor?: (status: number) => boolean;
};

/**
 * Used by the webhook and Discord channels: builds the one-attempt POST they
 * share. `resolveHost` is injectable so tests can answer DNS themselves.
 * The returned function never rejects.
 */
export function createOutboundPoster(resolveHost: typeof dns.lookup) {
  const guardedLookup = createGuardedLookup(resolveHost);

  return function postOnce(url: URL, body: string, options: PostOptions): Promise<OutboundDeliveryAttempt> {
    return new Promise((resolve) => {
      let settled = false;
      const settle = (result: OutboundDeliveryAttempt) => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };

      const client = url.protocol === 'https:' ? https : http;
      // agent:false = a fresh connection per attempt, closed afterwards. TLS
      // certificates are verified (Node's default; there is no opt-out).
      const request = client.request(url, { method: 'POST', headers: options.headers, lookup: guardedLookup, agent: false }, (response) => {
        const classified = classifyStatus(response.statusCode ?? 0);
        const headers = { ...response.headers };
        const keepBody = options.readBodyFor?.(classified.status ?? 0) === true;
        const chunks: Buffer[] = [];
        let received = 0;
        const settleWithBody = () => settle({
          ...classified,
          headers,
          body: keepBody ? Buffer.concat(chunks).toString('utf8') : null,
        });
        if (!keepBody) {
          settleWithBody();
        }
        response.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (keepBody && received <= MAX_RESPONSE_BYTES) {
            chunks.push(chunk);
          }
          if (received > MAX_RESPONSE_BYTES) {
            settleWithBody();
            request.destroy();
          }
        });
        response.on('end', settleWithBody);
        // Destroying mid-body surfaces as an error on the response; it is expected.
        response.on('error', settleWithBody);
      });

      // One budget covers connect, TLS, headers and the drain.
      const timer = setTimeout(() => {
        settle({ status: null, error: 'timeout', retryable: true, headers: null, body: null });
        request.destroy();
      }, options.timeoutMs);
      timer.unref();

      request.on('error', (error: NodeJS.ErrnoException) => settle(classifyRequestError(error)));
      request.on('close', () => clearTimeout(timer));
      request.end(body);
    });
  };
}

/** Used by the webhook and Discord channels to wait out a retry backoff without holding the process open. */
export function waitForDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/**
 * Used by the webhook and Discord channels: deliveries still running, so a
 * burst cannot pile up sockets and timers without bound, and so tests can
 * wait for them.
 */
export function createInFlightTracker(maxInFlight: number) {
  const inFlight = new Set<Promise<unknown>>();

  return {
    isFull(): boolean {
      return inFlight.size >= maxInFlight;
    },

    track<T>(promise: Promise<T>): Promise<T> {
      inFlight.add(promise);
      const forget = () => {
        inFlight.delete(promise);
      };
      void promise.then(forget, forget);
      return promise;
    },

    /** Resolves once every delivery started so far has finished. */
    async waitForIdle(): Promise<void> {
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
    },
  };
}
