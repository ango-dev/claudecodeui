import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { MemoryPressure, MemorySnapshot, WatchedProcess } from '@/shared/types.js';
import { AGENT_SESSION_ID_ENV_KEY } from '@/shared/utils.js';

/**
 * Reading the memory watchdog's view of the machine from `/proc`.
 *
 * Every reader takes the proc root as an argument, so the tests point it at a
 * fake tree; the parsers are pure functions of the file text. Nothing here
 * decides anything: memory-watchdog.policy.ts does.
 */

const KIB = 1024;
/** How many processes are read at once during a scan: enough to overlap the reads, few enough to keep file handles low. */
const SCAN_BATCH_SIZE = 64;
/** Longest command line kept per process; messages and logs only need its start. */
const MAX_COMMAND_LENGTH = 300;
const TAG_PREFIX = `${AGENT_SESSION_ID_ENV_KEY}=`;

function readKibField(lines: Map<string, string>, key: string): number | null {
  const raw = lines.get(key);
  if (raw === undefined) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 0 ? value * KIB : null;
}

/** Splits `Key:   value` lines (meminfo, status) into a map of key to trimmed value. */
function readColonFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      fields.set(line.slice(0, colon), line.slice(colon + 1).trim());
    }
  }
  return fields;
}

/**
 * Reads `MemTotal` and `MemAvailable` from `/proc/meminfo` text. Kernels
 * older than 3.14 have no `MemAvailable`; it is then estimated as
 * `MemFree + Buffers + Cached`, the figure tools used before it existed.
 * Returns null when the text has no usable total.
 *
 * Exported for the tests; the service reads it through readMemorySnapshot.
 */
export function parseMeminfo(text: string): MemorySnapshot | null {
  const fields = readColonFields(text);
  const totalBytes = readKibField(fields, 'MemTotal');
  if (!totalBytes) {
    return null;
  }
  const available = readKibField(fields, 'MemAvailable');
  const estimated = (readKibField(fields, 'MemFree') ?? 0)
    + (readKibField(fields, 'Buffers') ?? 0)
    + (readKibField(fields, 'Cached') ?? 0);
  return { totalBytes, availableBytes: Math.min(totalBytes, available ?? estimated) };
}

/**
 * Reads the `avg10` figures from `/proc/pressure/memory` text
 * (`some avg10=1.23 avg60=... total=...` and a `full` line). Returns null
 * when the `some` line is missing.
 *
 * Exported for the tests; the service reads it through readMemoryPressure.
 */
export function parseMemoryPressure(text: string): MemoryPressure | null {
  const readAvg10 = (kind: 'some' | 'full'): number | null => {
    const match = new RegExp(`^${kind}\\s.*?\\bavg10=([0-9.]+)`, 'm').exec(text);
    const value = match ? Number.parseFloat(match[1]) : Number.NaN;
    return Number.isFinite(value) ? value : null;
  };
  const someAvg10 = readAvg10('some');
  if (someAvg10 === null) {
    return null;
  }
  return { someAvg10, fullAvg10: readAvg10('full') ?? 0 };
}

/**
 * The fields of `/proc/<pid>/status` the watchdog needs: the short name, the
 * parent, the real uid and the resident memory (0 when `VmRSS` is absent, as
 * for kernel threads and zombies). Null when the text is not a status file.
 *
 * Used by scanProcesses; exported for the tests.
 */
export function parseProcessStatus(text: string): { name: string; ppid: number; uid: number; rssBytes: number } | null {
  const fields = readColonFields(text);
  const ppid = Number.parseInt(fields.get('PPid') ?? '', 10);
  // `Uid:` lists real, effective, saved and filesystem uids; the real one owns the process.
  const uid = Number.parseInt((fields.get('Uid') ?? '').split(/\s+/)[0] ?? '', 10);
  if (!Number.isInteger(ppid) || !Number.isInteger(uid)) {
    return null;
  }
  return {
    name: fields.get('Name') ?? '',
    ppid,
    uid,
    rssBytes: readKibField(fields, 'VmRSS') ?? 0,
  };
}

/**
 * Field 22 of `/proc/<pid>/stat` (start time, in clock ticks since boot).
 * The command name in field 2 may hold spaces and parentheses, so fields are
 * counted from the last `)`. Null when the text cannot be read that way.
 *
 * Used by scanProcesses and readProcessStartTime; exported for the tests.
 */
export function parseStatStartTime(text: string): string | null {
  const close = text.lastIndexOf(')');
  if (close < 0) {
    return null;
  }
  // After `)` come field 3 (state) onwards, so field 22 is the 20th.
  const rest = text.slice(close + 1).trim().split(/\s+/);
  const startTime = rest[19];
  return startTime && /^\d+$/.test(startTime) ? startTime : null;
}

/**
 * The `CLOUDCLI_SESSION_ID` in a process's NUL-separated `environ`, or null.
 *
 * Used by scanProcesses; exported for the tests.
 */
export function readSessionTagFromEnviron(environ: Buffer | string): string | null {
  const text = typeof environ === 'string' ? environ : environ.toString('utf8');
  for (const entry of text.split('\0')) {
    if (entry.startsWith(TAG_PREFIX)) {
      const value = entry.slice(TAG_PREFIX.length).trim();
      return value || null;
    }
  }
  return null;
}

/** A NUL-separated `cmdline` as one line, cut to a readable length; `[name]` when it is empty. */
function formatCommandLine(cmdline: Buffer | string, name: string): string {
  const text = (typeof cmdline === 'string' ? cmdline : cmdline.toString('utf8'))
    .split('\0')
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) {
    return `[${name}]`;
  }
  return text.length > MAX_COMMAND_LENGTH ? `${text.slice(0, MAX_COMMAND_LENGTH - 1)}…` : text;
}

async function readOptional(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath);
  } catch {
    // Gone (the process exited), not ours, or not on this kernel.
    return null;
  }
}

/**
 * Reads `<procRoot>/meminfo`, or null when it is missing or unreadable.
 *
 * Used by the memory watchdog service each tick.
 */
export async function readMemorySnapshot(procRoot: string): Promise<MemorySnapshot | null> {
  const text = await readOptional(path.join(procRoot, 'meminfo'));
  return text ? parseMeminfo(text.toString('utf8')) : null;
}

/**
 * Reads `<procRoot>/pressure/memory`, or null on kernels without PSI.
 *
 * Used by the memory watchdog service each tick.
 */
export async function readMemoryPressure(procRoot: string): Promise<MemoryPressure | null> {
  const text = await readOptional(path.join(procRoot, 'pressure', 'memory'));
  return text ? parseMemoryPressure(text.toString('utf8')) : null;
}

async function readProcess(procRoot: string, pid: number, uid: number): Promise<WatchedProcess | null> {
  const directory = path.join(procRoot, String(pid));
  const statusText = await readOptional(path.join(directory, 'status'));
  const status = statusText ? parseProcessStatus(statusText.toString('utf8')) : null;
  // Another user's processes are never ours to attribute (their environment
  // cannot be read anyway), and a process with no resident memory cannot be
  // what is using it.
  if (!status || status.uid !== uid || status.rssBytes <= 0) {
    return null;
  }
  const [statText, environ, cmdline] = await Promise.all([
    readOptional(path.join(directory, 'stat')),
    readOptional(path.join(directory, 'environ')),
    readOptional(path.join(directory, 'cmdline')),
  ]);
  const startTime = statText ? parseStatStartTime(statText.toString('utf8')) : null;
  if (!startTime) {
    return null;
  }
  return {
    pid,
    ppid: status.ppid,
    uid: status.uid,
    name: status.name,
    command: formatCommandLine(cmdline ?? '', status.name),
    rssBytes: status.rssBytes,
    startTime,
    sessionTag: environ ? readSessionTagFromEnviron(environ) : null,
  };
}

/**
 * Reads every process of user `uid` under `procRoot` that holds resident
 * memory. A process that exits mid-scan is simply left out.
 *
 * Cost: one `readdir` of the proc root, one `status` read per process, and
 * `stat`, `environ` and `cmdline` for the user's own processes only. On a
 * machine with a few hundred processes that is a few milliseconds of I/O,
 * which is why the service scans only when memory is short and once a
 * minute otherwise.
 *
 * Used by the memory watchdog service, and by the run-recovery module to find
 * the processes a previous server left running for interrupted sessions.
 */
export async function scanProcesses(procRoot: string, uid: number): Promise<WatchedProcess[]> {
  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch {
    return [];
  }
  const pids = entries.filter((entry) => /^\d+$/.test(entry)).map(Number);
  const processes: WatchedProcess[] = [];
  for (let index = 0; index < pids.length; index += SCAN_BATCH_SIZE) {
    const batch = await Promise.all(
      pids.slice(index, index + SCAN_BATCH_SIZE).map((pid) => readProcess(procRoot, pid, uid)),
    );
    for (const watched of batch) {
      if (watched) {
        processes.push(watched);
      }
    }
  }
  return processes;
}

/**
 * The start time of `pid` now, or null when no such process exists. The
 * service compares it with the scanned start time right before each signal,
 * so a pid reused by another process is never signalled.
 *
 * Used by the memory watchdog service, and by the run-recovery module for the
 * same check before it stops a leftover process.
 */
export async function readProcessStartTime(procRoot: string, pid: number): Promise<string | null> {
  const text = await readOptional(path.join(procRoot, String(pid), 'stat'));
  return text ? parseStatStartTime(text.toString('utf8')) : null;
}
