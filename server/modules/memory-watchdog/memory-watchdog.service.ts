import { existsSync } from 'node:fs';
import path from 'node:path';

import {
  attributeProcesses,
  buildStoppedMessage,
  buildUserNotificationText,
  buildWarningMessage,
  chooseStopTarget,
  formatBytes,
  nextMemoryLevel,
  readAvailablePercent,
  shouldWarnSession,
} from '@/modules/memory-watchdog/memory-watchdog.policy.js';
import {
  readMemoryPressure,
  readMemorySnapshot,
  readProcessStartTime,
  scanProcesses,
} from '@/modules/memory-watchdog/memory-watchdog.proc.js';
import type {
  AttributedProcess,
  MemoryAttribution,
  MemoryPressure,
  MemoryPressureLevel,
  MemoryWatchdogSettings,
} from '@/shared/types.js';

/**
 * The memory watchdog: every `intervalMs` it reads `/proc/meminfo` (and PSI),
 * and when memory is short it works out which session is using it, tells that
 * session's agent, and at the critical level stops the session's largest
 * process before the kernel's OOM killer picks a victim itself (under systemd
 * that victim can take the whole CloudCLI service, and every session, down).
 *
 * Steady-state cost: one small file read (two with PSI) per tick. Processes
 * are scanned only when memory is short or close to it, when PSI reports
 * stalls, and otherwise once every `PERIODIC_SCAN_EVERY_TICKS` ticks so a
 * process's growth can be reported.
 */

const DEFAULT_INTERVAL_MS = 10_000;
/** Once a minute at the default interval, while memory is healthy. */
const PERIODIC_SCAN_EVERY_TICKS = 6;
/** Scans every tick once `MemAvailable` is within this many points of the warning threshold. */
const APPROACH_POINTS = 5;
/** Scans every tick while PSI says tasks stalled on memory this much of the last 10 s. */
const PRESSURE_SCAN_AVG10 = 10;
/** How long a SIGTERMed process gets to exit before SIGKILL. */
const STOP_GRACE_MS = 3_000;
/** Never stop a process smaller than this, nor than `MIN_STOP_SHARE` of memory: it would not help. */
const MIN_STOP_BYTES = 256 * 1024 * 1024;
const MIN_STOP_SHARE = 0.02;
/** Debounce records older than this are forgotten; far longer than the ten-minute window they enforce. */
const WARNING_RECORD_TTL_MS = 60 * 60 * 1000;

type Signal = 'SIGTERM' | 'SIGKILL';

/** What the user's notification channels are told; see notifyMemoryWatchdogEvent in the notifications module. */
type MemoryWatchdogNotification = {
  kind: 'warning' | 'critical' | 'stopped' | 'untagged';
  sessionId: string | null;
  text: string;
  availablePercent: number;
  processBytes: number | null;
  pid: number | null;
};

/** The last thing the watchdog did, for Settings. */
type MemoryWatchdogAction = {
  at: string;
  kind: 'warned' | 'stopped';
  sessionId: string;
  pid: number;
  command: string;
  rssBytes: number;
  delivery: string;
};

/** What the watchdog needs from the rest of the app; the module wires the real ones, tests pass fakes. */
type MemoryWatchdogDependencies = {
  /** `/proc` in production; a fake tree in tests. */
  procRoot: string;
  /** The user whose processes are watched: the server's own. */
  uid: number;
  /** The server's pid: it and its ancestors are never reported or stopped. */
  serverPid: number;
  /** `process.platform` unless a test says otherwise. */
  platform?: NodeJS.Platform;
  intervalMs?: number;
  readSettings(): MemoryWatchdogSettings;
  /** Whether a `CLOUDCLI_SESSION_ID` names a session of this server. */
  isKnownSession(sessionId: string): boolean;
  /** Sends a message to the session's agent; resolves how (steered, queued, failed). Never rejects. */
  deliverToSession(sessionId: string, text: string): Promise<string>;
  notifyUser(notification: MemoryWatchdogNotification): void;
  /** `process.kill` in production; tests record the calls and never signal anything real. */
  sendSignal(pid: number, signal: Signal): void;
  sleep(ms: number): Promise<void>;
  now(): number;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Builds a watchdog. `start()` runs it on its timer (Linux with `/proc`
 * only; elsewhere it logs once and does nothing), `stop()` ends it, `tick()`
 * runs one check (tests drive it directly), `getStatus()` reports for
 * Settings.
 *
 * Used by memory-watchdog.module.ts for the server's watchdog, and by the tests.
 */
export function createMemoryWatchdog(dependencies: MemoryWatchdogDependencies) {
  const intervalMs = dependencies.intervalMs ?? DEFAULT_INTERVAL_MS;
  // The running timer, so start() is idempotent and stop() can clear it.
  let timer: ReturnType<typeof setInterval> | null = null;
  // Ticks never overlap: a critical tick waits out a stop's grace period.
  let ticking = false;
  // Counts ticks, to scan every PERIODIC_SCAN_EVERY_TICKS-th one while memory is healthy.
  let tickCount = 0;
  // The level after the last tick; the next one is computed from it, for hysteresis.
  let level: MemoryPressureLevel = 'ok';
  // Per session, the last warning (or stop) it got, for the ten-minute debounce.
  const sessionWarnings = new Map<string, { level: MemoryPressureLevel; at: number }>();
  // The last report of a critical level that no session accounts for.
  let untaggedReport: { level: MemoryPressureLevel; at: number } | undefined;
  // The previous scan's memory per process (`pid:startTime`), to report growth.
  let previousScan: { at: number; rssByProcess: Map<string, number> } | null = null;
  // What Settings shows: support, the last reading and the last action.
  const status = {
    supported: false,
    running: false,
    level: 'ok' as MemoryPressureLevel,
    availablePercent: null as number | null,
    availableBytes: null as number | null,
    totalBytes: null as number | null,
    pressure: null as MemoryPressure | null,
    checkedAt: null as string | null,
    lastAction: null as MemoryWatchdogAction | null,
  };

  const isSupported = (): boolean => (
    (dependencies.platform ?? process.platform) === 'linux'
    && existsSync(path.join(dependencies.procRoot, 'meminfo'))
  );

  const processKey = (entry: { pid: number; startTime: string }) => `${entry.pid}:${entry.startTime}`;

  const readGrowth = (entry: AttributedProcess): { bytes: number; seconds: number } | null => {
    const before = previousScan?.rssByProcess.get(processKey(entry));
    if (!previousScan || before === undefined) {
      return null;
    }
    return { bytes: entry.rssBytes - before, seconds: (dependencies.now() - previousScan.at) / 1000 };
  };

  const recordAction = (action: Omit<MemoryWatchdogAction, 'at'>) => {
    status.lastAction = { ...action, at: new Date(dependencies.now()).toISOString() };
  };

  /** Reports a critical level that no stoppable session process accounts for: the user is told, nothing is stopped. */
  const reportUntagged = (attribution: MemoryAttribution, availablePercent: number) => {
    const now = dependencies.now();
    if (!shouldWarnSession(untaggedReport, 'critical', now)) {
      return;
    }
    untaggedReport = { level: 'critical', at: now };
    const largest = attribution.untagged[0] ?? null;
    console.warn('[MemoryWatchdog] Memory critically low; the largest process is not a session\'s, so nothing was stopped', {
      availablePercent: Math.round(availablePercent),
      ...(largest ? { pid: largest.pid, command: largest.command, rss: formatBytes(largest.rssBytes) } : {}),
    });
    dependencies.notifyUser({
      kind: 'untagged',
      sessionId: null,
      text: buildUserNotificationText({ kind: 'untagged', availablePercent, process: largest }),
      availablePercent,
      processBytes: largest?.rssBytes ?? null,
      pid: largest?.pid ?? null,
    });
  };

  /** Tells the heaviest session (debounced) that memory is short, and the user too. */
  const warnHeaviestSession = async (
    warningLevel: MemoryPressureLevel,
    attribution: MemoryAttribution,
    availablePercent: number,
    settings: MemoryWatchdogSettings,
  ): Promise<void> => {
    const heaviest = attribution.sessions[0];
    if (!heaviest) {
      if (warningLevel === 'critical') {
        reportUntagged(attribution, availablePercent);
      }
      return;
    }
    const now = dependencies.now();
    if (!shouldWarnSession(sessionWarnings.get(heaviest.sessionId), warningLevel, now)) {
      return;
    }
    sessionWarnings.set(heaviest.sessionId, { level: warningLevel, at: now });
    const hog = heaviest.processes[0];
    const text = buildWarningMessage({
      level: warningLevel,
      availablePercent,
      process: hog,
      sessionTotalBytes: heaviest.totalBytes,
      growth: readGrowth(hog),
      stopOnCritical: settings.stopOnCritical,
    });
    console.warn(`[MemoryWatchdog] Memory ${warningLevel}: warning session ${heaviest.sessionId}`, {
      availablePercent: Math.round(availablePercent),
      pid: hog.pid,
      command: hog.command,
      rss: formatBytes(hog.rssBytes),
      sessionTotal: formatBytes(heaviest.totalBytes),
    });
    const delivery = await dependencies.deliverToSession(heaviest.sessionId, text);
    recordAction({ kind: 'warned', sessionId: heaviest.sessionId, pid: hog.pid, command: hog.command, rssBytes: hog.rssBytes, delivery });
    dependencies.notifyUser({
      kind: warningLevel === 'critical' ? 'critical' : 'warning',
      sessionId: heaviest.sessionId,
      text: buildUserNotificationText({ kind: warningLevel === 'critical' ? 'critical' : 'warning', availablePercent, process: hog }),
      availablePercent,
      processBytes: hog.rssBytes,
      pid: hog.pid,
    });
  };

  /**
   * Signals the process measured in this tick's scan: SIGTERM, then SIGKILL
   * if it is still there after the grace period. Before each signal the pid's
   * start time is read again and must match the scan, so a pid that has
   * meanwhile been reused by another process is never signalled.
   */
  const stopProcess = async (target: AttributedProcess): Promise<{ stopped: boolean; killed: boolean }> => {
    if (target.pid === dependencies.serverPid || target.pid <= 1) {
      return { stopped: false, killed: false };
    }
    if (await readProcessStartTime(dependencies.procRoot, target.pid) !== target.startTime) {
      console.log('[MemoryWatchdog] The chosen process is already gone; nothing to stop', { pid: target.pid });
      return { stopped: false, killed: false };
    }
    try {
      dependencies.sendSignal(target.pid, 'SIGTERM');
    } catch (error) {
      console.warn('[MemoryWatchdog] SIGTERM failed', { pid: target.pid, error: describeError(error) });
      return { stopped: false, killed: false };
    }
    console.warn(`[MemoryWatchdog] Sent SIGTERM to PID ${target.pid} (${formatBytes(target.rssBytes)}) of session ${target.sessionId}`, {
      command: target.command,
    });
    await dependencies.sleep(STOP_GRACE_MS);
    if (await readProcessStartTime(dependencies.procRoot, target.pid) !== target.startTime) {
      return { stopped: true, killed: false };
    }
    try {
      dependencies.sendSignal(target.pid, 'SIGKILL');
      console.warn(`[MemoryWatchdog] PID ${target.pid} was still running ${STOP_GRACE_MS / 1000} s after SIGTERM; sent SIGKILL`);
      return { stopped: true, killed: true };
    } catch (error) {
      // Most likely it exited between the check and the signal.
      console.warn('[MemoryWatchdog] SIGKILL failed', { pid: target.pid, error: describeError(error) });
      return { stopped: true, killed: false };
    }
  };

  /** At the critical level with stopping on: stops the heaviest session's chosen process and tells the session and the user. */
  const stopHeaviestSessionProcess = async (
    attribution: MemoryAttribution,
    availablePercent: number,
    totalBytes: number,
    settings: MemoryWatchdogSettings,
  ): Promise<void> => {
    const choice = chooseStopTarget(attribution, Math.max(MIN_STOP_BYTES, totalBytes * MIN_STOP_SHARE));
    if (!choice) {
      // Nothing of any session is worth stopping: the sessions are told, the user hears about the rest.
      await warnHeaviestSession('critical', attribution, availablePercent, { ...settings, stopOnCritical: false });
      reportUntagged(attribution, availablePercent);
      return;
    }
    const { session, target } = choice;
    const result = await stopProcess(target);
    if (!result.stopped) {
      // The next tick scans again.
      return;
    }
    sessionWarnings.set(session.sessionId, { level: 'critical', at: dependencies.now() });
    const delivery = await dependencies.deliverToSession(
      session.sessionId,
      buildStoppedMessage({ availablePercent, process: target, killed: result.killed }),
    );
    recordAction({ kind: 'stopped', sessionId: session.sessionId, pid: target.pid, command: target.command, rssBytes: target.rssBytes, delivery });
    dependencies.notifyUser({
      kind: 'stopped',
      sessionId: session.sessionId,
      text: buildUserNotificationText({ kind: 'stopped', availablePercent, process: target }),
      availablePercent,
      processBytes: target.rssBytes,
      pid: target.pid,
    });
    // A process outside CloudCLI using more than the whole session is worth the user's attention too.
    const largestUntagged = attribution.untagged[0];
    if (largestUntagged && largestUntagged.rssBytes > session.totalBytes) {
      reportUntagged(attribution, availablePercent);
    }
  };

  /** One check. Exported through the returned object so tests can drive it without timers. */
  const tick = async (): Promise<void> => {
    if (ticking) {
      return;
    }
    ticking = true;
    try {
      const settings = dependencies.readSettings();
      if (!settings.enabled) {
        level = 'ok';
        status.level = level;
        return;
      }
      const memory = await readMemorySnapshot(dependencies.procRoot);
      if (!memory) {
        return;
      }
      const pressure = await readMemoryPressure(dependencies.procRoot);
      const availablePercent = readAvailablePercent(memory);
      const previousLevel = level;
      level = nextMemoryLevel(level, availablePercent, settings);
      if (level !== previousLevel) {
        const log = level === 'ok' ? console.log : console.warn;
        log(`[MemoryWatchdog] Memory level ${previousLevel} -> ${level}`, {
          availablePercent: Math.round(availablePercent * 10) / 10,
          available: formatBytes(memory.availableBytes),
          total: formatBytes(memory.totalBytes),
          ...(pressure ? { psiSomeAvg10: pressure.someAvg10, psiFullAvg10: pressure.fullAvg10 } : {}),
        });
      }
      Object.assign(status, {
        level,
        availablePercent,
        availableBytes: memory.availableBytes,
        totalBytes: memory.totalBytes,
        pressure,
        checkedAt: new Date(dependencies.now()).toISOString(),
      });

      tickCount += 1;
      const scanDue = level !== 'ok'
        || availablePercent < settings.warningPercent + APPROACH_POINTS
        || (pressure?.someAvg10 ?? 0) >= PRESSURE_SCAN_AVG10
        || tickCount % PERIODIC_SCAN_EVERY_TICKS === 0;
      if (!scanDue) {
        return;
      }

      const processes = await scanProcesses(dependencies.procRoot, dependencies.uid);
      const attribution = attributeProcesses(processes, {
        serverPid: dependencies.serverPid,
        isKnownSession: dependencies.isKnownSession,
      });
      const scannedAt = dependencies.now();

      if (level === 'warning') {
        await warnHeaviestSession('warning', attribution, availablePercent, settings);
      } else if (level === 'critical') {
        if (settings.stopOnCritical) {
          await stopHeaviestSessionProcess(attribution, availablePercent, memory.totalBytes, settings);
        } else {
          await warnHeaviestSession('critical', attribution, availablePercent, settings);
        }
      }

      // Kept after acting, so a warning compares with the scan before this one.
      previousScan = {
        at: scannedAt,
        rssByProcess: new Map(processes.map((entry) => [processKey(entry), entry.rssBytes])),
      };
      // Entries well past the debounce window are dropped, so the map does
      // not grow with every session ever warned.
      for (const [sessionId, record] of sessionWarnings) {
        if (scannedAt - record.at >= WARNING_RECORD_TTL_MS) {
          sessionWarnings.delete(sessionId);
        }
      }
    } catch (error) {
      console.error('[MemoryWatchdog] Check failed', { error: describeError(error) });
    } finally {
      ticking = false;
    }
  };

  return {
    /** Starts the timer. Returns false (and does nothing) where there is no Linux `/proc`. */
    start(): boolean {
      if (timer) {
        return true;
      }
      status.supported = isSupported();
      if (!status.supported) {
        console.log('[MemoryWatchdog] Not started: it needs Linux with /proc');
        return false;
      }
      timer = setInterval(() => void tick(), intervalMs);
      // Never keeps the process alive on its own.
      timer.unref?.();
      status.running = true;
      console.log(`[MemoryWatchdog] Started: checking memory every ${intervalMs / 1000} s`);
      void tick();
      return true;
    },
    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      status.running = false;
    },
    tick,
    getStatus() {
      return { ...status };
    },
  };
}
