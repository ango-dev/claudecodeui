import { lookup } from 'node:dns/promises';
import net from 'node:net';

import { isServerShuttingDown } from '@/modules/run-recovery/services/in-flight-run-tracker.service.js';

/** The pause between two tries while the network is not up yet. */
const RETRY_MS = 3_000;
/** A connection that takes longer than this counts as not up. */
const CONNECT_TIMEOUT_MS = 5_000;
/**
 * After this long the turns are started anyway. It only guards against a
 * check that can never pass, such as a firewall that lets the agents out by a
 * route this process does not know; a real outage is worth waiting out.
 */
const GIVE_UP_AFTER_MS = 6 * 60 * 60 * 1000;

type NetworkTarget = { host: string; port: number };

type AgentNetworkDependencies = {
  targets?: NetworkTarget[];
  canReach?: (target: NetworkTarget) => Promise<boolean>;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  isShuttingDown?: () => boolean;
};

/** The host and port of a URL, or null when it is unset or not a URL. */
function readTarget(url: string | undefined): NetworkTarget | null {
  if (!url?.trim()) {
    return null;
  }
  try {
    const { hostname, port, protocol } = new URL(url);
    // URL keeps an IPv6 host in brackets, which the resolver does not take.
    const host = hostname.replace(/^\[|\]$/g, '');
    return host ? { host, port: Number(port) || (protocol === 'http:' ? 80 : 443) } : null;
  } catch {
    return null;
  }
}

/**
 * What to try to reach: where the agents connect. Behind a proxy that is the
 * proxy, which looks names up itself; this machine may never be able to.
 * Any one of them answering shows that the network is up. Exported for the
 * run-recovery tests.
 */
export function readAgentNetworkTargets(env: NodeJS.ProcessEnv = process.env): NetworkTarget[] {
  const proxy = readTarget(env.HTTPS_PROXY || env.https_proxy);
  if (proxy) {
    return [proxy];
  }
  return [
    readTarget(env.ANTHROPIC_BASE_URL),
    { host: 'api.anthropic.com', port: 443 },
    { host: 'chatgpt.com', port: 443 },
    { host: 'oauth2.googleapis.com', port: 443 },
  ].filter((target) => target !== null);
}

/**
 * Whether a name resolves and its host takes a connection: DNS can be back
 * before the router's line is, and the agents need both. Exported for the
 * run-recovery tests.
 */
export async function canReachTarget({ host, port }: NetworkTarget): Promise<boolean> {
  try {
    // On its own and waited for: a lookup with no DNS server to ask holds one
    // of Node's few worker threads until it gives up, whoever stopped waiting.
    await lookup(host);
  } catch {
    return false;
  }
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (reached: boolean) => {
      socket.destroy();
      resolve(reached);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * Resolves once the agents' services can be reached, at once when they
 * already can.
 *
 * After a power cut this machine can be up before the network is: the router
 * is still dialling, or the DNS server (a Raspberry Pi, say) is still booting.
 * A turn started then fails to connect, and a failed turn is over: nothing
 * would resume it once the network came back.
 *
 * One target is tried at a time, in turn. Also resolves when the server shuts
 * down, for callers to check, and after GIVE_UP_AFTER_MS.
 *
 * Used by the server composition root before it resumes interrupted sessions
 * and starts sending queued and scheduled messages.
 */
export async function waitForAgentNetwork({
  targets = readAgentNetworkTargets(),
  canReach = canReachTarget,
  wait = (ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
  now = Date.now,
  isShuttingDown = isServerShuttingDown,
}: AgentNetworkDependencies = {}): Promise<void> {
  const startedAt = now();
  for (let attempt = 0; !isShuttingDown(); attempt += 1) {
    if (await canReach(targets[attempt % targets.length])) {
      if (attempt > 0) {
        console.log(`[RunRecovery] The network is up after ${Math.round((now() - startedAt) / 1000)} s; continuing.`);
      }
      return;
    }
    if (attempt === 0) {
      console.log('[RunRecovery] The network is not up yet (no DNS or no connection). Interrupted sessions and queued messages wait for it.');
    }
    if (now() - startedAt >= GIVE_UP_AFTER_MS) {
      console.warn('[RunRecovery] Still no connection to the agents\' services; continuing without it.');
      return;
    }
    await wait(RETRY_MS);
  }
}
