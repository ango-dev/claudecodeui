/**
 * One small file-system interface with two sides: the project's disk on the
 * CloudCLI machine and the server behind an SFTP session. Copying, replacing
 * and deleting are written once against it.
 */

import crypto from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { SFTPWrapper, Stats as SftpStats } from 'ssh2';

import type { PlaceEntry, PlaceEntryKind } from '@/shared/types.js';

import { UserError, alreadyThere, errorCode, isMissing } from './errors.js';

export type FileInfo = {
  kind: PlaceEntryKind;
  size: number;
  mtime: number;
  /** Permission bits only. */
  mode: number;
  uid: number;
  gid: number;
};

export type OpenFile = {
  info(): Promise<FileInfo>;
  /** Up to `length` bytes at `position`; empty at the end of the file. */
  read(position: number, length: number): Promise<Buffer>;
  write(data: Buffer, position: number): Promise<void>;
  chmod(mode: number): Promise<void>;
  chown(uid: number, gid: number): Promise<void>;
  close(): Promise<void>;
};

export interface FileSystem {
  join(directory: string, name: string): string;
  parent(target: string): string;
  /** The last part of a path. A backslash is an ordinary character on most servers. */
  nameOf(target: string): string;
  /** About the entry itself, not what a link points at; null when there is none. */
  lookUp(target: string): Promise<FileInfo | null>;
  /** Like lookUp, but through links. */
  follow(target: string): Promise<FileInfo | null>;
  resolve(target: string): Promise<string>;
  list(directory: string): Promise<PlaceEntry[]>;
  mkdir(target: string): Promise<void>;
  removeFile(target: string): Promise<void>;
  removeFolder(target: string): Promise<void>;
  /** Renames, never over something that exists: fails with the code EXISTS. */
  rename(from: string, to: string): Promise<void>;
  /** Renames over whatever file is there. */
  replace(from: string, to: string): Promise<void>;
  /** `create` fails when the file exists; `overwrite` empties one that does. */
  open(target: string, how: 'read' | 'create' | 'overwrite', mode?: number): Promise<OpenFile>;
}

/**
 * Whether a name is one plain path segment. A server names its own files, and
 * one that answers "../../.ssh/authorized_keys" must not choose where a
 * download is written.
 */
export function isPlainName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..'
    && !name.includes('/') && !name.includes('\0')
    && !(path.sep === '\\' && /[\\:]/.test(name));
}

/** A name the user typed, checked. */
export function requirePlainName(name: unknown): string {
  const plain = typeof name === 'string' ? name : '';
  if (!isPlainName(plain)) throw new UserError('That name cannot be used');
  return plain;
}

type StatLike = {
  isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean;
  size: number; mode: number; uid: number; gid: number;
};

const toInfo = (stats: StatLike, mtime: number): FileInfo => ({
  kind: stats.isDirectory() ? 'dir' : stats.isFile() ? 'file' : stats.isSymbolicLink() ? 'link' : 'other',
  size: stats.size,
  mtime,
  mode: stats.mode & 0o777,
  uid: stats.uid,
  gid: stats.gid,
});

/** Runs `work` on every item, `limit` at a time. */
export async function eachLimit<T>(items: Iterable<T>, limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const iterator = items[Symbol.iterator]();
  await Promise.all(Array.from({ length: limit }, async () => {
    for (let next = iterator.next(); !next.done; next = iterator.next()) await work(next.value);
  }));
}

/** The entries of a listing, with what each link points at. */
async function describeEntries(
  files: FileSystem, directory: string, found: { name: string; info: FileInfo }[],
): Promise<PlaceEntry[]> {
  const entries: PlaceEntry[] = [];
  const links: PlaceEntry[] = [];
  for (const { name, info } of found) {
    if (!isPlainName(name)) continue;
    const entry: PlaceEntry = { name, kind: info.kind, size: info.size, mtime: info.mtime, mode: info.mode };
    entries.push(entry);
    if (info.kind === 'link') links.push(entry);
  }
  await eachLimit(links, 8, async (entry) => {
    const target = await files.follow(files.join(directory, entry.name)).catch(() => null);
    entry.targetKind = target?.kind ?? 'other';
    if (target?.kind === 'file') entry.size = target.size;
  });
  return entries;
}

/**
 * Works through items that lead to more items (`add`), `limit` at a time in
 * all, however deep they go.
 */
export async function workThrough<T>(first: T[], limit: number, work: (item: T, add: (item: T) => void) => Promise<void>): Promise<void> {
  const queue = [...first];
  const active = new Set<Promise<void>>();
  while (queue.length > 0 || active.size > 0) {
    while (queue.length > 0 && active.size < limit) {
      const task: Promise<void> = work(queue.pop()!, (item) => queue.push(item)).finally(() => active.delete(task));
      // The first to fail ends the loop; the others must not go unhandled.
      task.catch(() => undefined);
      active.add(task);
    }
    await Promise.race(active);
  }
}

// ── The project's disk ────────────────────────────────────────────────────────

/** Files under one folder of the CloudCLI machine, links out of it refused. */
export class LocalFiles implements FileSystem {
  private constructor(private readonly root: string) {}

  static async at(root: unknown): Promise<LocalFiles> {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new UserError('Open a project first');
    return new LocalFiles(await fs.realpath(root));
  }

  get rootPath(): string { return this.root; }

  join(directory: string, name: string): string { return path.join(directory, name); }
  parent(target: string): string { return path.dirname(target); }
  nameOf(target: string): string { return path.basename(target); }

  /** Refuses anything whose real place is outside the root. */
  private async inside(target: string, throughLink: boolean): Promise<string> {
    const absolute = path.resolve(this.root, target);
    // The entry itself may not exist yet, or be a link that is being looked at.
    const existing = throughLink ? absolute : path.dirname(absolute);
    let real: string;
    try {
      real = await fs.realpath(existing);
    } catch (error) {
      if (!throughLink || !isMissing(error)) throw error;
      real = await fs.realpath(path.dirname(absolute));
    }
    const isRoot = absolute === this.root;
    if (!isRoot && real !== this.root && !real.startsWith(this.root.endsWith(path.sep) ? this.root : this.root + path.sep)) {
      throw new UserError('That is outside the project');
    }
    return absolute;
  }

  async lookUp(target: string): Promise<FileInfo | null> {
    try {
      const stats = await fs.lstat(await this.inside(target, false));
      return toInfo(stats, stats.mtimeMs);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async follow(target: string): Promise<FileInfo | null> {
    try {
      const stats = await fs.stat(await this.inside(target, true));
      return toInfo(stats, stats.mtimeMs);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async resolve(target: string): Promise<string> {
    return fs.realpath(await this.inside(target, true));
  }

  async list(directory: string): Promise<PlaceEntry[]> {
    const absolute = await this.inside(directory, true);
    const found: { name: string; info: FileInfo }[] = [];
    await eachLimit(await fs.readdir(absolute), 32, async (name) => {
      // One that disappears while it is read is simply not there.
      const stats = await fs.lstat(path.join(absolute, name)).catch(() => null);
      if (stats) found.push({ name, info: toInfo(stats, stats.mtimeMs) });
    });
    return describeEntries(this, absolute, found);
  }

  async mkdir(target: string): Promise<void> { await fs.mkdir(await this.inside(target, false)); }
  async removeFile(target: string): Promise<void> { await fs.unlink(await this.inside(target, false)); }
  async removeFolder(target: string): Promise<void> { await fs.rmdir(await this.inside(target, false)); }

  async rename(from: string, to: string): Promise<void> {
    const [source, target] = [await this.inside(from, false), await this.inside(to, false)];
    try {
      // Unlike a rename, a second link fails when the name is taken, also by
      // something written a moment ago.
      await fs.link(source, target);
    } catch (error) {
      if (errorCode(error) === 'EEXIST' || await this.lookUp(to)) throw alreadyThere();
      // A disk without links.
      await fs.rename(source, target);
      return;
    }
    await fs.unlink(source);
  }

  async replace(from: string, to: string): Promise<void> {
    await fs.rename(await this.inside(from, false), await this.inside(to, false));
  }

  async open(target: string, how: 'read' | 'create' | 'overwrite', mode = 0o644): Promise<OpenFile> {
    const absolute = await this.inside(target, true);
    const handle = await fs.open(
      absolute,
      how === 'read' ? 'r' : how === 'create' ? 'wx' : constants.O_WRONLY | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
      mode,
    );
    return {
      info: async () => {
        const stats = await handle.stat();
        return toInfo(stats, stats.mtimeMs);
      },
      read: async (position, length) => {
        const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(length), 0, length, position);
        return buffer.subarray(0, bytesRead);
      },
      write: async (data, position) => {
        for (let written = 0; written < data.length;) {
          written += (await handle.write(data, written, data.length - written, position + written)).bytesWritten;
        }
      },
      chmod: (bits) => handle.chmod(bits),
      chown: (uid, gid) => handle.chown(uid, gid),
      close: () => handle.close(),
    };
  }
}

// ── The server ────────────────────────────────────────────────────────────────

type Callback<T> = (error: Error | null | undefined, value: T) => void;

const SFTP_EOF = 1;
const MAX_ENTRIES = 100_000;

export class RemoteFiles implements FileSystem {
  /** Requests without an answer yet. The library forgets one sent as the connection drops. */
  private readonly waiting = new Set<(error: Error) => void>();
  private isClosed = false;

  constructor(private readonly sftp: SFTPWrapper) {}

  /** The connection is gone: everything still waiting fails, and so does anything asked from now on. */
  close(): void {
    this.isClosed = true;
    for (const fail of this.waiting) fail(new UserError('Not connected any more', 'DISCONNECTED'));
    this.waiting.clear();
  }

  private call<T>(start: (callback: Callback<T>) => unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.isClosed) {
        reject(new UserError('Not connected any more', 'DISCONNECTED'));
        return;
      }
      this.waiting.add(reject);
      const settle: Callback<T> = (error, value) => {
        this.waiting.delete(reject);
        if (error) reject(error);
        else resolve(value);
      };
      try {
        start(settle);
      } catch (error) {
        // The library throws for an extension the server does not have.
        settle(error as Error, undefined as T);
      }
    });
  }

  join(directory: string, name: string): string { return path.posix.join(directory, name); }
  parent(target: string): string { return path.posix.dirname(target); }
  nameOf(target: string): string { return path.posix.basename(target); }

  private async info(read: (callback: Callback<SftpStats>) => unknown): Promise<FileInfo | null> {
    try {
      const stats = await this.call(read);
      return toInfo(stats, stats.mtime * 1000);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  lookUp(target: string): Promise<FileInfo | null> { return this.info((done) => this.sftp.lstat(target, done)); }
  follow(target: string): Promise<FileInfo | null> { return this.info((done) => this.sftp.stat(target, done)); }
  resolve(target: string): Promise<string> { return this.call((done) => this.sftp.realpath(target, done)); }

  async list(directory: string): Promise<PlaceEntry[]> {
    const rows: { filename: string; attrs: SftpStats }[] = [];
    const handle = await this.call<Buffer>((done) => this.sftp.opendir(directory, done));
    try {
      for (;;) {
        // One answer at a time and only so many, or a server could go on for ever.
        const part = await this.call<typeof rows>((done) => (
          this.sftp.readdir(handle, done as Callback<unknown> as Parameters<SFTPWrapper['readdir']>[1])
        )).catch((error) => {
          if (errorCode(error) === SFTP_EOF) return null;
          throw error;
        });
        if (!part) break;
        rows.push(...part);
        if (rows.length > MAX_ENTRIES) throw new UserError(`There are more than ${MAX_ENTRIES.toLocaleString('en')} files in that folder`);
      }
    } finally {
      await this.call<void>((done) => this.sftp.close(handle, done as Callback<void>)).catch(() => undefined);
    }
    return describeEntries(this, directory, rows.map(({ filename, attrs }) => ({
      name: filename, info: toInfo(attrs, attrs.mtime * 1000),
    })));
  }

  async mkdir(target: string): Promise<void> { await this.call<void>((done) => this.sftp.mkdir(target, done as Callback<void>)); }
  async removeFile(target: string): Promise<void> { await this.call<void>((done) => this.sftp.unlink(target, done as Callback<void>)); }
  async removeFolder(target: string): Promise<void> { await this.call<void>((done) => this.sftp.rmdir(target, done as Callback<void>)); }

  async rename(from: string, to: string): Promise<void> {
    if (await this.lookUp(to)) throw alreadyThere();
    await this.call<void>((done) => this.sftp.rename(from, to, done as Callback<void>));
  }

  async replace(from: string, to: string): Promise<void> {
    try {
      // OpenSSH's own extension; plain SFTP cannot rename over a file.
      await this.call<void>((done) => this.sftp.ext_openssh_rename(from, to, done as Callback<void>));
    } catch (error) {
      if (!(error instanceof Error) || !/does not support/i.test(error.message)) throw error;
      // The old file steps aside until the new one is in place.
      const aside = this.join(this.parent(to), `.sftp-${crypto.randomBytes(6).toString('hex')}.old`);
      await this.rename(to, aside);
      try {
        await this.rename(from, to);
      } catch (failure) {
        await this.rename(aside, to);
        throw failure;
      }
      await this.removeFile(aside);
    }
  }

  async open(target: string, how: 'read' | 'create' | 'overwrite', mode = 0o644): Promise<OpenFile> {
    const { sftp } = this;
    const handle = await this.call<Buffer>((done) => (
      sftp.open(target, how === 'read' ? 'r' : how === 'create' ? 'wx' : 'w', mode, done)
    ));
    return {
      info: async () => {
        const stats = await this.call<SftpStats>((done) => sftp.fstat(handle, done));
        return toInfo(stats, stats.mtime * 1000);
      },
      read: (position, length) => {
        const buffer = Buffer.allocUnsafe(length);
        return this.call<Buffer>((done) => sftp.read(handle, buffer, 0, length, position, (error, bytesRead) => {
          const atEnd = (error as { code?: unknown } | undefined)?.code === SFTP_EOF;
          done(atEnd ? undefined : error, buffer.subarray(0, error ? 0 : bytesRead));
        }));
      },
      write: (data, position) => this.call<void>((done) => (
        sftp.write(handle, data, 0, data.length, position, done as Callback<void>)
      )),
      chmod: (bits) => this.call<void>((done) => sftp.fchmod(handle, bits, done as Callback<void>)),
      chown: (uid, gid) => this.call<void>((done) => sftp.fchown(handle, uid, gid, done as Callback<void>)),
      close: () => this.call<void>((done) => sftp.close(handle, done as Callback<void>)),
    };
  }
}
