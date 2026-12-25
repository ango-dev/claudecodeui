/**
 * The work of one connection that takes a while. Copies run one after another;
 * a delete starts at once. Each has its own progress and can be cancelled.
 */

import crypto from 'node:crypto';

import type { PlaceConflictChoice, PlaceTransfer, PlaceTransferDirection } from '@/shared/types.js';

import { copyFile, removeTree } from './copy.js';
import { UserError, describeError, errorCode } from './errors.js';
import { eachLimit, workThrough } from './files.js';
import type { FileSystem } from './files.js';

/** Many small files are slow because of the waiting, not the bytes. */
const FILES_AT_ONCE = 4;
const REQUESTS_AT_ONCE = 8;
const KEPT_ERRORS = 20;
const KEPT_TRANSFERS = 30;
/** After a cancel, how long to wait for a server that may not be answering at all. */
const CANCEL_GRACE_MS = 3_000;

export type CopyRequest = {
  direction: Exclude<PlaceTransferDirection, 'delete'>;
  from: FileSystem;
  to: FileSystem;
  sources: string[];
  /** The folder they are copied into. */
  destination: string;
  conflict: PlaceConflictChoice;
};

type Job = {
  transfer: PlaceTransfer;
  abort: AbortController;
  work: (transfer: PlaceTransfer, signal: AbortSignal) => Promise<void>;
  /** Settles once it is over, cleaning up included. */
  ended: Promise<void>;
};

const isOver = ({ state }: PlaceTransfer): boolean => state === 'done' || state === 'failed' || state === 'cancelled';

/** Which of these names are already in a folder. */
export async function findConflicts(files: FileSystem, directory: string, names: string[]): Promise<string[]> {
  const taken: string[] = [];
  await eachLimit(names, REQUESTS_AT_ONCE, async (name) => {
    if (await files.lookUp(files.join(directory, name))) taken.push(name);
  });
  return taken.sort();
}

export class Transfers {
  private readonly jobs: Job[] = [];
  private isCopying = false;

  list(): PlaceTransfer[] { return this.jobs.map(({ transfer }) => transfer); }

  get isBusy(): boolean { return this.jobs.some(({ transfer }) => !isOver(transfer)); }

  /** Settles when nothing is left running, not even the clean-up of something cancelled. */
  async finished(): Promise<void> { await Promise.all(this.jobs.map(({ ended }) => ended)); }

  copy(request: CopyRequest): PlaceTransfer {
    const job = this.add(request.direction, request.sources.map((source) => request.from.nameOf(source)), (transfer, signal) => (
      copyAll(request, transfer, signal)
    ));
    void this.runCopies();
    return job.transfer;
  }

  remove(files: FileSystem, targets: string[]): PlaceTransfer {
    const job = this.add('delete', targets.map((target) => files.nameOf(target)), async (transfer, signal) => {
      transfer.state = 'running';
      for (const target of targets) {
        try {
          await removeTree(files, target, signal, () => { transfer.filesDone += 1; });
        } catch (error) {
          report(transfer, signal, target, error);
        }
      }
    });
    void this.run(job);
    return job.transfer;
  }

  cancel(id: string): void {
    const job = this.jobs.find(({ transfer }) => transfer.id === id);
    if (!job) return;
    job.abort.abort();
    if (job.transfer.state === 'waiting') job.transfer.state = 'cancelled';
  }

  cancelAll(): void {
    for (const { transfer } of this.jobs) this.cancel(transfer.id);
  }

  /** Forgets finished ones, oldest first, down to `keep` in all. */
  clearFinished(keep = 0): void {
    for (let i = 0; i < this.jobs.length && this.jobs.length > keep;) {
      if (isOver(this.jobs[i].transfer)) this.jobs.splice(i, 1);
      else i += 1;
    }
  }

  private add(direction: PlaceTransferDirection, names: string[], work: Job['work']): Job {
    const transfer: PlaceTransfer = {
      id: crypto.randomUUID(),
      direction,
      title: names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`,
      state: 'waiting',
      filesTotal: 0, filesDone: 0, bytesTotal: 0, bytesDone: 0, skipped: 0, errorCount: 0, errors: [],
    };
    const job: Job = { transfer, abort: new AbortController(), work, ended: Promise.resolve() };
    this.jobs.push(job);
    this.clearFinished(KEPT_TRANSFERS);
    return job;
  }

  private async runCopies(): Promise<void> {
    if (this.isCopying) return;
    this.isCopying = true;
    const next = () => this.jobs.find(({ transfer }) => transfer.state === 'waiting' && transfer.direction !== 'delete');
    try {
      for (let job = next(); job; job = next()) await this.run(job);
    } finally {
      this.isCopying = false;
    }
  }

  /** Runs one to its end, or to a little after its cancel when the server has gone quiet. */
  private async run(job: Job): Promise<void> {
    const { transfer, abort: { signal } } = job;
    transfer.state = 'scanning';
    job.ended = job.work(transfer, signal).then(() => {
      transfer.state = signal.aborted ? 'cancelled' : transfer.errorCount > 0 ? 'failed' : 'done';
    }, (error) => {
      if (!signal.aborted) addError(transfer, transfer.title, error);
      transfer.state = signal.aborted ? 'cancelled' : 'failed';
    });
    const givenUp = new Promise<void>((resolve) => {
      const wait = () => setTimeout(resolve, CANCEL_GRACE_MS);
      if (signal.aborted) wait();
      else signal.addEventListener('abort', wait, { once: true });
    });
    await Promise.race([job.ended, givenUp]);
    if (!isOver(transfer)) transfer.state = 'cancelled';
  }
}

function addError(transfer: PlaceTransfer, target: string, error: unknown): void {
  transfer.errorCount += 1;
  if (transfer.errors.length < KEPT_ERRORS) {
    transfer.errors.push({ path: target, message: describeError(error, transfer.direction === 'delete' ? 'It could not be deleted' : 'It could not be copied') });
  }
}

/** Notes what went wrong with one file, or rethrows what ends the whole job. */
function report(transfer: PlaceTransfer, signal: AbortSignal, target: string, error: unknown): void {
  // Worth knowing even when it was cancelled.
  if (errorCode(error) === 'INCOMPLETE') addError(transfer, target, error);
  if (signal.aborted || errorCode(error) === 'DISCONNECTED') throw error;
  if (errorCode(error) !== 'INCOMPLETE') addError(transfer, target, error);
}

type Found = { source: string; target: string; size: number; isChosen: boolean; depth: number };

/**
 * Copies in three passes: everything is found first, then the folders are
 * made, then the files are copied. Nothing is written while the source is
 * still being read, so a folder copied into itself has an end.
 */
async function copyAll({ from, to, sources, destination, conflict }: CopyRequest, transfer: PlaceTransfer, signal: AbortSignal): Promise<void> {
  const folders: Found[] = [];
  const copies: Found[] = [];
  const chosen = sources.map((source): Found => ({
    source, target: to.join(destination, from.nameOf(source)), size: 0, isChosen: true, depth: 0,
  }));

  await workThrough(chosen, REQUESTS_AT_ONCE, async (item, add) => {
    signal.throwIfAborted();
    const { source, target, isChosen, depth } = item;
    try {
      let info = await from.lookUp(source);
      // A link to a file is copied as that file. One to a folder is followed
      // only when it was picked itself: inside a tree it can lead in circles.
      if (info?.kind === 'link') {
        info = await from.follow(source);
        if (info?.kind === 'dir' && !isChosen) info = null;
      }
      if (info?.kind === 'file') {
        copies.push({ ...item, size: info.size });
        transfer.filesTotal += 1;
        transfer.bytesTotal += info.size;
      } else if (info?.kind === 'dir') {
        const entries = await from.list(source);
        folders.push(item);
        for (const { name } of entries) {
          add({ source: from.join(source, name), target: to.join(target, name), size: 0, isChosen: false, depth: depth + 1 });
        }
      } else {
        transfer.skipped += 1;
      }
    } catch (error) {
      report(transfer, signal, source, error);
    }
  });

  transfer.state = 'running';
  const missing = new Set<string>();
  for (let depth = 0, level = folders; level.length > 0; depth += 1) {
    level = folders.filter((folder) => folder.depth === depth);
    await eachLimit(level, REQUESTS_AT_ONCE, async ({ source, target }) => {
      signal.throwIfAborted();
      // Reported once, for the folder that could not be made.
      if (missing.has(to.parent(target))) {
        missing.add(target);
        return;
      }
      try {
        const there = await to.follow(target);
        if (there && there.kind !== 'dir') throw new UserError('A file with that name is already there');
        if (!there) await to.mkdir(target);
      } catch (error) {
        missing.add(target);
        report(transfer, signal, source, error);
      }
    });
  }

  await eachLimit(copies, FILES_AT_ONCE, async ({ source, target, size }) => {
    signal.throwIfAborted();
    if (missing.has(to.parent(target))) return;
    let moved = 0;
    try {
      await copyFile(from, source, to, target, {
        replace: conflict === 'replace', signal, onBytes: (bytes) => {
          moved += bytes;
          transfer.bytesDone += bytes;
        },
      });
      transfer.filesDone += 1;
    } catch (error) {
      transfer.bytesDone -= moved;
      if (errorCode(error) === 'EXISTS') {
        transfer.skipped += 1;
        transfer.filesTotal -= 1;
        transfer.bytesTotal -= size;
        return;
      }
      report(transfer, signal, source, error);
    }
  });
}
