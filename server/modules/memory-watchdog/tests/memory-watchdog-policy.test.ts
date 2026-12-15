import assert from 'node:assert/strict';
import test from 'node:test';

import {
  attributeProcesses,
  buildStoppedMessage,
  buildUserNotificationText,
  buildWarningMessage,
  chooseStopTarget,
  findLargestOutsider,
  formatBytes,
  nextMemoryLevel,
  readAvailablePercent,
  shouldWarnSession,
} from '@/modules/memory-watchdog/memory-watchdog.policy.js';
import type { WatchedProcess } from '@/shared/types.js';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const SERVER_PID = 100;
const THRESHOLDS = { warningPercent: 15, criticalPercent: 5 };
const KNOWN = new Set(['app-1', 'app-2']);
const isKnownSession = (sessionId: string) => KNOWN.has(sessionId);

function proc(pid: number, ppid: number, name: string, rssMiB: number, sessionTag: string | null = null): WatchedProcess {
  return { pid, ppid, uid: 1000, name, command: name, rssBytes: rssMiB * MiB, startTime: String(pid * 10), sessionTag };
}

test('the available percentage is MemAvailable over MemTotal', () => {
  assert.equal(readAvailablePercent({ totalBytes: 200, availableBytes: 30 }), 15);
});

test('levels: thresholds apply at once on the way down', () => {
  assert.equal(nextMemoryLevel('ok', 40, THRESHOLDS), 'ok');
  assert.equal(nextMemoryLevel('ok', 14.9, THRESHOLDS), 'warning');
  assert.equal(nextMemoryLevel('ok', 4.9, THRESHOLDS), 'critical');
  assert.equal(nextMemoryLevel('warning', 4, THRESHOLDS), 'critical');
});

test('levels: recovering needs two points past the threshold (hysteresis)', () => {
  // Just above the critical threshold stays critical; two points above drops to warning.
  assert.equal(nextMemoryLevel('critical', 5.5, THRESHOLDS), 'critical');
  assert.equal(nextMemoryLevel('critical', 7, THRESHOLDS), 'warning');
  // Just above the warning threshold stays warning; two points above is ok.
  assert.equal(nextMemoryLevel('warning', 16, THRESHOLDS), 'warning');
  assert.equal(nextMemoryLevel('warning', 17, THRESHOLDS), 'ok');
  // A jump from critical straight to plenty of memory is ok.
  assert.equal(nextMemoryLevel('critical', 50, THRESHOLDS), 'ok');
  // Critical recovering into the warning hysteresis band is still a warning.
  assert.equal(nextMemoryLevel('critical', 16, THRESHOLDS), 'warning');
});

test('debounce: one warning per session per ten minutes unless the level worsens', () => {
  const at = 1_000_000;
  assert.equal(shouldWarnSession(undefined, 'warning', at), true);
  assert.equal(shouldWarnSession({ level: 'warning', at }, 'warning', at + 60_000), false);
  assert.equal(shouldWarnSession({ level: 'warning', at }, 'warning', at + 9 * 60_000), false);
  assert.equal(shouldWarnSession({ level: 'warning', at }, 'warning', at + 10 * 60_000), true);
  // Worse: at once.
  assert.equal(shouldWarnSession({ level: 'warning', at }, 'critical', at + 1_000), true);
  // Back to a milder level does not re-warn early.
  assert.equal(shouldWarnSession({ level: 'critical', at }, 'warning', at + 1_000), false);
  assert.equal(shouldWarnSession(undefined, 'ok', at), false);
});

test('attribution: sessions are summed from tags, reparented and env-cleared processes included', () => {
  const attribution = attributeProcesses([
    proc(1, 0, 'systemd', 10),
    proc(50, 1, 'npm', 60),
    proc(SERVER_PID, 50, 'node', 300),
    proc(200, SERVER_PID, 'claude', 500, 'app-1'),
    proc(210, 200, 'bash', 5, 'app-1'),
    // Detached with nohup; its shell exited, so init adopted it. The tag came along.
    proc(300, 1, 'python3', 11 * 1024, 'app-1'),
    // Started by the tool with `env -i`: no tag, but its parent has one.
    proc(310, 300, 'worker', 700, null),
    proc(400, SERVER_PID, 'codex', 200, 'app-2'),
    proc(410, 400, 'cargo', 900, 'app-2'),
    // Something outside CloudCLI.
    proc(500, 1, 'java', 4 * 1024, null),
    // Tagged by an outer CloudCLI this server does not know.
    proc(600, 1, 'make', 100, 'other-servers-session'),
  ], { serverPid: SERVER_PID, isKnownSession });

  assert.deepEqual(attribution.sessions.map((session) => session.sessionId), ['app-1', 'app-2']);
  const [first, second] = attribution.sessions;
  assert.equal(first.totalBytes, (500 + 5 + 11 * 1024 + 700) * MiB);
  assert.deepEqual(first.processes.map((entry) => [entry.pid, entry.role]), [
    [300, 'tool'], [310, 'tool'], [200, 'agent'], [210, 'tool'],
  ]);
  assert.deepEqual(second.processes.map((entry) => [entry.pid, entry.role]), [[410, 'tool'], [400, 'agent']]);
  // The server and its ancestors appear nowhere.
  assert.deepEqual(attribution.untagged.map((entry) => entry.pid), [500, 600, 1]);
});

test('attribution: the server is left out even when it carries a tag of a known session', () => {
  // A CloudCLI started from inside one of this server's own sessions (a dev
  // server run by an agent) inherits its tag; it must never be its hog.
  const attribution = attributeProcesses([
    proc(50, 1, 'bash', 5, 'app-1'),
    proc(SERVER_PID, 50, 'node', 8 * 1024, 'app-1'),
    proc(200, SERVER_PID, 'claude', 400, 'app-2'),
  ], { serverPid: SERVER_PID, isKnownSession });
  assert.deepEqual(attribution.sessions.map((session) => [session.sessionId, session.processes.map((entry) => entry.pid)]), [
    ['app-2', [200]],
  ]);
  assert.equal(chooseStopTarget(attribution, 100 * MiB)?.target.pid, 200);
});

test('stop target: the largest tool of the heaviest session, not the agent CLI', () => {
  const attribution = attributeProcesses([
    proc(SERVER_PID, 1, 'node', 300),
    proc(200, SERVER_PID, 'claude', 900, 'app-1'),
    proc(300, 200, 'python3', 600, 'app-1'),
    proc(301, 200, 'python3', 400, 'app-1'),
    proc(500, 1, 'java', 20 * 1024, null),
  ], { serverPid: SERVER_PID, isKnownSession });
  const choice = chooseStopTarget(attribution, 256 * MiB);
  assert.equal(choice?.session.sessionId, 'app-1');
  assert.equal(choice?.target.pid, 300, 'a tool, though the CLI is larger: it is not more than twice the tool');
});

test('stop target: the agent CLI when it is the hog', () => {
  const attribution = attributeProcesses([
    proc(SERVER_PID, 1, 'node', 300),
    proc(200, SERVER_PID, 'claude', 6 * 1024, 'app-1'),
    proc(300, 200, 'python3', 600, 'app-1'),
  ], { serverPid: SERVER_PID, isKnownSession });
  assert.equal(chooseStopTarget(attribution, 256 * MiB)?.target.pid, 200);
  // Also when no tool is big enough to matter.
  const onlySmallTools = attributeProcesses([
    proc(200, SERVER_PID, 'codex', 700, 'app-2'),
    proc(300, 200, 'rg', 20, 'app-2'),
  ], { serverPid: SERVER_PID, isKnownSession });
  assert.equal(chooseStopTarget(onlySmallTools, 256 * MiB)?.target.pid, 200);
});

test('stop target: never untagged processes, never anything too small to help', () => {
  const untaggedOnly = attributeProcesses([
    proc(SERVER_PID, 1, 'node', 300),
    proc(500, 1, 'java', 20 * 1024, null),
    proc(600, 1, 'make', 3 * 1024, 'not-a-session-here'),
  ], { serverPid: SERVER_PID, isKnownSession });
  assert.equal(chooseStopTarget(untaggedOnly, 256 * MiB), null);

  const tiny = attributeProcesses([
    proc(200, SERVER_PID, 'claude', 100, 'app-1'),
    proc(300, 200, 'sleep', 2, 'app-1'),
  ], { serverPid: SERVER_PID, isKnownSession });
  assert.equal(chooseStopTarget(tiny, 256 * MiB), null);
});

test('stop target: moves on to the next session when the heaviest has nothing worth stopping', () => {
  const attribution = attributeProcesses([
    // app-1 is heaviest only through many small tools.
    ...Array.from({ length: 10 }, (_, index) => proc(300 + index, 1, 'node', 200, 'app-1')),
    proc(400, SERVER_PID, 'codex', 100, 'app-2'),
    proc(410, 400, 'cargo', 1024, 'app-2'),
  ], { serverPid: SERVER_PID, isKnownSession });
  assert.equal(attribution.sessions[0].sessionId, 'app-1');
  assert.equal(chooseStopTarget(attribution, 256 * MiB)?.target.pid, 410);
});

test('the largest outsider is named only when it is larger than every session process', () => {
  const sessionProcesses = [proc(200, SERVER_PID, 'claude', 500, 'app-1'), proc(4812, 1, 'python3', 2048, 'app-1')];
  const small = attributeProcesses([...sessionProcesses, proc(900, 1, 'java', 1024, null)], { serverPid: SERVER_PID, isKnownSession });
  assert.equal(findLargestOutsider(small), null);
  const large = attributeProcesses([...sessionProcesses, proc(900, 1, 'java', 4096, null)], { serverPid: SERVER_PID, isKnownSession });
  assert.equal(findLargestOutsider(large)?.pid, 900);
  assert.equal(findLargestOutsider(attributeProcesses(sessionProcesses, { serverPid: SERVER_PID, isKnownSession })), null);
  // With no session at all, any outsider is the largest process.
  assert.equal(findLargestOutsider(attributeProcesses([proc(900, 1, 'java', 10, null)], { serverPid: SERVER_PID, isKnownSession }))?.pid, 900);
});

test('messages name the process, its memory and what happens next', () => {
  const hog = { pid: 4812, command: 'python3 g3.py', rssBytes: 11.2 * GiB, role: 'tool' as const };
  const warning = buildWarningMessage({
    level: 'warning', availablePercent: 9.4, process: hog, sessionTotalBytes: 11.3 * GiB, growth: null, stopOnCritical: true,
  });
  assert.equal(
    warning,
    '[CloudCLI memory watchdog] `python3 g3.py` (PID 4812) is using 11.2 GB and the server has 9% memory left. '
      + 'Stop it or rerun it using less memory, or CloudCLI will stop it if memory runs critically low.',
  );

  const withGrowth = buildWarningMessage({
    level: 'warning', availablePercent: 9, process: hog, sessionTotalBytes: 14 * GiB,
    growth: { bytes: 2 * GiB, seconds: 60 }, stopOnCritical: false,
  });
  assert.match(withGrowth, /It grew by 2\.0 GB in the last 60 s\./);
  assert.match(withGrowth, /This session's processes use 14\.0 GB in total\./);
  assert.match(withGrowth, /before the server runs out\.$/);

  const critical = buildWarningMessage({
    level: 'critical', availablePercent: 3, process: { ...hog, command: 'echo `rm -rf`' }, sessionTotalBytes: hog.rssBytes, growth: null, stopOnCritical: false,
  });
  assert.match(critical, /^\[CloudCLI memory watchdog\] Memory is critically low: the server has 3% left, and `echo 'rm -rf'` \(PID 4812\)/);
  assert.match(critical, /Automatic stopping is turned off/);

  const stopped = buildStoppedMessage({ availablePercent: 3, process: hog, killed: true });
  assert.match(stopped, /CloudCLI stopped `python3 g3\.py` \(PID 4812\), which was using 11\.2 GB, because the server had only 3% memory left\./);
  assert.match(stopped, /did not exit on SIGTERM/);
  assert.match(buildStoppedMessage({ availablePercent: 3, process: { ...hog, role: 'agent' }, killed: false }), /this session's own agent process/);

  assert.equal(
    buildUserNotificationText({ kind: 'untagged', availablePercent: 2, process: { pid: 9, command: 'java -jar big.jar', rssBytes: 20 * GiB, role: 'untagged' } }),
    'Memory critically low (2% left). The largest process, `java -jar big.jar` (PID 9, 20.0 GB), was not started by CloudCLI, so it was not stopped.',
  );
  const python = { pid: 4812, command: 'python3 g3.py', rssBytes: 11 * GiB, role: 'tool' as const };
  const java = { pid: 9, command: 'java -jar big.jar', rssBytes: 20 * GiB, role: 'untagged' as const };
  assert.equal(
    buildUserNotificationText({ kind: 'stopped', availablePercent: 2, process: python, outsider: java }),
    'Memory critically low (2% left): stopped `python3 g3.py` (PID 4812, 11.0 GB). The session was told. '
      + 'A larger process, `java -jar big.jar` (PID 9, 20.0 GB), was not started by CloudCLI, so it was left running.',
  );
  assert.equal(
    buildUserNotificationText({ kind: 'stopped', availablePercent: 2, process: python }),
    'Memory critically low (2% left): stopped `python3 g3.py` (PID 4812, 11.0 GB). The session was told.',
  );
  assert.match(buildUserNotificationText({ kind: 'critical', availablePercent: 2, process: python, stopOnCritical: false }), /Automatic stopping is off; the session was told\.$/);
  assert.match(buildUserNotificationText({ kind: 'critical', availablePercent: 2, process: python, stopOnCritical: true }), /No session process is large enough to stop; the session was told\.$/);
  assert.match(
    buildWarningMessage({ level: 'critical', availablePercent: 3, process: hog, sessionTotalBytes: hog.rssBytes, growth: null, stopOnCritical: true }),
    /None of this session's processes is large enough for CloudCLI to stop, so the system may soon kill processes on its own/,
  );
  assert.equal(formatBytes(512 * MiB), '512 MB');
  assert.equal(formatBytes(150 * GiB), '150 GB');
});
