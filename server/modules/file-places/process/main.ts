/**
 * The process behind the Files tab's "This computer" and "Servers", started by
 * CloudCLI (see file-places.service.ts) and reached only through it: RPCs at
 * /api/file-places/rpc/…, and uploads from the user's device over
 * /plugin-ws/cloudcli-files, since the RPCs pass on nothing but JSON.
 *
 * It listens on 127.0.0.1, which other accounts on this machine and web pages
 * open on it can reach too, so both are refused (see peer.ts and isFromPage).
 * Programs of the same user are not: they can read that user's files and keys
 * anyway. An open connection is used by its random id, which nothing lists.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';

import type { SftpConnectStep, PlaceUploadClientMessage, PlaceUploadServerMessage } from '@/shared/types.js';

import { Attempt, Connection } from './connection.js';
import { ParallelWriter, readAhead, writeFile } from './copy.js';
import { UserError, describeError, errorCode } from './errors.js';
import { LocalFiles, isPlainName, requirePlainName } from './files.js';
import type { FileSystem } from './files.js';
import { isOwnUser } from './peer.js';
import { deleteServer, findServer, listServers, saveServer } from './servers.js';
import { findConflicts } from './transfers.js';

/** Larger is not for editing in a browser. */
const MAX_EDIT_BYTES = 2 * 1024 * 1024;
/** Room for such a file written out as JSON. */
const MAX_BODY_BYTES = 6 * MAX_EDIT_BYTES + 64 * 1024;
const MAX_ATTEMPTS = 8;
const MAX_CONNECTIONS = 16;
const TICKET_LIFETIME_MS = 2 * 60_000;
/** The page stops sending when this much is not acknowledged; see uploadToPlace.ts in the client's file-places module. */
const MAX_UPLOAD_FRAME = 1024 * 1024;
/** A download nobody is taking any more: the host does not always say that the browser left. */
const STALLED_MS = 5 * 60_000;

const attempts = new Map<string, Attempt>();
const connections = new Map<string, Connection>();
const tickets = new Map<string, { connectionId: string; files: FileSystem; path: string; expires: number }>();

type Input = Record<string, unknown>;

/**
 * The machine this runs on, used like a server but without signing in: made
 * when first asked for and kept. It reaches what the user CloudCLI runs as
 * can, which is what CloudCLI's own terminal gives anyone signed in to it.
 */
let host: Connection | null = null;
async function hostConnection(): Promise<Connection> {
  if (!host) {
    const files = await LocalFiles.at('/');
    host = new Connection(os.hostname(), files, os.homedir(), null);
    connections.set(host.id, host);
  }
  return host;
}

function connectionOf(input: Input): Connection {
  const connection = connections.get(String(input.connectionId ?? ''));
  if (!connection) throw new UserError('Not connected any more', 'DISCONNECTED');
  return connection.touch();
}

/** An absolute path on the server, tidied. */
function remotePath(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0')) throw new UserError('That is not a full path');
  return path.posix.normalize(value).replace(/(.)\/$/, '$1');
}

async function sideOf(input: Input): Promise<{ files: FileSystem; target: string }> {
  if (input.side === 'project') {
    const files = await LocalFiles.at(input.root);
    const target = typeof input.path === 'string' && input.path ? input.path : files.rootPath;
    return { files, target };
  }
  return { files: connectionOf(input).files, target: remotePath(input.path) };
}

const hashOf = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

/** The contents of a file small enough to edit. */
async function readWhole(files: FileSystem, target: string): Promise<Buffer> {
  const info = await files.follow(target);
  if (!info) throw new UserError('It is not there any more', 'GONE');
  if (info.kind !== 'file') throw new UserError('Only files can be opened');
  if (info.size > MAX_EDIT_BYTES) throw new UserError('It is too large to edit here (over 2 MB).', 'TOO_LARGE');
  const file = await files.open(target, 'read');
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    // To its end, whatever its size says: files under /proc say 0.
    for (;;) {
      const chunk = await file.read(size, 32 * 1024);
      if (chunk.length === 0) return Buffer.concat(chunks);
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_EDIT_BYTES) throw new UserError('It is too large to edit here (over 2 MB).', 'TOO_LARGE');
    }
  } finally {
    await file.close().catch(() => undefined);
  }
}

async function withStep(attempt: Attempt, step: Promise<SftpConnectStep>): Promise<{ attemptId: string; step: SftpConnectStep }> {
  return { attemptId: attempt.id, step: await step };
}

const rpcs: Record<string, (input: Input) => Promise<unknown>> = {
  servers: () => listServers(),
  'servers/save': (input) => saveServer(input.server),
  'servers/delete': async (input) => { await deleteServer(input.id); },

  /** This machine. Opens in the folder asked for, while that is there. */
  async 'connect/host'(input) {
    const { id, name, home, files } = await hostConnection();
    const wanted = typeof input.path === 'string' && input.path.startsWith('/') ? input.path : '';
    const isThere = wanted !== '' && (await files.follow(wanted).catch(() => null))?.kind === 'dir';
    return { connectionId: id, name, home, path: isThere ? wanted : home };
  },

  async connect(input) {
    const server = await findServer(input.id);
    if (attempts.size >= MAX_ATTEMPTS || connections.size >= MAX_CONNECTIONS) throw new UserError('Too many connections are open; disconnect one first');
    const attempt: Attempt = new Attempt(server, (connection) => {
      connections.set(connection.id, connection);
      connection.onClosed = () => connections.delete(connection.id);
    }, () => attempts.delete(attempt.id));
    attempts.set(attempt.id, attempt);
    return withStep(attempt, attempt.next());
  },
  async 'connect/answer'(input) {
    const attempt = attempts.get(String(input.attemptId ?? ''));
    if (!attempt) throw new UserError('That sign-in is not open any more; connect again');
    return withStep(attempt, attempt.answer(input));
  },
  async 'connect/cancel'(input) { attempts.get(String(input.attemptId ?? ''))?.cancel(); },
  async disconnect(input) {
    const connection = connections.get(String(input.connectionId ?? ''));
    if (connection !== host) await connection?.shutDown();
  },

  async list(input) {
    const { files, target } = await sideOf(input);
    return { path: target, entries: await files.list(target) };
  },
  async mkdir(input) {
    const { files, target } = await sideOf(input);
    const place = files.join(target, requirePlainName(input.name));
    if (await files.lookUp(place)) throw new UserError('Something with that name is already there');
    await files.mkdir(place);
  },
  async read(input) {
    const { files, target } = await sideOf(input);
    const data = await readWhole(files, target);
    let text: string;
    try {
      if (data.includes(0)) throw new Error('binary');
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
      throw new UserError('It is not a text file.', 'BINARY');
    }
    return { text, hash: hashOf(data) };
  },
  /** Saves over the version that was opened (`hash`), or over whatever is there when that is null. */
  async write(input) {
    const { files, target } = await sideOf(input);
    if (typeof input.text !== 'string') throw new UserError('There is nothing to save');
    const data = Buffer.from(input.text, 'utf8');
    if (data.length > MAX_EDIT_BYTES) throw new UserError('It has become too large to save from here (over 2 MB)');
    if (input.hash !== null) {
      const now = await readWhole(files, target).catch((error) => {
        if (errorCode(error) === 'GONE') return null;
        throw error;
      });
      if (!now || hashOf(now) !== input.hash) throw new UserError('It has changed since you opened it', 'CHANGED');
    }
    await writeFile(files, target, { mode: 0o644, replace: true }, async (file) => {
      const writer = new ParallelWriter(file, () => undefined);
      try {
        await writer.write(data);
      } finally {
        await writer.finish();
      }
    });
    return { hash: hashOf(data) };
  },
  async create(input) {
    const { files, target } = await sideOf(input);
    const place = files.join(target, requirePlainName(input.name));
    await writeFile(files, place, { mode: 0o644, replace: false }, async () => undefined);
    return { path: place };
  },

  /** On a connection only (this machine's included), not in the project pane beside one. */
  async rename(input) {
    const { files } = connectionOf(input);
    const from = remotePath(input.path);
    await files.rename(from, files.join(files.parent(from), requirePlainName(input.name)));
  },
  async remove(input) {
    const connection = connectionOf(input);
    const targets = (Array.isArray(input.paths) ? input.paths : []).map(remotePath);
    for (const target of targets) {
      if (target === '/' || target === connection.home || connection.home.startsWith(`${target}/`)) {
        throw new UserError('The home folder and the folders above it are not deleted here');
      }
    }
    if (targets.length === 0) throw new UserError('Nothing is selected');
    return connection.transfers.remove(connection.files, targets);
  },

  /** Which names of an upload from the device are taken, asked about before it starts. */
  async conflicts(input) {
    const names = (Array.isArray(input.names) ? input.names : []).map(requirePlainName);
    return findConflicts(connectionOf(input).files, remotePath(input.directory), names);
  },

  /** Answers with the names already there when no choice about them was made. */
  async 'transfer/start'(input) {
    const connection = connectionOf(input);
    const project = await LocalFiles.at(input.root);
    const toServer = input.direction === 'toServer';
    const given = (Array.isArray(input.sources) ? input.sources : []).map(String);
    const sources = toServer ? given : given.map(remotePath);
    if (sources.length === 0) throw new UserError('Nothing is selected');
    const [from, to] = toServer ? [project, connection.files] : [connection.files, project];
    const destination = toServer ? remotePath(input.destination) : String(input.destination || project.rootPath);
    const names = sources.map((source) => from.nameOf(source));
    if (!names.every(isPlainName)) throw new UserError('That cannot be copied');
    const conflict = input.conflict === 'replace' || input.conflict === 'skip' ? input.conflict : null;
    if (!conflict) {
      const conflicts = await findConflicts(to, destination, names);
      if (conflicts.length > 0) return { conflicts };
    }
    return {
      transfer: connection.transfers.copy({
        // With nothing in the way, a file that turns up meanwhile is left alone.
        direction: toServer ? 'toServer' : 'toProject', from, to, sources, destination, conflict: conflict ?? 'skip',
      }),
    };
  },
  async transfers(input) { return connectionOf(input).transfers.list(); },
  async 'transfer/cancel'(input) { connectionOf(input).transfers.cancel(String(input.id)); },
  async 'transfers/clear'(input) { connectionOf(input).transfers.clearFinished(); },

  /** A short-lived link to one file, so that a download needs no connection id in its address. */
  async 'download/ticket'(input) {
    const connection = connectionOf(input);
    const { files, target } = await sideOf(input);
    const info = await files.follow(target);
    if (info?.kind !== 'file') throw new UserError('Only files can be downloaded');
    for (const [id, { expires }] of tickets) if (expires < Date.now()) tickets.delete(id);
    const ticket = crypto.randomBytes(24).toString('base64url');
    tickets.set(ticket, { connectionId: connection.id, files, path: target, expires: Date.now() + TICKET_LIFETIME_MS });
    return { ticket, size: info.size, name: files.nameOf(target) };
  },
};

// ── HTTP ──────────────────────────────────────────────────────────────────────

const reply = (response: http.ServerResponse, body: unknown, status = 200): void => {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
};

async function readInput(request: http.IncomingMessage): Promise<Input> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new UserError('That request is too large');
    chunks.push(chunk);
  }
  const input: unknown = size > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  return typeof input === 'object' && input !== null && !Array.isArray(input) ? input as Input : {};
}

async function sendDownload(ticketId: string, response: http.ServerResponse): Promise<void> {
  const ticket = tickets.get(ticketId);
  if (!ticket || ticket.expires < Date.now()) throw new UserError('This download link has expired', 'GONE');
  const connection = connectionOf({ connectionId: ticket.connectionId });
  await connection.stream(async (closing) => {
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, closing]);
    response.on('close', () => abort.abort());
    const file = await ticket.files.open(ticket.path, 'read');
    try {
      const { size } = await file.info();
      const name = encodeURIComponent(path.posix.basename(ticket.path)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
      response.writeHead(200, {
        // Never shown by the browser, whatever the file claims to be.
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename*=UTF-8''${name}`,
        'content-length': size,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      });
      for await (const chunk of readAhead(file, size, signal)) {
        // Writing after the browser has left asks for a wait that nothing would end.
        if (response.destroyed) return;
        if (!response.write(chunk)) {
          await new Promise<void>((resolve) => {
            const stalled = setTimeout(() => response.destroy(), STALLED_MS);
            const go = () => {
              clearTimeout(stalled);
              response.off('drain', go);
              response.off('close', go);
              resolve();
            };
            response.on('drain', go);
            response.on('close', go);
          });
        }
      }
      response.end();
    } finally {
      await file.close().catch(() => undefined);
    }
  });
}

/** The host sends neither header; a page reaching for this port sends the first, or a name of its own as the second. */
const isFromPage = (request: http.IncomingMessage): boolean => (
  request.headers.origin !== undefined || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(request.headers.host ?? '')
);

const server = http.createServer((request, response) => {
  void (async () => {
    if (isFromPage(request) || !await isOwnUser(request.socket)) {
      reply(response, { ok: false, code: 'FORBIDDEN', message: 'Forbidden' }, 403);
      return;
    }
    const route = new URL(request.url ?? '/', 'http://localhost').pathname.slice(1);
    const download = /^download\/([\w-]+)$/.exec(route);
    if (request.method === 'GET' && download) {
      await sendDownload(download[1], response);
      return;
    }
    const rpc = Object.hasOwn(rpcs, route) ? rpcs[route] : null;
    if (request.method !== 'POST' || !rpc) {
      reply(response, { ok: false, code: 'NOT_FOUND', message: 'Not found' }, 404);
      return;
    }
    reply(response, { ok: true, data: (await rpc(await readInput(request))) ?? null });
  })().catch((error) => {
    if (response.headersSent) {
      // Cut off, so that the browser reports a failed download, not a short file.
      response.destroy();
      return;
    }
    const code = errorCode(error);
    // The browser saves what a download answers, so a failed one must look failed.
    const status = request.method !== 'GET' ? 200 : code === 'GONE' ? 410 : 404;
    reply(response, { ok: false, code: typeof code === 'string' ? code : 'ERROR', message: describeError(error) }, status);
  });
});

// ── Uploads from the user's device ────────────────────────────────────────────

/** Frames of one socket, waited for one at a time; null once it has closed. */
function frameReader(socket: WebSocket): () => Promise<Buffer | PlaceUploadClientMessage | null> {
  const queue: (Buffer | PlaceUploadClientMessage | null)[] = [];
  let wake: (() => void) | null = null;
  const push = (item: Buffer | PlaceUploadClientMessage | null) => {
    queue.push(item);
    wake?.();
    wake = null;
  };
  socket.on('message', (data: Buffer, isBinary: boolean) => {
    if (isBinary) {
      push(data);
      return;
    }
    try {
      push(JSON.parse(data.toString()) as PlaceUploadClientMessage);
    } catch {
      socket.close();
    }
  });
  socket.on('close', () => push(null));
  socket.on('error', () => push(null));
  return async () => {
    while (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
    // The close stays in the queue, for whoever reads next.
    return queue[0] === null ? null : queue.shift()!;
  };
}

async function receiveUpload(
  start: Extract<PlaceUploadClientMessage, { type: 'start' }>,
  read: () => Promise<Buffer | PlaceUploadClientMessage | null>,
  say: (message: PlaceUploadServerMessage) => void,
): Promise<void> {
  const connection = connectionOf({ connectionId: start.connectionId });
  const { files } = connection;
  const target = files.join(remotePath(start.directory), requirePlainName(start.name));
  await connection.stream(async (closing) => {
    const isClosing = new Promise<null>((resolve) => { closing.addEventListener('abort', () => resolve(null), { once: true }); });
    await writeFile(files, target, { mode: 0o644, replace: start.conflict === 'replace' }, async (file) => {
      let received = 0;
      const writer = new ParallelWriter(file, (bytes) => {
        received += bytes;
        say({ type: 'ack', received });
      });
      say({ type: 'ready' });
      try {
        for (;;) {
          const frame = await Promise.race([read(), isClosing]);
          if (frame === null) throw new UserError('The upload was cut off');
          if (Buffer.isBuffer(frame)) {
            await writer.write(frame);
          } else if (frame.type === 'end') {
            break;
          } else {
            throw new UserError('Cancelled');
          }
        }
      } finally {
        await writer.finish();
      }
      if (writer.position !== start.size) throw new UserError('The upload is incomplete');
    });
    say({ type: 'done' });
  });
}

const sockets = new WebSocketServer({
  server, path: '/ws', maxPayload: MAX_UPLOAD_FRAME,
  verifyClient: ({ req }: { req: http.IncomingMessage }, answer: (isWelcome: boolean) => void) => {
    if (isFromPage(req)) answer(false);
    else void isOwnUser(req.socket).then(answer);
  },
});
sockets.on('connection', (socket) => {
  const read = frameReader(socket);
  const say = (message: PlaceUploadServerMessage) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  };
  // The host drops what the browser sends before it has reached this server,
  // so the page waits for this.
  say({ type: 'hello' });
  void (async () => {
    for (;;) {
      const frame = await read();
      if (frame === null) return;
      // Left over from an upload that has already failed.
      if (Buffer.isBuffer(frame) || frame.type !== 'start') continue;
      try {
        await receiveUpload(frame, read, say);
      } catch (error) {
        say(errorCode(error) === 'EXISTS' ? { type: 'exists' } : { type: 'error', message: describeError(error) });
      }
    }
  })();
});

// ── Lifetime ──────────────────────────────────────────────────────────────────

setInterval(() => {
  for (const connection of [...connections.values()]) {
    if (connection.isIdle) void connection.shutDown();
  }
}, 60_000).unref();

const stop = () => {
  // CloudCLI gives this process five seconds.
  void Promise.all([...connections.values()].map((connection) => connection.shutDown())).then(() => process.exit(0));
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  // The line CloudCLI waits for.
  console.log(JSON.stringify({ ready: true, port: typeof address === 'object' && address ? address.port : 0 }));
});
