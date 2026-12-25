/**
 * Signing in to a server, one question at a time.
 *
 * An attempt runs until it needs the user (an unknown server key, a password,
 * a key's passphrase, a one-time code) and then waits, holding the half-open
 * connection, for the answer. Answers live in memory for that attempt only:
 * nothing typed here is stored or logged.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import ssh2 from 'ssh2';
import type { AnyAuthMethod, AuthenticationType, ParsedKey } from 'ssh2';

import type { SftpConnectStep, SftpServer } from '@/shared/types.js';

import { UserError, describeError, isMissing } from './errors.js';
import { RemoteFiles } from './files.js';
import type { FileSystem } from './files.js';
import { acceptKey, fingerprint, judgeKey, keyType, loadKnownKeys } from './hostKeys.js';
import type { KnownKey } from './hostKeys.js';
import { expandHome } from './servers.js';
import { Transfers } from './transfers.js';

const { Client, utils } = ssh2;

/** The keys ssh itself tries when none is named. */
const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa'];
/** How long the server may take over each step; time the user spends answering does not count. */
const NETWORK_TIMEOUT_MS = 20_000;
/** An unanswered question. Servers hang up after about two minutes themselves. */
const ANSWER_TIMEOUT_MS = 110_000;
const PASSWORD_TRIES = 3;
/** A connection nobody has used, with nothing being copied. */
const IDLE_TIMEOUT_MS = 30 * 60_000;
const CLEAN_UP_MS = 2_000;

/** One open session. Its id is given only to a tab that opened it. */
export class Connection {
  readonly id = crypto.randomBytes(24).toString('base64url');
  readonly transfers = new Transfers();
  private lastUsed = Date.now();
  /** Uploads and downloads of the user's device, which the transfer list does not hold. */
  private readonly streams = new Set<Promise<unknown>>();
  private readonly closing = new AbortController();
  /** Set by the server, which forgets the connection. */
  onClosed: () => void = () => undefined;

  constructor(
    readonly name: string,
    readonly files: FileSystem,
    readonly home: string,
    /** Ends the session underneath; null for this machine's own disk, which has none and never goes idle. */
    private readonly end: (() => void) | null,
  ) {}

  touch(): this {
    this.lastUsed = Date.now();
    return this;
  }

  get isIdle(): boolean {
    if (!this.end) return false;
    if (this.transfers.isBusy || this.streams.size > 0) this.touch();
    return Date.now() - this.lastUsed > IDLE_TIMEOUT_MS;
  }

  /** Runs an upload or download of the device, told to stop when the connection is being closed. */
  async stream<T>(work: (closing: AbortSignal) => Promise<T>): Promise<T> {
    const running = work(this.closing.signal);
    this.streams.add(running);
    try {
      return await running;
    } finally {
      this.streams.delete(running);
      this.touch();
    }
  }

  /** Cancels what is under way, gives it a moment to clear up its temporary files, and closes. */
  async shutDown(): Promise<void> {
    this.onClosed();
    this.closing.abort();
    this.transfers.cancelAll();
    await Promise.race([
      Promise.allSettled([...this.streams, this.transfers.finished()]),
      new Promise((resolve) => { setTimeout(resolve, CLEAN_UP_MS); }),
    ]);
    this.close();
  }

  close(): void {
    this.closing.abort();
    this.transfers.cancelAll();
    this.end?.();
    this.onClosed();
  }
}

type Answer = { accept?: unknown; secret?: unknown; answers?: unknown };

export class Attempt {
  readonly id = crypto.randomBytes(24).toString('base64url');
  private readonly client = new Client();
  private step: SftpConnectStep | null = null;
  private onStep: (() => void) | null = null;
  private onAnswer: ((answer: Answer | null) => void) | null = null;
  private networkTimer: ReturnType<typeof setTimeout> | null = null;
  private isOver = false;
  /** Why the last sign-in method did not work, for the message when none is left. */
  private keyProblem = '';

  constructor(
    private readonly server: SftpServer,
    private readonly onConnected: (connection: Connection) => void,
    private readonly onOver: () => void,
  ) {
    this.run().catch((error) => this.fail(describeError(error)));
  }

  /** The next thing to show the user, once there is one. */
  async next(): Promise<SftpConnectStep> {
    if (!this.step) await new Promise<void>((resolve) => { this.onStep = resolve; });
    return this.step!;
  }

  answer(answer: Answer): Promise<SftpConnectStep> {
    const waiting = this.onAnswer;
    if (!waiting) throw new UserError('That question is not open any more');
    this.onAnswer = null;
    this.step = null;
    waiting(answer);
    return this.next();
  }

  cancel(): void { this.fail('Cancelled'); }

  private show(step: SftpConnectStep): void {
    this.step = step;
    this.onStep?.();
    this.onStep = null;
  }

  private async ask(step: SftpConnectStep): Promise<Answer> {
    this.watchNetwork(false);
    const answer = await new Promise<Answer | null>((resolve) => {
      const timer = setTimeout(() => {
        this.onAnswer = null;
        resolve(null);
      }, ANSWER_TIMEOUT_MS);
      this.onAnswer = (given) => {
        clearTimeout(timer);
        resolve(given);
      };
      this.show(step);
    });
    if (this.isOver) throw new UserError('Cancelled');
    if (!answer) throw new UserError('It took too long to answer; connect again');
    this.watchNetwork(true);
    return answer;
  }

  private watchNetwork(on: boolean): void {
    if (this.networkTimer) clearTimeout(this.networkTimer);
    this.networkTimer = on && !this.isOver
      ? setTimeout(() => this.fail('The server did not answer in time'), NETWORK_TIMEOUT_MS)
      : null;
  }

  private end(step: SftpConnectStep): void {
    this.isOver = true;
    this.watchNetwork(false);
    const waiting = this.onAnswer;
    this.onAnswer = null;
    waiting?.(null);
    this.show(step);
    this.onOver();
  }

  private fail(message: string): void {
    if (this.isOver) return;
    this.end({ type: 'failed', message });
    this.client.end();
  }

  private async run(): Promise<void> {
    const { host, port, user, name } = this.server;
    const known = await loadKnownKeys(host, port);
    const { client } = this;
    this.watchNetwork(true);

    let connection: Connection | null = null;
    client.on('error', (error) => {
      const { level } = error as { level?: string };
      this.fail(level === 'client-authentication'
        ? this.keyProblem || `The server did not accept the sign-in for ${user}`
        : describeError(error, 'The connection failed'));
    });
    client.on('close', () => {
      connection?.close();
      this.fail('The server closed the connection');
    });
    client.on('ready', () => {
      // Every small request would otherwise wait up to 40 ms for the last answer's receipt.
      client.setNoDelay(true);
      this.watchNetwork(true);
      client.sftp((error, sftp) => {
        if (this.isOver) return;
        if (error) {
          this.fail('Signed in, but this server does not offer SFTP');
          return;
        }
        const files = new RemoteFiles(sftp);
        sftp.on('close', () => client.end());
        sftp.on('error', () => client.end());
        void (async () => {
          const home = await files.resolve('.');
          const wanted = this.server.startPath.replace(/^~(?=\/|$)/, home);
          const start = wanted ? await files.resolve(wanted).catch(() => home) : home;
          const isFolder = (await files.follow(start))?.kind === 'dir';
          if (this.isOver) return;
          connection = new Connection(name, files, home, () => {
            files.close();
            client.end();
          });
          this.onConnected(connection);
          this.end({ type: 'connected', connectionId: connection.id, name, path: isFolder ? start : home });
        })().catch((failure) => this.fail(describeError(failure)));
      });
    });

    client.connect({
      host,
      port,
      username: user,
      readyTimeout: 0,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      // As ssh does: ask for the kinds of key already on file, so a server
      // with several is not taken for one whose key has changed.
      algorithms: { serverHostKey: preferKnownTypes(known) },
      hostVerifier: (key: Buffer, verify: (isValid: boolean) => void) => {
        this.checkHostKey(known, key).then(() => verify(true), (error) => {
          this.fail(describeError(error));
          verify(false);
        });
      },
      authHandler: this.authenticate(user) as never,
    });
  }

  private async checkHostKey(known: KnownKey[], key: Buffer): Promise<void> {
    const { host, port } = this.server;
    const type = keyType(key);
    const verdict = judgeKey(known, key);
    if (verdict === 'trusted') return;
    if (verdict === 'revoked') throw new UserError('This server\'s key has been revoked, so it is not safe to connect');
    if (verdict === 'changed') {
      throw new UserError(
        `The key of ${host} is not the one on file (now ${type}, ${fingerprint(key)}). Someone may be intercepting the connection, `
        + 'or the server was reinstalled. If you know it was, remove its old line from ~/.ssh/known_hosts '
        + 'or ~/.claude-code-ui/plugin-data/sftp/known_hosts on the CloudCLI machine and connect again.',
      );
    }
    const { accept } = await this.ask({ type: 'hostKey', host: port === 22 ? host : `${host}:${port}`, keyType: type, fingerprint: fingerprint(key) });
    if (accept !== true) throw new UserError('Cancelled');
    await acceptKey(host, port, type, key);
    // Asked again each time the connection renews its keys.
    known.push({ type, key: key.toString('base64'), revoked: false });
  }

  /** The sign-in methods in order: keys, then a password, then whatever the server asks. */
  private authenticate(username: string) {
    const account = `${username}@${this.server.host}`;
    const methods = this.signInMethods(username, account);
    let allowed: AuthenticationType[] | null = null;
    return (methodsLeft: AuthenticationType[] | null, isPartial: boolean, use: (next: AnyAuthMethod | false) => void): void => {
      this.watchNetwork(true);
      allowed = methodsLeft;
      methods.next({ allowed: allowed ?? [], isPartial: isPartial === true }).then(
        ({ value }) => use(value || false),
        (error) => this.fail(describeError(error)),
      );
    };
  }

  private async* signInMethods(username: string, account: string): AsyncGenerator<AnyAuthMethod, false, { allowed: AuthenticationType[]; isPartial: boolean }> {
    // Asks for nothing, and brings back the list of what the server accepts.
    // (What the first `next` is given cannot be seen here; that one starts this.)
    let state = yield { type: 'none', username };
    let isPartial = false;
    const offers = (method: AuthenticationType) => state.allowed.includes(method);

    if (offers('publickey')) {
      for await (const key of this.keys()) {
        state = yield { type: 'publickey', username, key };
        isPartial ||= state.isPartial;
        if (state.isPartial || !offers('publickey')) break;
      }
    }
    let triedPassword = false;
    for (let attempt = 0; attempt < PASSWORD_TRIES && offers('password'); attempt += 1) {
      triedPassword = true;
      const { secret } = await this.ask({ type: 'password', account, retry: attempt > 0 });
      state = yield { type: 'password', username, password: String(secret ?? '') };
      isPartial ||= state.isPartial;
      if (state.isPartial) break;
    }
    // Either the only way to type a password here, or the second step after one.
    const asksQuestions = isPartial || !triedPassword;
    for (let attempt = 0; attempt < PASSWORD_TRIES && asksQuestions && offers('keyboard-interactive'); attempt += 1) {
      state = yield {
        type: 'keyboard-interactive',
        username,
        prompt: (title, instructions, _language, prompts, finish) => {
          if (prompts.length === 0) {
            finish([]);
            return;
          }
          this.ask({
            type: 'prompts',
            title,
            instructions,
            prompts: prompts.map(({ prompt, echo }) => ({ prompt, echo: echo === true })),
          }).then(({ answers }) => {
            const given = Array.isArray(answers) ? answers : [];
            finish(prompts.map((_prompt, index) => String(given[index] ?? '')));
          }, (error) => this.fail(describeError(error)));
        },
      };
    }
    // What a key could not do matters only when keys were the way in.
    if (isPartial || state.allowed.some((method) => method === 'password' || method === 'keyboard-interactive')) this.keyProblem = '';
    return false;
  }

  /** The private keys to try, each unlocked with its passphrase when it has one. */
  private async* keys(): AsyncGenerator<ParsedKey> {
    const { identityFile } = this.server;
    const candidates = identityFile
      ? [path.resolve(os.homedir(), expandHome(identityFile))]
      : DEFAULT_KEYS.map((name) => path.join(os.homedir(), '.ssh', name));
    let found = 0;
    for (const file of candidates) {
      let data: Buffer;
      try {
        data = await fs.readFile(file);
      } catch (error) {
        if (identityFile) this.keyProblem = `The key file ${identityFile} ${isMissing(error) ? 'does not exist' : 'cannot be read'} on the CloudCLI machine`;
        continue;
      }
      found += 1;
      const key = await this.unlock(path.basename(file), data, Boolean(identityFile));
      if (key) yield key;
    }
    if (!this.keyProblem) {
      this.keyProblem = found > 0
        ? `The server did not accept your key for ${this.server.user}`
        : 'This server only takes keys, and there is none in ~/.ssh on the CloudCLI machine';
    }
  }

  private async unlock(label: string, data: Buffer, isChosen: boolean): Promise<ParsedKey | null> {
    let parsed = parsePrivateKey(data);
    for (let attempt = 0; parsed instanceof Error && isLocked(parsed) && attempt < PASSWORD_TRIES; attempt += 1) {
      const { secret } = await this.ask({ type: 'passphrase', key: label, retry: attempt > 0 });
      // Left empty: go on without this key, to a password for instance.
      if (!secret) return null;
      parsed = parsePrivateKey(data, String(secret));
    }
    if (!(parsed instanceof Error)) return parsed;
    if (isChosen) {
      this.keyProblem = isLocked(parsed) ? `That passphrase does not open ${label}` : `${label} is not a private key that can be used here`;
    }
    return null;
  }
}

function parsePrivateKey(data: Buffer, passphrase?: string): ParsedKey | Error {
  // A file can hold several keys; the types leave that out.
  const result = utils.parseKey(data, passphrase) as ParsedKey | ParsedKey[] | Error;
  const key = Array.isArray(result) ? result[0] : result;
  if (key instanceof Error) return key;
  return key.isPrivateKey() ? key : new Error('Not a private key');
}

const isLocked = (error: Error): boolean => /passphrase|encrypted|integrity check|bad decrypt|decryption/i.test(error.message);

const HOST_KEY_ALGORITHMS = [
  'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa',
];

function preferKnownTypes(known: KnownKey[]): never {
  const types = new Set(known.filter(({ revoked }) => !revoked).map(({ type }) => type));
  const isKnown = (algorithm: string) => types.has(algorithm.startsWith('rsa-') ? 'ssh-rsa' : algorithm);
  return [...HOST_KEY_ALGORITHMS.filter(isKnown), ...HOST_KEY_ALGORITHMS.filter((algorithm) => !isKnown(algorithm))] as never;
}

