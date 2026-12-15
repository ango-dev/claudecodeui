import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseMeminfo,
  parseMemoryPressure,
  parseProcessStatus,
  parseStatStartTime,
  readMemoryPressure,
  readMemorySnapshot,
  readProcessStartTime,
  readSessionTagFromEnviron,
  scanProcesses,
} from '@/modules/memory-watchdog/memory-watchdog.proc.js';

import { createFakeProc } from './fixtures/fake-proc.js';

const MiB = 1024 * 1024;

test('meminfo: total and available, with the pre-3.14 estimate when MemAvailable is missing', () => {
  assert.deepEqual(parseMeminfo('MemTotal:       16000000 kB\nMemFree:  100 kB\nMemAvailable:    4000000 kB\n'), {
    totalBytes: 16000000 * 1024,
    availableBytes: 4000000 * 1024,
  });
  assert.deepEqual(parseMeminfo('MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 250 kB\n'), {
    totalBytes: 1000 * 1024,
    availableBytes: 400 * 1024,
  });
  assert.equal(parseMeminfo('garbage'), null);
});

test('PSI: the some and full 10-second averages, null without a some line', () => {
  assert.deepEqual(
    parseMemoryPressure('some avg10=12.50 avg60=3.00 avg300=1.00 total=123\nfull avg10=4.25 avg60=1.00 avg300=0.00 total=45\n'),
    { someAvg10: 12.5, fullAvg10: 4.25 },
  );
  assert.equal(parseMemoryPressure(''), null);
});

test('status: name, parent, real uid and resident memory; no VmRSS reads as zero', () => {
  assert.deepEqual(
    parseProcessStatus('Name:\tpython3\nPPid:\t4800\nUid:\t1000\t0\t0\t0\nVmRSS:\t   2048 kB\n'),
    { name: 'python3', ppid: 4800, uid: 1000, rssBytes: 2 * MiB },
  );
  assert.equal(parseProcessStatus('Name:\tkthreadd\nPPid:\t0\nUid:\t0\t0\t0\t0\n')?.rssBytes, 0);
  assert.equal(parseProcessStatus('not a status file'), null);
});

test('stat: the start time is counted from the last parenthesis, whatever the name holds', () => {
  const fields = Array(17).fill('0').join(' ');
  assert.equal(parseStatStartTime(`42 (python3) S 1 ${fields} 987654 0 0`), '987654');
  assert.equal(parseStatStartTime(`43 (my (odd) name) S 1 ${fields} 555 0 0`), '555');
  assert.equal(parseStatStartTime('nonsense'), null);
});

test('environ: the session tag is read from the NUL-separated entries', () => {
  assert.equal(readSessionTagFromEnviron('PATH=/bin\0CLOUDCLI_SESSION_ID=app-7\0HOME=/h\0'), 'app-7');
  assert.equal(readSessionTagFromEnviron(Buffer.from('PATH=/bin\0NOT_CLOUDCLI_SESSION_ID=x\0')), null);
  assert.equal(readSessionTagFromEnviron(''), null);
});

test('a scan reads the server user\'s processes with memory, tags and command lines, and skips the rest', async () => {
  const proc = await createFakeProc();
  try {
    await proc.setMemory(16_000, 1_200);
    await proc.setPressure(15, 2);
    await proc.addProcess({ pid: 100, ppid: 1, name: 'node', argv: ['node', 'server/index.js'], rssMiB: 300 });
    await proc.addProcess({ pid: 200, ppid: 100, name: 'claude', rssMiB: 400, env: { CLOUDCLI_SESSION_ID: 'app-1' }, startTime: '2000' });
    // Started with nohup by a shell that has exited: reparented to init, still tagged.
    await proc.addProcess({
      pid: 300, ppid: 1, name: 'python3', argv: ['python3', 'g3.py', '--big'], rssMiB: 11_000,
      env: { CLOUDCLI_SESSION_ID: 'app-1' }, startTime: '3000',
    });
    await proc.addProcess({ pid: 400, ppid: 1, name: 'postgres', rssMiB: 900, uid: proc.ownUid + 1 });
    await proc.addProcess({ pid: 500, ppid: 2, name: 'kworker', rssMiB: 0 });

    assert.deepEqual(await readMemorySnapshot(proc.root), { totalBytes: 16_000 * MiB, availableBytes: 1_200 * MiB });
    assert.deepEqual(await readMemoryPressure(proc.root), { someAvg10: 15, fullAvg10: 2 });

    const processes = (await scanProcesses(proc.root, proc.ownUid)).sort((a, b) => a.pid - b.pid);
    assert.deepEqual(processes.map((entry) => entry.pid), [100, 200, 300], 'another user\'s and memoryless processes are left out');
    const hog = processes.find((entry) => entry.pid === 300);
    assert.deepEqual(hog, {
      pid: 300,
      ppid: 1,
      uid: proc.ownUid,
      name: 'python3',
      command: 'python3 g3.py --big',
      rssBytes: 11_000 * MiB,
      startTime: '3000',
      sessionTag: 'app-1',
    });
    assert.equal(processes[0].sessionTag, null);

    assert.equal(await readProcessStartTime(proc.root, 300), '3000');
    await proc.removeProcess(300);
    assert.equal(await readProcessStartTime(proc.root, 300), null);
  } finally {
    await proc.cleanup();
  }
});

test('a missing proc root reads as nothing rather than failing', async () => {
  assert.equal(await readMemorySnapshot('/nonexistent-proc-root'), null);
  assert.equal(await readMemoryPressure('/nonexistent-proc-root'), null);
  assert.deepEqual(await scanProcesses('/nonexistent-proc-root', 0), []);
});
