import { inFlightRunsDb } from '@/modules/database/index.js';
import { chatRunRegistry, onChatTurnLifecycle } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { ChatTurnStartedEvent } from '@/shared/types.js';

/**
 * How long a settled run's row is kept before it is deleted.
 *
 * When the service manager stops CloudCLI it usually signals the agent
 * processes and the server together (systemd's default, the whole control
 * group). An agent can then die, and its run settle, a moment before the
 * server's own SIGTERM handler runs. Deleting the row at once would forget
 * exactly the run the restart cut off; waiting this long lets the shutdown
 * mark itself first, and an exit that follows within it leaves the row.
 */
const SETTLE_GRACE_MS = 2_000;

/** What the tracker asks of the provider runtimes. */
type TrackerRuntime = Pick<ProviderRuntimeGateway, 'hasBackgroundWork' | 'onBackgroundWorkEnded'>;

/**
 * Set once the server has started shutting down (see markServerShuttingDown).
 * From then on nothing is deleted: every run still in flight is one the
 * shutdown is cutting off, which the next boot must find.
 */
let shuttingDown = false;
/** Unsubscribes from the turn lifecycle and the end of held work; empty while tracking is off. */
let unsubscribes: Array<() => void> = [];
/** Deletions waiting out the settle grace; dropped when tracking closes. */
const pendingForgets = new Set<ReturnType<typeof setTimeout>>();

/** A composer option that names a selection (model, effort, permission mode), or null. */
function readOptionText(options: Record<string, unknown>, key: string): string | null {
  const value = options[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** The run's user as the database stores it: an integer id, or null when there is none. */
function readUserId(userId: ChatTurnStartedEvent['userId']): number | null {
  const numeric = typeof userId === 'string' && userId.trim() ? Number(userId) : userId;
  return typeof numeric === 'number' && Number.isInteger(numeric) ? numeric : null;
}

function recordTurnStarted(event: ChatTurnStartedEvent): void {
  if (shuttingDown) {
    return;
  }
  inFlightRunsDb.recordStart({
    sessionId: event.appSessionId,
    runId: event.runId,
    provider: event.provider,
    projectPath: event.projectPath,
    userId: readUserId(event.userId),
    model: readOptionText(event.options, 'model'),
    permissionMode: readOptionText(event.options, 'permissionMode'),
    effort: readOptionText(event.options, 'effort'),
    options: event.options,
    startedAt: new Date(event.startedAt),
  });
}

function forgetLater(forget: () => void, graceMs: number): void {
  if (graceMs <= 0) {
    forget();
    return;
  }
  const timer = setTimeout(() => {
    pendingForgets.delete(timer);
    forget();
  }, graceMs);
  // Never keep the process alive just to tidy a row.
  timer.unref?.();
  pendingForgets.add(timer);
}

/**
 * A turn's runtime promise settled: completed, failed or stopped by the user.
 * Its row goes, unless the server is shutting down, a newer turn of the
 * session has written the row since, or the session still has background
 * work held open (a Claude process kept past its turn for agents, workflows or
 * backgrounded commands, or a Codex app-server kept for the agents it
 * spawned): that work is in flight too, and its end is what forgets the row
 * (forgetEndedBackgroundWork).
 */
function forgetSettledTurn(runtime: TrackerRuntime, sessionId: string, runId: string): void {
  if (shuttingDown || runtime.hasBackgroundWork(sessionId)) {
    return;
  }
  inFlightRunsDb.deleteRun(sessionId, runId);
}

/**
 * A process held open for a session's background work ended. With no turn of
 * the session running and nothing else held for it, nothing of the session is
 * in flight any more, whichever run wrote its row.
 */
function forgetEndedBackgroundWork(runtime: TrackerRuntime, sessionId: string): void {
  if (shuttingDown || chatRunRegistry.isProcessing(sessionId) || runtime.hasBackgroundWork(sessionId)) {
    return;
  }
  inFlightRunsDb.deleteForSession(sessionId);
}

function logTrackingFailure(sessionId: string, error: unknown): void {
  console.error('[RunRecovery] Could not update the in-flight run record', {
    sessionId,
    error: error instanceof Error ? error.message : String(error),
  });
}

/** Stops tracking and forgets pending deletions; returned by initializeInFlightRunTracking. */
function closeInFlightRunTracking(): void {
  for (const unsubscribe of unsubscribes) {
    unsubscribe();
  }
  unsubscribes = [];
  for (const timer of pendingForgets) {
    clearTimeout(timer);
  }
  pendingForgets.clear();
  shuttingDown = false;
}

/**
 * Starts keeping a database row for every chat turn in flight: written as the
 * turn starts, deleted once it has settled and the session holds no
 * background work. Used by the server composition root at startup, after the
 * rows the previous process left have been read (collectInterruptedRuns), and
 * by the run-recovery and providers tests.
 *
 * Returns the function that stops tracking again (tests call it between
 * cases). `settleGraceMs` exists for tests, which pass 0 to see a deletion at
 * once.
 */
export function initializeInFlightRunTracking(
  runtime: TrackerRuntime,
  { settleGraceMs = SETTLE_GRACE_MS }: { settleGraceMs?: number } = {},
): () => void {
  if (unsubscribes.length > 0) {
    return closeInFlightRunTracking;
  }
  shuttingDown = false;

  unsubscribes.push(onChatTurnLifecycle({
    turnStarted: (event) => {
      try {
        recordTurnStarted(event);
      } catch (error) {
        logTrackingFailure(event.appSessionId, error);
      }
    },
    turnSettled: ({ appSessionId, runId }) => {
      forgetLater(() => {
        try {
          forgetSettledTurn(runtime, appSessionId, runId);
        } catch (error) {
          logTrackingFailure(appSessionId, error);
        }
      }, settleGraceMs);
    },
  }));
  unsubscribes.push(runtime.onBackgroundWorkEnded((sessionId) => {
    forgetLater(() => {
      try {
        forgetEndedBackgroundWork(runtime, sessionId);
      } catch (error) {
        logTrackingFailure(sessionId, error);
      }
    }, settleGraceMs);
  }));
  return closeInFlightRunTracking;
}

/**
 * Marks the server as shutting down, so nothing that ends from here on
 * deletes its in-flight row: the runs the shutdown cuts off (agents killed
 * with the service, runs ending as the process exits) are the ones the next
 * boot resumes. This is what keeps a shutdown apart from a user's stop, which
 * deletes the row as the run settles. Used by the server composition root as
 * the first step of its SIGTERM / SIGINT handler.
 */
export function markServerShuttingDown(): void {
  shuttingDown = true;
  for (const timer of pendingForgets) {
    clearTimeout(timer);
  }
  pendingForgets.clear();
}

/**
 * Whether the server has started shutting down. Used by the interrupted-run
 * recovery service, which stops starting resumes once it has: the sessions
 * not yet resumed keep their rows for the next boot.
 */
export function isServerShuttingDown(): boolean {
  return shuttingDown;
}
