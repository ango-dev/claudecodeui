import { setTimeout as sleep } from 'node:timers/promises';

import { readProcessStartTime, scanProcesses } from '@/modules/memory-watchdog/index.js';
import type { WatchedProcess } from '@/shared/types.js';

/**
 * Stopping what the previous server process left running for the sessions it
 * was working in.
 *
 * A restart only takes the agents down with the server when the service
 * manager signals the whole control group (systemd's default). When just the
 * server dies — the kernel's OOM killer picks it, it is killed by pid, or a
 * process manager restarts only it — the agent CLIs and the tools they
 * started are re-parented and keep going: a Claude CLI finishes the tool it
 * was running, asks the model for the next step and writes the answer into
 * the same transcript, and Codex's commands run to the end. Resuming such a
 * session would put a second agent on the same conversation and the same
 * files. Every agent process, and everything it starts, carries the session
 * it works for (`CLOUDCLI_SESSION_ID`), which is how they are found here.
 */

/** How long a SIGTERMed leftover gets to exit before SIGKILL; the memory watchdog's grace too. */
const STOP_GRACE_MS = 3_000;

type Signal = 'SIGTERM' | 'SIGKILL';

/** What stopping the leftovers needs; the defaults are the real machine, tests pass fakes. */
type LeftoverStopDependencies = {
  procRoot: string;
  /** The user whose processes are looked at: the server's own. */
  uid: number;
  /** This server: it, its ancestors and its descendants are never leftovers. */
  serverPid: number;
  platform: NodeJS.Platform;
  scan(procRoot: string, uid: number): Promise<WatchedProcess[]>;
  readStartTime(procRoot: string, pid: number): Promise<string | null>;
  sendSignal(pid: number, signal: Signal): void;
  wait(ms: number): Promise<void>;
};

/** One process that was stopped; returned for logging and tests. */
type StoppedLeftover = {
  pid: number;
  sessionId: string;
  command: string;
  killed: boolean;
};

const defaultDependencies = (): LeftoverStopDependencies => ({
  procRoot: '/proc',
  uid: typeof process.getuid === 'function' ? process.getuid() : -1,
  serverPid: process.pid,
  platform: process.platform,
  scan: scanProcesses,
  readStartTime: readProcessStartTime,
  sendSignal: (pid, signal) => {
    process.kill(pid, signal);
  },
  wait: (ms) => sleep(ms).then(() => undefined),
});

/**
 * The pids that are this server or belong to it: its ancestors (a CloudCLI
 * started from inside an agent session inherits that session's tag) and every
 * process it started since boot.
 */
function readServerLineage(processes: WatchedProcess[], serverPid: number): Set<number> {
  const parentOf = new Map(processes.map((entry) => [entry.pid, entry.ppid]));
  const lineage = new Set<number>([serverPid]);
  for (let pid = parentOf.get(serverPid); pid !== undefined && pid > 1 && !lineage.has(pid); pid = parentOf.get(pid)) {
    lineage.add(pid);
  }
  const isDescendant = (pid: number): boolean => {
    const seen = new Set<number>();
    for (let current = parentOf.get(pid); current !== undefined && current > 1 && !seen.has(current); current = parentOf.get(current)) {
      if (current === serverPid) {
        return true;
      }
      seen.add(current);
    }
    return false;
  };
  for (const entry of processes) {
    if (isDescendant(entry.pid)) {
      lineage.add(entry.pid);
    }
  }
  return lineage;
}

/** Whether `target` is still the process the scan saw (a reused pid has another start time). */
async function isSameProcess(dependencies: LeftoverStopDependencies, target: WatchedProcess): Promise<boolean> {
  return await dependencies.readStartTime(dependencies.procRoot, target.pid) === target.startTime;
}

function trySignal(dependencies: LeftoverStopDependencies, pid: number, signal: Signal): boolean {
  try {
    dependencies.sendSignal(pid, signal);
    return true;
  } catch {
    // Most likely it exited on its own a moment ago.
    return false;
  }
}

/**
 * Stops every process still tagged with one of `sessionIds` that is not this
 * server's: SIGTERM, then SIGKILL for whatever is still there after a short
 * grace. Before each signal the pid's start time must still match the scan,
 * so a reused pid is never signalled. Linux only (it reads `/proc`); anywhere
 * else it does nothing.
 *
 * Used by the interrupted-run recovery service at boot, before it posts its
 * notices and resumes anything: a session told it was stopped, or resumed,
 * must not still have the previous process's agent working in it.
 */
export async function stopLeftoverSessionProcesses(
  sessionIds: string[],
  overrides: Partial<LeftoverStopDependencies> = {},
): Promise<StoppedLeftover[]> {
  const dependencies = { ...defaultDependencies(), ...overrides };
  const wanted = new Set(sessionIds);
  if (wanted.size === 0 || dependencies.platform !== 'linux') {
    return [];
  }

  const processes = await dependencies.scan(dependencies.procRoot, dependencies.uid);
  const lineage = readServerLineage(processes, dependencies.serverPid);
  const leftovers = processes.filter((entry) => (
    entry.sessionTag !== null
    && wanted.has(entry.sessionTag)
    && entry.pid > 1
    && !lineage.has(entry.pid)
  ));
  if (leftovers.length === 0) {
    return [];
  }

  const signalled: WatchedProcess[] = [];
  for (const target of leftovers) {
    if (await isSameProcess(dependencies, target) && trySignal(dependencies, target.pid, 'SIGTERM')) {
      signalled.push(target);
    }
  }
  if (signalled.length === 0) {
    return [];
  }
  await dependencies.wait(STOP_GRACE_MS);

  const stopped: StoppedLeftover[] = [];
  for (const target of signalled) {
    const killed = await isSameProcess(dependencies, target) && trySignal(dependencies, target.pid, 'SIGKILL');
    stopped.push({ pid: target.pid, sessionId: target.sessionTag as string, command: target.command, killed });
  }
  console.warn(`[RunRecovery] Stopped ${stopped.length} process(es) the previous server left running for interrupted sessions`, {
    processes: stopped.map((entry) => ({
      pid: entry.pid,
      sessionId: entry.sessionId,
      command: entry.command.slice(0, 120),
      ...(entry.killed ? { killed: true } : {}),
    })),
  });
  return stopped;
}
