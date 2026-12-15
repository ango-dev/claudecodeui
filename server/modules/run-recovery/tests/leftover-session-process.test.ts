import assert from 'node:assert/strict';
import test from 'node:test';

import { stopLeftoverSessionProcesses } from '@/modules/run-recovery/services/leftover-session-process.service.js';
import type { WatchedProcess } from '@/shared/types.js';

/**
 * Stopping, at boot, the processes the previous server left running for the
 * sessions it interrupted. The process table is a stand-in and signals are
 * only recorded; nothing real is touched.
 */

const SERVER_PID = 500;

function processEntry(pid: number, ppid: number, sessionTag: string | null, command = `proc-${pid}`): WatchedProcess {
  return { pid, ppid, uid: 1000, name: command.slice(0, 15), command, rssBytes: 1024, startTime: `${pid}00`, sessionTag };
}

/** A machine whose processes exit on the signals in `exitsOn`; records every signal sent. */
function createMachine(processes: WatchedProcess[], exitsOn: Record<number, 'SIGTERM' | 'SIGKILL' | 'never'> = {}) {
  const alive = new Map(processes.map((entry) => [entry.pid, entry]));
  const signals: Array<[number, string]> = [];
  const waits: number[] = [];
  return {
    signals,
    waits,
    dependencies: {
      procRoot: '/fake-proc',
      uid: 1000,
      serverPid: SERVER_PID,
      platform: 'linux' as NodeJS.Platform,
      scan: async () => [...alive.values()],
      readStartTime: async (_root: string, pid: number) => alive.get(pid)?.startTime ?? null,
      sendSignal: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => {
        if (!alive.has(pid)) {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        }
        signals.push([pid, signal]);
        const exitSignal = exitsOn[pid] ?? 'SIGTERM';
        if (exitSignal === signal || signal === 'SIGKILL') {
          alive.delete(pid);
        }
      },
      wait: async (ms: number) => {
        waits.push(ms);
      },
    },
  };
}

test('the agent and tools a dead server left for an interrupted session are stopped', async () => {
  const machine = createMachine([
    processEntry(1, 0, null, 'init'),
    // Re-parented to init when the old server died.
    processEntry(700, 1, 'session-a', 'claude --resume abc'),
    processEntry(701, 700, 'session-a', 'bash ./build.sh'),
    // A tool that ignores SIGTERM.
    processEntry(702, 701, 'session-a', 'stubborn-tool'),
  ], { 702: 'never' });

  const stopped = await stopLeftoverSessionProcesses(['session-a'], machine.dependencies);

  assert.deepEqual(machine.signals, [
    [700, 'SIGTERM'],
    [701, 'SIGTERM'],
    [702, 'SIGTERM'],
    [702, 'SIGKILL'],
  ]);
  assert.deepEqual(machine.waits, [3_000]);
  assert.deepEqual(stopped.map((entry) => [entry.pid, entry.sessionId, entry.killed]), [
    [700, 'session-a', false],
    [701, 'session-a', false],
    [702, 'session-a', true],
  ]);
});

test("the server's own processes, its ancestors and other sessions' processes are left alone", async () => {
  const machine = createMachine([
    processEntry(1, 0, null, 'init'),
    // CloudCLI started from inside an agent session inherits its tag.
    processEntry(400, 1, 'session-a', 'outer agent'),
    processEntry(SERVER_PID, 400, 'session-a', 'node server'),
    // A turn this server already started for the session.
    processEntry(510, SERVER_PID, 'session-a', 'claude'),
    processEntry(511, 510, 'session-a', 'bash'),
    // Another session's leftover, and an untagged process.
    processEntry(800, 1, 'session-b', 'codex'),
    processEntry(900, 1, null, 'python3'),
  ]);

  const stopped = await stopLeftoverSessionProcesses(['session-a'], machine.dependencies);

  assert.deepEqual(stopped, []);
  assert.deepEqual(machine.signals, []);
  assert.deepEqual(machine.waits, [], 'no grace period when nothing was signalled');
});

test('a pid reused by another process since the scan is never signalled', async () => {
  const machine = createMachine([processEntry(1, 0, null, 'init'), processEntry(700, 1, 'session-a')]);
  const readStartTime = machine.dependencies.readStartTime;
  machine.dependencies.readStartTime = async (root: string, pid: number) => (
    pid === 700 ? 'another-start' : readStartTime(root, pid)
  );

  const stopped = await stopLeftoverSessionProcesses(['session-a'], machine.dependencies);

  assert.deepEqual(stopped, []);
  assert.deepEqual(machine.signals, []);
});

test('nothing is scanned off Linux or with no interrupted session', async () => {
  let scans = 0;
  const machine = createMachine([processEntry(700, 1, 'session-a')]);
  const dependencies = { ...machine.dependencies, scan: async () => { scans += 1; return []; } };

  assert.deepEqual(await stopLeftoverSessionProcesses(['session-a'], { ...dependencies, platform: 'darwin' }), []);
  assert.deepEqual(await stopLeftoverSessionProcesses([], dependencies), []);
  assert.equal(scans, 0);
});
