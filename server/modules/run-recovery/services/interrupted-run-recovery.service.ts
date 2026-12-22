import { inFlightRunsDb, sessionNoticesDb, sessionsDb } from '@/modules/database/index.js';
import type { InFlightRunRow } from '@/modules/database/index.js';
import { notifyServerRestarted } from '@/modules/notifications/index.js';
import { isServerShuttingDown } from '@/modules/run-recovery/services/in-flight-run-tracker.service.js';
import { stopLeftoverSessionProcesses } from '@/modules/run-recovery/services/leftover-session-process.service.js';
import { isInterruptedSessionResumeEnabled } from '@/modules/settings/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { InterruptedRunSkipReason, SessionRestartNotice } from '@/shared/types.js';
import { assertEnabledProvider } from '@/shared/utils.js';

/**
 * The turn a resumed session is sent. It is the user's message as far as the
 * agent can tell, so it says what happened and what to do, including the
 * background work (agents, subagents, backgrounded commands) the restart
 * killed along with the turn. Exported for the run-recovery tests, which check
 * that a resume sends it.
 */
export const RESUME_PROMPT =
  'CloudCLI restarted while you were working, so your last turn and any background tasks or subagents you had running were stopped. '
  + 'Check where you got to and continue the task, restarting any background work that was cut off.';

/**
 * A session the server went down again within this long of resuming is not
 * resumed a second time: the resumed work itself may be what ran the machine
 * out of memory, and resuming it again would only loop. Exported for the
 * run-recovery tests, which place a resume on either side of it.
 */
export const CRASH_LOOP_WINDOW_MS = 30 * 60 * 1000;

/**
 * The gap between two resumes. A restart after an out-of-memory kill must not
 * start every agent at once; one at a time, this far apart, lets each process
 * come up before the next.
 */
const RESUME_STAGGER_MS = 10_000;

/** The `session_notices.kind` of a restart notice; its `detail` is a SessionRestartNotice. */
const RESTART_NOTICE_KIND = 'restart';

/**
 * Sessions still waiting for their resume turn: until the network is up, then
 * for their place in the stagger. Kept so that a message queued in one of them
 * goes after the resume, not in place of it.
 */
const sessionsAwaitingResume = new Set<string>();

/**
 * Whether a session's interrupted turn is still to be resumed. Used by the
 * scheduled-message dispatcher, which leaves its queue alone until then.
 */
export function isAwaitingResume(sessionId: string): boolean {
  return sessionsAwaitingResume.has(sessionId);
}

/** What happened to one interrupted session; returned for tests and logging. */
type InterruptedRunOutcome = {
  sessionId: string;
  provider: string;
  userId: number | null;
  notice: SessionRestartNotice;
};

type RecoveryOptions = {
  runtime: ProviderRuntimeGateway;
  /** Tests shorten the stagger, or record it through `wait`. */
  staggerMs?: number;
  wait?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Stops what the previous process left running for these sessions; tests pass a recorder. */
  stopLeftovers?: (sessionIds: string[]) => Promise<unknown>;
  /** Settles once a turn can reach its agent's service (see waitForAgentNetwork). */
  networkReady?: Promise<void>;
};

const defaultWait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

function readOptions(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function postNotice(sessionId: string, notice: SessionRestartNotice, at: Date): void {
  try {
    sessionNoticesDb.add({ sessionId, kind: RESTART_NOTICE_KIND, detail: notice, createdAt: at });
  } catch (error) {
    console.error('[RunRecovery] Could not post the restart notice', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Why an interrupted run must not be resumed, or null when it may be. Checked
 * in order of what the user can act on: an agent that is off, their own
 * setting, then the crash-loop guard.
 */
function readSkipReason(row: InFlightRunRow, runtime: ProviderRuntimeGateway, bootTime: Date): InterruptedRunSkipReason | null {
  try {
    assertEnabledProvider(row.provider);
  } catch {
    return 'unavailable';
  }
  if (!runtime.hasRuntime(row.provider)) {
    return 'unavailable';
  }
  if (!isInterruptedSessionResumeEnabled(row.user_id)) {
    return 'disabled';
  }
  const lastResumedAt = row.last_resumed_at ? Date.parse(row.last_resumed_at) : Number.NaN;
  if (Number.isFinite(lastResumedAt) && bootTime.getTime() - lastResumedAt < CRASH_LOOP_WINDOW_MS) {
    return 'crash_loop';
  }
  return null;
}

/** Leaves a session stopped: tells it why, and lets go of its row (only while it is still this run's). */
function leaveStopped(row: InFlightRunRow, reason: InterruptedRunSkipReason, at: Date): InterruptedRunOutcome {
  const notice: SessionRestartNotice = { outcome: 'not_resumed', reason };
  postNotice(row.session_id, notice, at);
  inFlightRunsDb.deleteRun(row.session_id, row.run_id);
  return { sessionId: row.session_id, provider: row.provider, userId: row.user_id, notice };
}

/**
 * Starts the session's resume turn, server-side and with no browser attached,
 * the way a scheduled message is sent: same provider, project, model,
 * permission mode, effort and tool rules as the interrupted turn.
 *
 * The turn itself is not waited for; it can run for hours. runDetachedChatTurn
 * reserves the session's run before its first await, so whether it started is
 * known as soon as the call returns.
 */
async function resumeInterruptedRun(
  row: InFlightRunRow,
  runtime: ProviderRuntimeGateway,
  now: () => Date,
): Promise<InterruptedRunOutcome> {
  const sessionId = row.session_id;

  // Something started the session again since boot (the user, a queued or
  // scheduled message): it is no longer interrupted.
  const current = inFlightRunsDb.get(sessionId);
  if (chatRunRegistry.isProcessing(sessionId) || !current || current.run_id !== row.run_id) {
    const notice: SessionRestartNotice = { outcome: 'not_resumed', reason: 'continued' };
    postNotice(sessionId, notice, now());
    return { sessionId, provider: row.provider, userId: row.user_id, notice };
  }

  const resumedAt = now();
  // Before the turn starts: its own row inherits the guard (see recordStart).
  inFlightRunsDb.markResumed(sessionId, resumedAt);

  const runIdBefore = chatRunRegistry.getRun(sessionId)?.runId;
  const turn = runDetachedChatTurn(
    {
      sessionId,
      userId: row.user_id,
      content: RESUME_PROMPT,
      options: readOptions(row.options),
    },
    { runtime },
  );
  const run = chatRunRegistry.getRun(sessionId);
  const started = Boolean(run && run.runId !== runIdBefore && run.status === 'running');

  if (started) {
    // Dated when the resume began, so it sits just above the resume turn.
    const notice: SessionRestartNotice = { outcome: 'resumed' };
    postNotice(sessionId, notice, resumedAt);
    void turn.then((result) => {
      if (result.error) {
        console.warn(`[RunRecovery] The resumed turn of session ${sessionId} ended with an error: ${result.error}`);
      }
    }, (error: unknown) => {
      console.error(`[RunRecovery] The resumed turn of session ${sessionId} failed:`, error);
    });
    return { sessionId, provider: row.provider, userId: row.user_id, notice };
  }

  // Not started: the call has already settled with the reason.
  let reason: InterruptedRunSkipReason = 'failed';
  try {
    const result = await turn;
    console.warn(`[RunRecovery] Could not resume session ${sessionId}: ${result.error ?? 'unknown reason'}`);
    if (result.error === 'A run was already in progress for this session.') {
      reason = 'continued';
    }
  } catch (error) {
    console.error(`[RunRecovery] Could not resume session ${sessionId}:`, error);
  }
  return leaveStopped(row, reason, resumedAt);
}

/**
 * Sends each user one notification naming what the restart did to their
 * sessions. It goes out as soon as recovery is done, often seconds after boot
 * and before desktop apps have reconnected; the desktop channel keeps it for
 * the apps that register shortly after (see notifyServerRestarted), so it is
 * not delayed for them.
 */
function notifyUsers(outcomes: InterruptedRunOutcome[]): void {
  const byUser = new Map<number, InterruptedRunOutcome[]>();
  for (const outcome of outcomes) {
    // A run with no signed-in user has nobody to tell.
    if (outcome.userId === null) {
      continue;
    }
    byUser.set(outcome.userId, [...(byUser.get(outcome.userId) ?? []), outcome]);
  }

  for (const [userId, userOutcomes] of byUser) {
    try {
      notifyServerRestarted({
        userId,
        resumedCount: userOutcomes.filter((outcome) => outcome.notice.outcome === 'resumed').length,
        notResumed: userOutcomes.flatMap((outcome) => (outcome.notice.outcome === 'not_resumed'
          ? [{
            sessionId: outcome.sessionId,
            sessionName: sessionsDb.getSessionName(outcome.sessionId, outcome.provider),
            reason: outcome.notice.reason,
          }]
          : [])),
      });
    } catch (error) {
      console.error('[RunRecovery] Could not send the restart notification', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Reads the runs the previous server process left in flight: every row still
 * in the table at boot is a run a restart (or crash) cut off. Used by the
 * server composition root right after the database is ready and before
 * anything can start a turn, since a new turn of the same session replaces
 * its row.
 */
export function collectInterruptedRuns(): InFlightRunRow[] {
  return inFlightRunsDb.listAll();
}

/**
 * Deals with every run the restart interrupted, oldest first: posts a notice
 * into each session saying CloudCLI restarted while it was working, starts a
 * resume turn where the user's "Resume interrupted sessions after a restart"
 * allows it, and finally sends each user one notification.
 *
 * First, the agent processes the previous server left running for these
 * sessions are stopped (see stopLeftoverSessionProcesses): when only the
 * server died, they are still working, and a resume would put a second agent
 * on the same conversation.
 *
 * Sessions that are not resumed — the setting is off, their agent is not
 * available, or they were resumed less than CRASH_LOOP_WINDOW_MS before this
 * restart — get their notice at once and lose their row. Resumes go one at a
 * time, `staggerMs` apart, once `networkReady` settles, and stop if the server
 * starts shutting down (the rest keep their rows for the next boot).
 *
 * Used by the server composition root once the server is listening.
 */
export async function recoverInterruptedRuns(
  interruptedRuns: InFlightRunRow[],
  {
    runtime,
    staggerMs = RESUME_STAGGER_MS,
    wait = defaultWait,
    now = () => new Date(),
    stopLeftovers = stopLeftoverSessionProcesses,
    networkReady,
  }: RecoveryOptions,
): Promise<InterruptedRunOutcome[]> {
  if (interruptedRuns.length === 0) {
    return [];
  }

  try {
    await stopLeftovers(interruptedRuns.map((row) => row.session_id));
  } catch (error) {
    // Recovery goes on: the notices and resumes matter more than the cleanup.
    console.error('[RunRecovery] Could not stop the processes left by the previous server:', error);
  }

  const bootTime = now();
  const outcomes: InterruptedRunOutcome[] = [];
  const toResume: InFlightRunRow[] = [];
  for (const row of interruptedRuns) {
    if (!sessionsDb.getSessionById(row.session_id)) {
      // Deleted while the server was down; nothing to tell or resume.
      inFlightRunsDb.deleteRun(row.session_id, row.run_id);
      continue;
    }
    const reason = readSkipReason(row, runtime, bootTime);
    if (reason) {
      outcomes.push(leaveStopped(row, reason, bootTime));
    } else {
      toResume.push(row);
    }
  }

  for (const row of toResume) {
    sessionsAwaitingResume.add(row.session_id);
  }
  try {
    // With nothing to resume too: the notification below needs it as well.
    await networkReady;
    for (const [index, row] of toResume.entries()) {
      if (index > 0) {
        await wait(staggerMs);
      }
      if (isServerShuttingDown()) {
        return outcomes;
      }
      try {
        outcomes.push(await resumeInterruptedRun(row, runtime, now));
      } catch (error) {
        console.error(`[RunRecovery] Resuming session ${row.session_id} failed:`, error);
        outcomes.push(leaveStopped(row, 'failed', now()));
      } finally {
        sessionsAwaitingResume.delete(row.session_id);
      }
    }
  } finally {
    for (const row of toResume) {
      sessionsAwaitingResume.delete(row.session_id);
    }
  }

  const resumed = outcomes.filter((outcome) => outcome.notice.outcome === 'resumed').length;
  console.log(`[RunRecovery] CloudCLI restarted while ${outcomes.length} session(s) were working; resumed ${resumed}.`);
  notifyUsers(outcomes);
  return outcomes;
}
