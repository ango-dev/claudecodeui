import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

import { createMemoryWatchdog } from '@/modules/memory-watchdog/memory-watchdog.service.js';
import type { MemoryWatchdogSettings } from '@/shared/types.js';

import { createFakeProc } from './fixtures/fake-proc.js';

/**
 * Drives the watchdog tick by tick against a fake /proc tree. Signals are
 * recorded by a fake sender and never reach a real process; the grace period
 * before SIGKILL is a fake sleep.
 */

const SERVER_PID = 100;
const DEFAULT_SETTINGS: MemoryWatchdogSettings = { enabled: true, warningPercent: 15, criticalPercent: 5, stopOnCritical: true };

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function createHarness(options: { settings?: Partial<MemoryWatchdogSettings>; knownSessions?: string[] } = {}) {
  const proc = await createFakeProc();
  const settings: MemoryWatchdogSettings = { ...DEFAULT_SETTINGS, ...options.settings };
  const known = new Set(options.knownSessions ?? ['app-1', 'app-2']);
  const deliveries: Array<{ sessionId: string; text: string }> = [];
  const notifications: Array<{ kind: string; sessionId: string | null; text: string; pid: number | null }> = [];
  const signals: Array<{ pid: number; signal: string }> = [];
  const sleeps: number[] = [];
  let now = 1_000_000;
  // Test hooks: what the fake world does when a signal arrives, or while the watchdog waits.
  let onSignal: (pid: number, signal: string) => Promise<void> | void = () => {};
  let onSleep: () => Promise<void> | void = () => {};
  let onAttribute: () => void = () => {};

  const watchdog = createMemoryWatchdog({
    procRoot: proc.root,
    uid: proc.ownUid,
    serverPid: SERVER_PID,
    platform: 'linux',
    readSettings: () => settings,
    isKnownSession: (sessionId) => {
      onAttribute();
      return known.has(sessionId);
    },
    deliverToSession: async (sessionId, text) => {
      deliveries.push({ sessionId, text });
      return 'queued';
    },
    notifyUser: (notification) => {
      notifications.push({ kind: notification.kind, sessionId: notification.sessionId, text: notification.text, pid: notification.pid });
    },
    sendSignal: (pid, signal) => {
      signals.push({ pid, signal });
      pendingSignal = Promise.resolve(onSignal(pid, signal));
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      await pendingSignal;
      await onSleep();
    },
    now: () => now,
  });
  let pendingSignal: Promise<void> = Promise.resolve();

  // A typical machine: the server, a Claude session running a memory-hungry script, and Codex.
  await proc.addProcess({ pid: SERVER_PID, ppid: 1, name: 'node', argv: ['node', 'dist-server/server/index.js'], rssMiB: 400 });
  await proc.addProcess({ pid: 200, ppid: SERVER_PID, name: 'claude', rssMiB: 500, env: { CLOUDCLI_SESSION_ID: 'app-1' } });
  await proc.addProcess({
    pid: 4812, ppid: 1, name: 'python3', argv: ['python3', 'g3.py'], rssMiB: 11 * 1024, startTime: '777',
    env: { CLOUDCLI_SESSION_ID: 'app-1' },
  });
  await proc.addProcess({ pid: 400, ppid: SERVER_PID, name: 'codex', rssMiB: 300, env: { CLOUDCLI_SESSION_ID: 'app-2' } });

  return {
    proc,
    watchdog,
    settings,
    deliveries,
    notifications,
    signals,
    sleeps,
    advance: (ms: number) => { now += ms; },
    setOnSignal: (handler: typeof onSignal) => { onSignal = handler; },
    setOnSleep: (handler: typeof onSleep) => { onSleep = handler; },
    setOnAttribute: (handler: typeof onAttribute) => { onAttribute = handler; },
  };
}

async function withHarness(
  options: Parameters<typeof createHarness>[0],
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const harness = await createHarness(options);
  try {
    await run(harness);
  } finally {
    harness.watchdog.stop();
    await harness.proc.cleanup();
  }
}

test('healthy memory: no message, no notification, no signal', async () => {
  await withHarness({}, async ({ proc, watchdog, deliveries, notifications, signals }) => {
    await proc.setMemory(16_000, 10_000);
    for (let index = 0; index < 7; index += 1) {
      await watchdog.tick();
    }
    assert.deepEqual(deliveries, []);
    assert.deepEqual(notifications, []);
    assert.deepEqual(signals, []);
    assert.equal(watchdog.getStatus().level, 'ok');
    assert.equal(Math.round(watchdog.getStatus().availablePercent ?? 0), 63);
  });
});

test('warning: the heaviest session is told once per ten minutes, and again at once when memory gets worse', async () => {
  await withHarness({ settings: { stopOnCritical: false } }, async ({ proc, watchdog, deliveries, notifications, signals, advance }) => {
    await proc.setMemory(16_000, 1_500);
    await watchdog.tick();
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].sessionId, 'app-1');
    assert.match(deliveries[0].text, /`python3 g3\.py` \(PID 4812\) is using 11\.0 GB and the server has 9% memory left/);
    assert.match(deliveries[0].text, /before the server runs out\./, 'stopping is off, so no promise to stop it');
    assert.deepEqual(notifications.map((entry) => [entry.kind, entry.sessionId, entry.pid]), [['warning', 'app-1', 4812]]);

    // Still low a minute later: no repeat.
    advance(60_000);
    await watchdog.tick();
    assert.equal(deliveries.length, 1);

    // Worse: critical with stopping off is told at once, and nothing is signalled.
    await proc.setMemory(16_000, 500);
    advance(10_000);
    await watchdog.tick();
    assert.equal(deliveries.length, 2);
    assert.match(deliveries[1].text, /Memory is critically low: the server has 3% left/);
    assert.equal(notifications.at(-1)?.kind, 'critical');
    assert.deepEqual(signals, []);

    // Ten minutes after the last one, a still-critical server tells the session again.
    advance(10 * 60_000);
    await watchdog.tick();
    assert.equal(deliveries.length, 3);
  });
});

test('critical: the session\'s largest tool gets SIGTERM, then the session and the user are told', async () => {
  await withHarness({}, async ({ proc, watchdog, deliveries, notifications, signals, sleeps, setOnSignal }) => {
    // The process exits on SIGTERM.
    setOnSignal(async (pid, signal) => {
      if (signal === 'SIGTERM') await proc.removeProcess(pid);
    });
    await proc.setMemory(16_000, 400);
    await watchdog.tick();

    assert.deepEqual(signals, [{ pid: 4812, signal: 'SIGTERM' }]);
    assert.deepEqual(sleeps, [3000]);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].sessionId, 'app-1');
    assert.match(deliveries[0].text, /CloudCLI stopped `python3 g3\.py` \(PID 4812\), which was using 11\.0 GB, because the server had only 2% memory left\./);
    assert.doesNotMatch(deliveries[0].text, /SIGTERM/);
    assert.deepEqual(notifications.map((entry) => [entry.kind, entry.sessionId, entry.pid]), [['stopped', 'app-1', 4812]]);
    assert.equal(watchdog.getStatus().lastAction?.kind, 'stopped');
  });
});

test('critical: a process still running after the grace period gets SIGKILL', async () => {
  await withHarness({}, async ({ proc, watchdog, deliveries, signals }) => {
    await proc.setMemory(16_000, 400);
    await watchdog.tick();
    assert.deepEqual(signals, [{ pid: 4812, signal: 'SIGTERM' }, { pid: 4812, signal: 'SIGKILL' }]);
    assert.match(deliveries[0].text, /did not exit on SIGTERM within a few seconds, so it was killed/);
  });
});

test('critical: a pid reused by another process is never signalled', async () => {
  await withHarness({}, async ({ proc, watchdog, deliveries, signals, setOnSleep, setOnAttribute }) => {
    await proc.setMemory(16_000, 400);

    // The hog exits after SIGTERM and a new process gets its pid during the grace period: no SIGKILL.
    setOnSleep(async () => {
      await proc.addProcess({ pid: 4812, ppid: 1, name: 'vim', rssMiB: 50, startTime: '999' });
    });
    await watchdog.tick();
    assert.deepEqual(signals, [{ pid: 4812, signal: 'SIGTERM' }]);
    assert.equal(deliveries.length, 1);

    // The pid is reused between the scan and the first signal: nothing is sent at all.
    signals.length = 0;
    deliveries.length = 0;
    setOnSleep(() => {});
    await proc.addProcess({
      pid: 4900, ppid: 1, name: 'python3', argv: ['python3', 'h4.py'], rssMiB: 9 * 1024, startTime: '800',
      env: { CLOUDCLI_SESSION_ID: 'app-2' },
    });
    await proc.removeProcess(4812);
    let swapped = false;
    setOnAttribute(() => {
      if (!swapped) {
        swapped = true;
        writeFileSync(path.join(proc.root, '4900', 'stat'), `4900 (other) S 1 ${Array(17).fill('0').join(' ')} 12345 0 0\n`);
      }
    });
    await watchdog.tick();
    assert.deepEqual(signals, []);
    assert.deepEqual(deliveries, []);
  });
});

test('critical: the agent CLI is not stopped in place of its tool, and the server never is', async () => {
  await withHarness({}, async ({ proc, watchdog, signals, setOnSignal }) => {
    setOnSignal(async (pid) => proc.removeProcess(pid));
    // The server itself is the largest process, and carries a session tag (started from a session).
    await proc.addProcess({ pid: SERVER_PID, ppid: 1, name: 'node', rssMiB: 30 * 1024, env: { CLOUDCLI_SESSION_ID: 'app-1' } });
    await proc.setMemory(64_000, 1_000);
    await watchdog.tick();
    assert.deepEqual(signals.map((entry) => entry.pid), [4812]);
  });
});

test('critical with only untagged hogs: the user is told, nothing is stopped', async (t) => {
  const logs = captureLogs(t);
  await withHarness({}, async ({ proc, watchdog, deliveries, notifications, signals, advance }) => {
    await proc.removeProcess(4812);
    await proc.addProcess({ pid: 900, ppid: 1, name: 'java', argv: ['java', '-jar', 'big.jar'], rssMiB: 20 * 1024 });
    await proc.setMemory(32_000, 600);
    await watchdog.tick();
    assert.deepEqual(signals, []);
    // The sessions there are too small to stop; the heaviest is still told, and the user hears about the outsider.
    assert.deepEqual(notifications.map((entry) => entry.kind).sort(), ['critical', 'untagged']);
    const untagged = notifications.find((entry) => entry.kind === 'untagged');
    assert.match(untagged?.text ?? '', /`java -jar big\.jar` \(PID 900, 20\.0 GB\), was not started by CloudCLI, so it was not stopped/);
    // Stopping is on: the session and the user hear why nothing was stopped, not that stopping is off.
    const critical = notifications.find((entry) => entry.kind === 'critical');
    assert.match(critical?.text ?? '', /No session process is large enough to stop; the session was told\.$/);
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0].text, /None of this session's processes is large enough for CloudCLI to stop/);
    assert.doesNotMatch(deliveries[0].text, /turned off/);
    const lines = logs();
    assert.ok(lines.some((line) => line.includes('Memory critical, nothing stopped (no session process is large enough to stop): warning session app-1')), lines.join('\n'));
    assert.ok(lines.some((line) => line.includes('Memory critical, nothing stopped: the largest process is not a CloudCLI session\'s')), lines.join('\n'));

    // Debounced like a session warning.
    advance(60_000);
    await watchdog.tick();
    assert.equal(notifications.length, 2);
  });
});

/** Records the watchdog's log lines (console.log and console.warn) for the rest of the test, and silences them. */
function captureLogs(t: TestContext): () => string[] {
  const lines: string[] = [];
  const record = (...args: unknown[]) => {
    lines.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  };
  t.mock.method(console, 'log', record);
  t.mock.method(console, 'warn', record);
  return () => lines.filter((line) => line.startsWith('[MemoryWatchdog]'));
}

test('critical stop with a larger outsider: one notification, and the log says what was stopped and what was only reported', async (t) => {
  const logs = captureLogs(t);
  await withHarness({}, async ({ proc, watchdog, deliveries, notifications, signals, setOnSignal }) => {
    setOnSignal(async (pid, signal) => {
      if (signal === 'SIGTERM') await proc.removeProcess(pid);
    });
    // A process CloudCLI did not start uses more than the whole session.
    await proc.addProcess({ pid: 900, ppid: 1, name: 'java', argv: ['java', '-jar', 'big.jar'], rssMiB: 20 * 1024 });
    await proc.setMemory(32_000, 600);
    await watchdog.tick();

    assert.deepEqual(signals, [{ pid: 4812, signal: 'SIGTERM' }]);
    assert.equal(deliveries.length, 1);
    assert.deepEqual(notifications.map((entry) => [entry.kind, entry.sessionId, entry.pid]), [['stopped', 'app-1', 4812]]);
    assert.equal(
      notifications[0].text,
      'Memory critically low (1% left): stopped `python3 g3.py` (PID 4812, 11.0 GB). The session was told. '
        + 'A larger process, `java -jar big.jar` (PID 900, 20.0 GB), was not started by CloudCLI, so it was left running.',
    );
    const lines = logs();
    assert.ok(lines.some((line) => line.includes('Memory critical: stopped PID 4812 (11.0 GB) of session app-1')), lines.join('\n'));
    assert.ok(lines.some((line) => line.includes('PID 900 (20.0 GB) is not a CloudCLI session\'s process: reported, not stopped')), lines.join('\n'));
    assert.ok(!lines.some((line) => line.includes('nothing was stopped')), lines.join('\n'));
  });
});

test('the ticks after a critical stop do not report "nothing was stopped" for the same episode', async (t) => {
  const logs = captureLogs(t);
  await withHarness({}, async ({ proc, watchdog, deliveries, notifications, signals, setOnSignal, advance }) => {
    setOnSignal(async (pid, signal) => {
      if (signal === 'SIGTERM') await proc.removeProcess(pid);
    });
    // An outsider smaller than the session, and an agent CLI too small to stop on a 64 GB machine.
    await proc.addProcess({ pid: 900, ppid: 1, name: 'node', argv: ['node', 'vscode-server'], rssMiB: 900 });
    await proc.setMemory(64_000, 1_500);
    await watchdog.tick();
    assert.deepEqual(signals.map((entry) => entry.pid), [4812]);
    assert.deepEqual(notifications.map((entry) => entry.kind), ['stopped']);

    // Memory is still critical while the freed memory shows up: the outsider is now the largest process.
    for (let index = 0; index < 3; index += 1) {
      advance(10_000);
      await watchdog.tick();
    }
    assert.equal(watchdog.getStatus().level, 'critical');
    assert.deepEqual(signals.map((entry) => entry.pid), [4812], 'nothing else is stopped');
    assert.deepEqual(notifications.map((entry) => entry.kind), ['stopped'], 'no second notification');
    assert.equal(deliveries.length, 1);
    const lines = logs();
    assert.ok(!lines.some((line) => line.includes('nothing was stopped')), lines.join('\n'));
    assert.equal(watchdog.getStatus().lastAction?.kind, 'stopped');
  });
});

test('turned off: nothing happens even at critical', async () => {
  await withHarness({ settings: { enabled: false } }, async ({ proc, watchdog, deliveries, notifications, signals }) => {
    await proc.setMemory(16_000, 100);
    await watchdog.tick();
    assert.deepEqual([deliveries, notifications, signals], [[], [], []]);
  });
});

test('PSI stalls trigger a scan between the periodic ones without changing the level', async () => {
  await withHarness({}, async ({ proc, watchdog, deliveries }) => {
    await proc.setMemory(16_000, 8_000);
    await proc.setPressure(40, 10);
    await watchdog.tick();
    assert.equal(watchdog.getStatus().level, 'ok');
    assert.deepEqual(watchdog.getStatus().pressure, { someAvg10: 40, fullAvg10: 10 });
    assert.deepEqual(deliveries, []);
  });
});

test('the watchdog only starts on Linux with /proc', async () => {
  const proc = await createFakeProc();
  try {
    const make = (platform: NodeJS.Platform, procRoot: string) => createMemoryWatchdog({
      procRoot,
      uid: 0,
      serverPid: SERVER_PID,
      platform,
      readSettings: () => DEFAULT_SETTINGS,
      isKnownSession: () => false,
      deliverToSession: async () => 'failed',
      notifyUser: () => {},
      sendSignal: () => { throw new Error('never'); },
      sleep: async () => {},
      now: () => 0,
    });
    assert.equal(make('darwin', proc.root).start(), false);
    assert.equal(make('linux', proc.root).start(), false, 'no meminfo in the tree yet');
    await proc.setMemory(1000, 900);
    const linux = make('linux', proc.root);
    assert.equal(linux.start(), true);
    assert.equal(linux.getStatus().running, true);
    linux.stop();
    assert.equal(linux.getStatus().running, false);
  } finally {
    await proc.cleanup();
  }
});
