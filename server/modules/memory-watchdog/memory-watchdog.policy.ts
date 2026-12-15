import type {
  AttributedProcess,
  MemoryAttribution,
  MemoryPressureLevel,
  MemorySnapshot,
  MemoryWatchdogSettings,
  SessionMemoryUsage,
  WatchedProcess,
} from '@/shared/types.js';

/**
 * The memory watchdog's decisions, as pure functions of what it read: the
 * pressure level (with hysteresis), which session each process counts toward,
 * whether a session is due a warning, which process to stop, and the text of
 * every message. The service (memory-watchdog.service.ts) does the I/O.
 */

/**
 * Percentage points memory has to recover past a threshold before the level
 * drops back below it. Without it, memory hovering at the threshold would
 * flip the level on every tick.
 */
const LEVEL_RELEASE_POINTS = 2;

/** At most one warning per session in this window, unless the level worsens. */
const WARNING_REPEAT_MS = 10 * 60 * 1000;

/**
 * The agent CLI is stopped instead of the largest tool only when it uses more
 * than this many times that tool's memory: a tool the agent started is the
 * usual culprit, and stopping it leaves the agent able to react, while
 * stopping the CLI ends the session's turn.
 */
const AGENT_HOG_RATIO = 2;

/**
 * Short names (`/proc/<pid>/status` `Name:`) of agent CLI binaries. A CLI
 * started through a wrapper (the npm `codex` script starts the native binary)
 * is a child of the wrapper, not of the server, so it is recognised by name.
 */
const AGENT_PROCESS_NAMES = new Set(['claude', 'codex', 'agy']);

/** Longest command shown in a message; enough to recognise it. */
const MAX_MESSAGE_COMMAND_LENGTH = 120;

/** A process is said to have grown only past this much, so normal churn is not reported. */
const MIN_REPORTED_GROWTH_BYTES = 256 * 1024 * 1024;

const LEVEL_RANK: Record<MemoryPressureLevel, number> = { ok: 0, warning: 1, critical: 2 };

/**
 * `MemAvailable` as a percentage of `MemTotal`.
 *
 * Used by the memory watchdog service, and by the tests.
 */
export function readAvailablePercent(snapshot: MemorySnapshot): number {
  return snapshot.totalBytes > 0 ? (snapshot.availableBytes / snapshot.totalBytes) * 100 : 100;
}

/**
 * The level after a tick, given the level before it. A worse level applies
 * at once; a better one only once memory has recovered `LEVEL_RELEASE_POINTS`
 * past the threshold it crossed, so a level does not flap.
 *
 * Used by the memory watchdog service each tick, and by the tests.
 */
export function nextMemoryLevel(
  previous: MemoryPressureLevel,
  availablePercent: number,
  settings: Pick<MemoryWatchdogSettings, 'warningPercent' | 'criticalPercent'>,
): MemoryPressureLevel {
  const raw: MemoryPressureLevel = availablePercent < settings.criticalPercent
    ? 'critical'
    : availablePercent < settings.warningPercent ? 'warning' : 'ok';
  if (LEVEL_RANK[raw] >= LEVEL_RANK[previous]) {
    return raw;
  }
  if (previous === 'critical' && availablePercent < settings.criticalPercent + LEVEL_RELEASE_POINTS) {
    return 'critical';
  }
  if (availablePercent < settings.warningPercent + LEVEL_RELEASE_POINTS) {
    return 'warning';
  }
  return 'ok';
}

/**
 * Works out which session each process counts toward, and sums them.
 *
 * - The server (`serverPid`) and its ancestors are left out entirely: never a
 *   hog, never stopped, even when they carry a tag (a CloudCLI started from
 *   inside another CloudCLI's session inherits that session's tag).
 * - A process counts toward the session its own `CLOUDCLI_SESSION_ID` names,
 *   when that is a session of this server (`isKnownSession`). The tag is
 *   inherited, so this holds for detached and reparented processes too.
 * - Otherwise it counts toward its nearest tagged ancestor's session, which
 *   covers a tool that started its children with a cleared environment.
 * - Anything else is untagged: reported, never stopped.
 *
 * A session's agent CLI is the tagged process the server started (its parent
 * is the server) or a known agent binary; every other tagged process is a tool.
 *
 * Used by the memory watchdog service after each scan, and by the tests.
 */
export function attributeProcesses(
  processes: WatchedProcess[],
  context: { serverPid: number; isKnownSession: (sessionId: string) => boolean },
): MemoryAttribution {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));

  const protectedPids = new Set<number>();
  for (let cursor: number | undefined = context.serverPid; cursor && cursor > 1 && !protectedPids.has(cursor);) {
    protectedPids.add(cursor);
    cursor = byPid.get(cursor)?.ppid;
  }

  const knownTags = new Map<string, boolean>();
  const isKnown = (tag: string | null): tag is string => {
    if (!tag) {
      return false;
    }
    let known = knownTags.get(tag);
    if (known === undefined) {
      known = context.isKnownSession(tag);
      knownTags.set(tag, known);
    }
    return known;
  };

  const resolveSession = (entry: WatchedProcess): string | null => {
    if (isKnown(entry.sessionTag)) {
      return entry.sessionTag;
    }
    const visited = new Set<number>([entry.pid]);
    let ancestor = byPid.get(entry.ppid);
    while (ancestor && !visited.has(ancestor.pid) && !protectedPids.has(ancestor.pid)) {
      if (isKnown(ancestor.sessionTag)) {
        return ancestor.sessionTag;
      }
      visited.add(ancestor.pid);
      ancestor = byPid.get(ancestor.ppid);
    }
    return null;
  };

  const sessions = new Map<string, SessionMemoryUsage>();
  const untagged: AttributedProcess[] = [];
  for (const entry of processes) {
    if (protectedPids.has(entry.pid)) {
      continue;
    }
    const sessionId = resolveSession(entry);
    if (!sessionId) {
      untagged.push({ ...entry, sessionId: null, role: 'untagged' });
      continue;
    }
    const role = entry.ppid === context.serverPid || AGENT_PROCESS_NAMES.has(entry.name) ? 'agent' : 'tool';
    let usage = sessions.get(sessionId);
    if (!usage) {
      usage = { sessionId, totalBytes: 0, processes: [] };
      sessions.set(sessionId, usage);
    }
    usage.totalBytes += entry.rssBytes;
    usage.processes.push({ ...entry, sessionId, role });
  }

  const byMemory = (a: { rssBytes: number }, b: { rssBytes: number }) => b.rssBytes - a.rssBytes;
  for (const usage of sessions.values()) {
    usage.processes.sort(byMemory);
  }
  return {
    sessions: [...sessions.values()].sort((a, b) => b.totalBytes - a.totalBytes),
    untagged: untagged.sort(byMemory),
  };
}

/**
 * The process to stop at the critical level: in the heaviest session that
 * has one, its largest tool, unless the agent CLI itself is the hog (it uses
 * more than `AGENT_HOG_RATIO` times that tool's memory, or there is no tool
 * worth stopping). Processes under `minBytes` are never chosen: stopping them
 * would not give back enough memory to matter. Untagged processes are never
 * candidates; the attribution has already left the server out.
 *
 * Used by the memory watchdog service at the critical level, and by the tests.
 */
export function chooseStopTarget(
  attribution: MemoryAttribution,
  minBytes: number,
): { session: SessionMemoryUsage; target: AttributedProcess } | null {
  for (const session of attribution.sessions) {
    const largestTool = session.processes.find((entry) => entry.role === 'tool');
    const largestAgent = session.processes.find((entry) => entry.role === 'agent');
    const toolWorthStopping = largestTool && largestTool.rssBytes >= minBytes ? largestTool : null;
    const agentWorthStopping = largestAgent && largestAgent.rssBytes >= minBytes ? largestAgent : null;
    const agentIsHog = agentWorthStopping
      && (!toolWorthStopping || agentWorthStopping.rssBytes > AGENT_HOG_RATIO * toolWorthStopping.rssBytes);
    const target = agentIsHog ? agentWorthStopping : toolWorthStopping ?? agentWorthStopping;
    if (target) {
      return { session, target };
    }
  }
  return null;
}

/**
 * The largest process CloudCLI did not start, when it is also the largest
 * process of all (bigger than every session's): only then can a report call
 * it "the largest process". Null when there is none, or a session's process
 * is at least as large.
 *
 * Used by the memory watchdog service at the critical level when nothing was
 * stopped, and by the tests.
 */
export function findLargestOutsider(attribution: MemoryAttribution): AttributedProcess | null {
  const outsider = attribution.untagged[0];
  if (!outsider) {
    return null;
  }
  const largestSessionProcessBytes = Math.max(0, ...attribution.sessions.map((session) => session.processes[0]?.rssBytes ?? 0));
  return outsider.rssBytes > largestSessionProcessBytes ? outsider : null;
}

/** When a session was last warned, and at which level. */
type SessionWarningRecord = { level: MemoryPressureLevel; at: number };

/**
 * Whether a session is due a warning at `level`: never warned, warned at a
 * milder level, or last warned at least ten minutes ago.
 *
 * Used by the memory watchdog service before each warning, and by the tests.
 */
export function shouldWarnSession(
  record: SessionWarningRecord | undefined,
  level: MemoryPressureLevel,
  now: number,
): boolean {
  if (level === 'ok') {
    return false;
  }
  if (!record || LEVEL_RANK[level] > LEVEL_RANK[record.level]) {
    return true;
  }
  return now - record.at >= WARNING_REPEAT_MS;
}

/**
 * `bytes` for people: `512 MB`, `11.2 GB`.
 *
 * Used by the memory watchdog service for its log lines, and by the messages below.
 */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit >= 3 && value < 100 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

function formatPercent(percent: number): string {
  return `${Math.max(0, Math.floor(percent))}%`;
}

/** A command as a code span: shortened, and without backticks that would end the span early. */
function formatCommand(command: string): string {
  const flat = command.replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  const short = flat.length > MAX_MESSAGE_COMMAND_LENGTH ? `${flat.slice(0, MAX_MESSAGE_COMMAND_LENGTH - 1)}…` : flat;
  return `\`${short}\``;
}

/** What a session message or notification says about the process it names. */
type ReportedProcess = Pick<AttributedProcess, 'pid' | 'command' | 'rssBytes' | 'role'>;

const MESSAGE_PREFIX = '[CloudCLI memory watchdog]';

/**
 * The message a session gets at the warning level, or at the critical level
 * when nothing of it was stopped: automatic stopping is off
 * (`stopOnCritical` false), or none of the sessions' processes is large
 * enough to be worth stopping (`stopOnCritical` true). Names the session's
 * largest process, how much it and the session use, how fast it grew when
 * known, and what happens next.
 *
 * Used by the memory watchdog service, and by the tests.
 */
export function buildWarningMessage(input: {
  level: MemoryPressureLevel;
  availablePercent: number;
  process: ReportedProcess;
  sessionTotalBytes: number;
  growth: { bytes: number; seconds: number } | null;
  stopOnCritical: boolean;
}): string {
  const { process: hog } = input;
  const subject = `${formatCommand(hog.command)} (PID ${hog.pid})`;
  const parts = [MESSAGE_PREFIX];
  if (input.level === 'critical') {
    parts.push(`Memory is critically low: the server has ${formatPercent(input.availablePercent)} left, and ${subject} is using ${formatBytes(hog.rssBytes)}.`);
  } else {
    parts.push(`${subject} is using ${formatBytes(hog.rssBytes)} and the server has ${formatPercent(input.availablePercent)} memory left.`);
  }
  if (input.growth && input.growth.bytes >= MIN_REPORTED_GROWTH_BYTES) {
    parts.push(`It grew by ${formatBytes(input.growth.bytes)} in the last ${Math.round(input.growth.seconds)} s.`);
  }
  // Mentioned when the rest of the session adds a noticeable amount.
  if (input.sessionTotalBytes - hog.rssBytes >= Math.max(MIN_REPORTED_GROWTH_BYTES, hog.rssBytes * 0.1)) {
    parts.push(`This session's processes use ${formatBytes(input.sessionTotalBytes)} in total.`);
  }
  if (input.level === 'critical') {
    parts.push(input.stopOnCritical
      ? 'Stop it now or rerun it using less memory. None of this session\'s processes is large enough for CloudCLI to stop, so the system may soon kill processes on its own, possibly CloudCLI itself.'
      : 'Stop it now or rerun it using less memory. Automatic stopping is turned off, so the system may soon kill processes on its own, possibly CloudCLI itself.');
  } else if (input.stopOnCritical) {
    parts.push('Stop it or rerun it using less memory, or CloudCLI will stop it if memory runs critically low.');
  } else {
    parts.push('Stop it or rerun it using less memory before the server runs out.');
  }
  return parts.join(' ');
}

/**
 * The message a session gets after CloudCLI stopped one of its processes:
 * what was stopped, why, and how to retry more carefully.
 *
 * Used by the memory watchdog service, and by the tests.
 */
export function buildStoppedMessage(input: {
  availablePercent: number;
  process: ReportedProcess;
  killed: boolean;
}): string {
  const { process: stopped } = input;
  const what = stopped.role === 'agent'
    ? `this session's own agent process ${formatCommand(stopped.command)} (PID ${stopped.pid})`
    : `${formatCommand(stopped.command)} (PID ${stopped.pid})`;
  return [
    MESSAGE_PREFIX,
    `CloudCLI stopped ${what}, which was using ${formatBytes(stopped.rssBytes)}, because the server had only ${formatPercent(input.availablePercent)} memory left.`,
    input.killed ? 'It did not exit on SIGTERM within a few seconds, so it was killed.' : '',
    'If it is still needed, rerun it in a way that uses less memory (smaller batches, streaming instead of loading everything at once),',
    'or cap it, for example with `systemd-run --user --scope -p MemoryMax=4G <command>` or `ulimit -v`.',
    'Check with the user before starting anything large again.',
  ].filter(Boolean).join(' ');
}

/** A process as the user's notifications name it. */
function formatNotificationSubject(process: ReportedProcess): string {
  return `${formatCommand(process.command)} (PID ${process.pid}, ${formatBytes(process.rssBytes)})`;
}

/**
 * The short line the user's notification channels (push, desktop, Discord
 * aside, which posts fixed text) show for what the watchdog did. One tick
 * sends at most one of these per session, so each says everything that
 * happened: `stopped` also names a larger `outsider` that was left running,
 * and `critical` says why nothing was stopped (`stopOnCritical` off, or
 * nothing large enough).
 *
 * Used by the memory watchdog service, and by the tests.
 */
export function buildUserNotificationText(input: {
  kind: 'warning' | 'critical' | 'stopped' | 'untagged';
  availablePercent: number;
  process: ReportedProcess | null;
  stopOnCritical?: boolean;
  outsider?: ReportedProcess | null;
}): string {
  const left = formatPercent(input.availablePercent);
  const subject = input.process ? formatNotificationSubject(input.process) : null;
  switch (input.kind) {
    case 'stopped':
      return [
        `Memory critically low (${left} left): stopped ${subject ?? 'a process'}. The session was told.`,
        input.outsider ? `A larger process, ${formatNotificationSubject(input.outsider)}, was not started by CloudCLI, so it was left running.` : '',
      ].filter(Boolean).join(' ');
    case 'critical':
      return `Memory critically low (${left} left)${subject ? `: ${subject} is the largest process of its session` : ''}. ${
        input.stopOnCritical ? 'No session process is large enough to stop' : 'Automatic stopping is off'
      }; the session was told.`;
    case 'untagged':
      return `Memory critically low (${left} left)${subject ? `. The largest process, ${subject}, was not started by CloudCLI, so it was not stopped` : ''}.`;
    default:
      return `Memory low (${left} left)${subject ? `: ${subject} uses the most` : ''}. The session was told.`;
  }
}
