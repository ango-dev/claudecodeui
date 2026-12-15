import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * A fake `/proc` tree in a temporary folder, for the memory watchdog tests:
 * `meminfo`, `pressure/memory`, and per process `status`, `stat`, `environ`
 * and `cmdline` in the kernel's formats. Nothing here touches real processes.
 */

const KIB = 1024;

/** A process to put in the fake tree. Memory is in MiB to keep tests readable. */
export type FakeProcess = {
  pid: number;
  ppid: number;
  name: string;
  argv?: string[];
  rssMiB: number;
  uid?: number;
  startTime?: string;
  env?: Record<string, string>;
};

/** Used by the memory-watchdog tests to build and change a fake proc tree. */
export async function createFakeProc() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fake-proc-'));
  const ownUid = typeof process.getuid === 'function' ? process.getuid() : 1000;

  const writeProcess = async (entry: FakeProcess) => {
    const directory = path.join(root, String(entry.pid));
    await mkdir(directory, { recursive: true });
    const uid = entry.uid ?? ownUid;
    await writeFile(path.join(directory, 'status'), [
      `Name:\t${entry.name}`,
      'State:\tS (sleeping)',
      `PPid:\t${entry.ppid}`,
      `Uid:\t${uid}\t${uid}\t${uid}\t${uid}`,
      ...(entry.rssMiB > 0 ? [`VmRSS:\t${entry.rssMiB * KIB} kB`] : []),
      '',
    ].join('\n'));
    // Field 22 (start time) sits 20 fields after the name's closing parenthesis.
    await writeFile(
      path.join(directory, 'stat'),
      `${entry.pid} (${entry.name}) S ${entry.ppid} ${Array(17).fill('0').join(' ')} ${entry.startTime ?? '1000'} 0 0\n`,
    );
    await writeFile(
      path.join(directory, 'environ'),
      Object.entries({ PATH: '/usr/bin', ...entry.env }).map(([key, value]) => `${key}=${value}\0`).join(''),
    );
    await writeFile(path.join(directory, 'cmdline'), (entry.argv ?? [entry.name]).map((arg) => `${arg}\0`).join(''));
  };

  return {
    root,
    ownUid,
    async setMemory(totalMiB: number, availableMiB: number) {
      await writeFile(path.join(root, 'meminfo'), [
        `MemTotal:       ${totalMiB * KIB} kB`,
        `MemFree:        ${Math.floor(availableMiB / 2) * KIB} kB`,
        `MemAvailable:   ${availableMiB * KIB} kB`,
        'Buffers:          1024 kB',
        '',
      ].join('\n'));
    },
    async setPressure(someAvg10: number, fullAvg10 = 0) {
      await mkdir(path.join(root, 'pressure'), { recursive: true });
      await writeFile(
        path.join(root, 'pressure', 'memory'),
        `some avg10=${someAvg10.toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=${fullAvg10.toFixed(2)} avg60=0.00 avg300=0.00 total=0\n`,
      );
    },
    addProcess: writeProcess,
    async removeProcess(pid: number) {
      await rm(path.join(root, String(pid)), { recursive: true, force: true });
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}
