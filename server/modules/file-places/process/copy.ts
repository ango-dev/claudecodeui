/** Moving file contents: pipelined, cancellable, and never leaving half a file in place of a whole one. */

import crypto from 'node:crypto';

import { UserError, alreadyThere, isDenied } from './errors.js';
import { eachLimit } from './files.js';
import type { FileInfo, FileSystem, OpenFile } from './files.js';

/** What every SFTP server accepts in one request. */
const CHUNK = 32 * 1024;
/** Requests under way at once. One at a time, a file crosses at 32 kB per round trip. */
const WINDOW = 32;

/** Reads a chunk in full: a server may answer with less than was asked. */
async function readChunk(file: OpenFile, position: number, length: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let got = 0;
  while (got < length) {
    const part = await file.read(position + got, length - got);
    if (part.length === 0) break;
    parts.push(part);
    got += part.length;
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

/** A file's contents in order, read ahead. Throws when it turns out shorter than `size`. */
export async function* readAhead(file: OpenFile, size: number, signal: AbortSignal): AsyncGenerator<Buffer> {
  const ahead: { length: number; data: Promise<Buffer> }[] = [];
  let position = 0;
  const fill = () => {
    while (position < size && ahead.length < WINDOW) {
      const length = Math.min(CHUNK, size - position);
      const data = readChunk(file, position, length);
      // Awaited below in its turn; an earlier failure must not leave it unhandled.
      data.catch(() => undefined);
      ahead.push({ length, data });
      position += length;
    }
  };
  try {
    for (fill(); ahead.length > 0; fill()) {
      signal.throwIfAborted();
      const next = ahead.shift()!;
      const data = await next.data;
      if (data.length < next.length) throw new UserError('It changed while it was being copied');
      yield data;
    }
    signal.throwIfAborted();
  } finally {
    await Promise.allSettled(ahead.map(({ data }) => data));
  }
}

/** Writes chunks in order of position, several at a time. */
export class ParallelWriter {
  private readonly writing = new Set<Promise<void>>();
  private failure: unknown = null;
  position = 0;

  constructor(private readonly file: OpenFile, private readonly onWritten: (bytes: number) => void) {}

  async write(data: Buffer): Promise<void> {
    for (let start = 0; start < data.length; start += CHUNK) {
      while (this.writing.size >= WINDOW) await Promise.race(this.writing);
      if (this.failure) throw this.failure;
      const part = data.subarray(start, start + CHUNK);
      const write: Promise<void> = this.file.write(part, this.position).then(
        () => this.onWritten(part.length),
        (error) => { this.failure ??= error; },
      ).finally(() => this.writing.delete(write));
      this.writing.add(write);
      this.position += part.length;
    }
  }

  /** Waits for every write and reports the first that failed. */
  async finish(): Promise<void> {
    await Promise.all(this.writing);
    if (this.failure) throw this.failure;
  }
}

/**
 * Writes a file by way of a temporary one beside it, put in place once
 * complete, so a copy that is cancelled or cut off leaves the old file as it
 * was. Without `replace`, a name that is taken fails with the code EXISTS,
 * also when it was taken a moment ago. A replaced file keeps its owner and
 * permissions, and a link stays a link: the file it points at is replaced.
 */
export async function writeFile(
  files: FileSystem,
  target: string,
  { mode, replace }: { mode: number; replace: boolean },
  fill: (file: OpenFile) => Promise<void>,
): Promise<void> {
  let place = target;
  let existing = await files.lookUp(place);
  if (existing && !replace) throw alreadyThere();
  if (existing?.kind === 'link') {
    place = await files.resolve(place);
    existing = await files.lookUp(place);
  }
  if (existing && existing.kind !== 'file') {
    throw new UserError(existing.kind === 'dir' ? 'A folder with that name is already there' : 'Something that is not a file is already there');
  }

  const temporary = files.join(files.parent(place), `.sftp-${crypto.randomBytes(6).toString('hex')}.part`);
  let file: OpenFile;
  try {
    file = await files.open(temporary, 'create', existing?.mode ?? mode);
  } catch (error) {
    if (!existing || !isDenied(error)) throw error;
    // No new files here, so there is nowhere to prepare it.
    await overwrite(files, place, fill, 'It was cut off, and the old file is now incomplete');
    return;
  }

  let isNeeded = true;
  try {
    let canReplace = true;
    try {
      if (existing) canReplace = await takeAfter(file, existing);
      await fill(file);
    } finally {
      await file.close();
    }
    if (!existing) {
      await files.rename(temporary, place);
    } else if (canReplace) {
      await files.replace(temporary, place);
    } else {
      // Another owner's file cannot be swapped for one of ours. The new
      // contents are complete by now, so this is short and not cancelled.
      const ready = await files.open(temporary, 'read');
      try {
        const { size } = await ready.info();
        await overwrite(files, place, async (old) => {
          const writer = new ParallelWriter(old, () => undefined);
          try {
            for await (const chunk of readAhead(ready, size, new AbortController().signal)) await writer.write(chunk);
          } finally {
            await writer.finish();
          }
        }, `The old file is now incomplete; the whole new one is in ${files.nameOf(temporary)}`, () => { isNeeded = false; });
      } finally {
        await ready.close().catch(() => undefined);
      }
      await files.removeFile(temporary);
    }
    isNeeded = false;
  } finally {
    if (isNeeded) await files.removeFile(temporary).catch(() => undefined);
  }
}

/** Gives the new file the old one's owner and permissions; false when it may not. */
async function takeAfter(file: OpenFile, existing: FileInfo): Promise<boolean> {
  const made = await file.info();
  if (made.uid !== existing.uid || made.gid !== existing.gid) {
    try {
      await file.chown(existing.uid, existing.gid);
    } catch {
      return false;
    }
  }
  if ((await file.info()).mode !== existing.mode) await file.chmod(existing.mode);
  return true;
}

/** Writes over a file directly. Says so when that is left half done. */
async function overwrite(
  files: FileSystem, place: string, fill: (file: OpenFile) => Promise<void>, warning: string, onBroken = () => {},
): Promise<void> {
  const file = await files.open(place, 'overwrite');
  try {
    await fill(file);
  } catch {
    onBroken();
    throw new UserError(warning, 'INCOMPLETE');
  } finally {
    await file.close().catch(() => undefined);
  }
}

/** Copies one file's contents and permissions. */
export async function copyFile(
  from: FileSystem, source: string, to: FileSystem, target: string,
  { replace, signal, onBytes }: { replace: boolean; signal: AbortSignal; onBytes: (bytes: number) => void },
): Promise<void> {
  const reader = await from.open(source, 'read');
  try {
    const { size, mode } = await reader.info();
    await writeFile(to, target, { mode, replace }, async (file) => {
      const writer = new ParallelWriter(file, onBytes);
      try {
        for await (const chunk of readAhead(reader, size, signal)) await writer.write(chunk);
      } finally {
        await writer.finish();
      }
    });
  } finally {
    await reader.close().catch(() => undefined);
  }
}

/**
 * Deletes a file, a link (never what it points at) or a folder with everything
 * in it, until `signal` says stop.
 */
export async function removeTree(files: FileSystem, target: string, signal: AbortSignal, onRemoved: () => void): Promise<void> {
  signal.throwIfAborted();
  const info = await files.lookUp(target);
  if (info?.kind === 'dir') await removeFolder(files, target, signal, onRemoved);
  else if (info) {
    await files.removeFile(target);
    onRemoved();
  }
}

/** Folders one at a time, so that a deep tree is not open in hundreds of places at once. */
async function removeFolder(files: FileSystem, folder: string, signal: AbortSignal, onRemoved: () => void): Promise<void> {
  const entries = await files.list(folder);
  await eachLimit(entries.filter(({ kind }) => kind !== 'dir'), 8, async ({ name }) => {
    signal.throwIfAborted();
    await files.removeFile(files.join(folder, name));
    onRemoved();
  });
  for (const { name, kind } of entries) if (kind === 'dir') await removeFolder(files, files.join(folder, name), signal, onRemoved);
  signal.throwIfAborted();
  await files.removeFolder(folder);
  onRemoved();
}
