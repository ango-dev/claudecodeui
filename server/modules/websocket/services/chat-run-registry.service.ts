import { randomUUID } from 'node:crypto';

import { sessionsDb } from '@/modules/database/index.js';
import { ChatSessionWriter } from '@/modules/websocket/services/chat-session-writer.service.js';
import { broadcastSessionUpserted } from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import { WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import type {
  ChatRunReplySnapshot,
  LLMProvider,
  NormalizedMessage,
  RealtimeClientConnection,
} from '@/shared/types.js';

type ChatRunStatus = 'running' | 'completed';

/**
 * One live (or recently finished) provider run for a single app session.
 *
 * State notes — why each mutable field is essential:
 * - `providerSessionId`: the provider-native id captured mid-run. The abort
 *   handler needs it to address the provider runtime, and the DB mapping is
 *   written from it so history/resume work after the run.
 * - `status`: drives `chat_subscribed.isProcessing`, prevents double sends
 *   into the same session, and guards the synthetic-complete fallback in the
 *   chat handler (only emitted when a runtime died without completing).
 * - `lastSeq` / `events`: the per-run event log. Every live event gets a
 *   monotonically increasing `seq` and is buffered so a reconnecting client
 *   can replay exactly the events it missed via `chat.subscribe`. The `seq`
 *   carries on from the session's previous run (see `startRun`) and a tool
 *   row re-sent while it runs is buffered once (see `bufferForReplay`).
 */
type ChatRun = {
  /**
   * Stable id of this one run, stamped on its terminal `complete` so a client
   * can recognise a `complete` it has already acted on (and ding once per
   * finished turn, however many times the frame reaches it).
   */
  runId: string;
  appSessionId: string;
  provider: LLMProvider;
  providerSessionId: string | null;
  /**
   * Set when this run replaces the session's provider session instead of
   * continuing it (an edit of the very first prompt). The row moves only once
   * the new session announces itself, so a run that dies first leaves the
   * conversation where it was.
   */
  replacesProviderSession: boolean;
  status: ChatRunStatus;
  lastSeq: number;
  events: NormalizedMessage[];
  writer: ChatSessionWriter;
  startedAt: number;
  completedAt: number | null;
  /** What the run last said, for notification previews; see `trackRunReply`. */
  reply: RunReplyState;
};

/**
 * The run's last words as its frames showed them: kept so a notification
 * channel can preview a finished run's reply (see `getRunReply`).
 * - `openStream`: text of the deltas of the stream still open; folded into
 *   `finalReply` when the stream ends (or something that ends it arrives).
 * - `finalReply` / `finalReplyAfterComplete` / `lastError`: as
 *   `ChatRunReplySnapshot` describes them.
 */
type RunReplyState = {
  openStream: string;
  finalReply: string | null;
  finalReplyAfterComplete: boolean;
  lastError: string | null;
};

/**
 * A reply longer than twice this keeps its first and last this-many
 * characters around an elision: a preview reads the reply's opening or its
 * closing paragraph, never its middle, and memory stays bounded however long
 * a reply (or its stream) runs.
 */
const MAX_TRACKED_REPLY_PART = 4000;
const TRACKED_REPLY_ELISION = '\n\n…\n\n';

function appendBoundedReply(current: string, addition: string): string {
  const joined = current + addition;
  if (joined.length <= MAX_TRACKED_REPLY_PART * 2 + TRACKED_REPLY_ELISION.length) {
    return joined;
  }
  // Once elided, the head is already the first part and stays put; the tail
  // rolls forward with the new text.
  return joined.slice(0, MAX_TRACKED_REPLY_PART) + TRACKED_REPLY_ELISION + joined.slice(-MAX_TRACKED_REPLY_PART);
}

function setFinalReply(run: ChatRun, text: string): void {
  if (!text.trim()) {
    return;
  }
  run.reply.finalReply = appendBoundedReply('', text);
  run.reply.finalReplyAfterComplete = run.status === 'completed';
}

function closeOpenReplyStream(run: ChatRun): void {
  const streamed = run.reply.openStream;
  run.reply.openStream = '';
  setFinalReply(run, streamed);
}

/**
 * Follows one outbound frame for the run's last reply and error. Called
 * before the frame is sequenced, so text arriving with or after the terminal
 * `complete` is known for background work's.
 *
 * Every provider ends an assistant message one of three ways, and each is
 * covered: a whole `text` row (Claude, Codex, OpenCode, Cursor); deltas then
 * the same text as a row flagged `streamed` (Claude and Codex streaming); or
 * deltas closed by `stream_end` with no row at all (Antigravity, Cursor).
 * Subagent traffic (`parentToolUseId`), compaction rows, thinking and tool
 * frames are never a reply; a tool call or a thought does close a stream left
 * open, so text before it is not run into text after it.
 */
function trackRunReply(run: ChatRun, message: NormalizedMessage): void {
  if ((message as NormalizedMessage & { parentToolUseId?: unknown }).parentToolUseId) {
    return;
  }
  switch (message.kind) {
    case 'stream_delta':
      if (typeof message.content === 'string' && message.content) {
        run.reply.openStream = appendBoundedReply(run.reply.openStream, message.content);
      }
      return;
    case 'text':
      if (message.role !== 'assistant' || message.compact || message.isCompactSummary) {
        return;
      }
      // A streamed reply's final row carries the whole text the deltas sent.
      run.reply.openStream = '';
      setFinalReply(run, typeof message.content === 'string' ? message.content : '');
      return;
    case 'error':
      closeOpenReplyStream(run);
      if (typeof message.content === 'string' && message.content.trim()) {
        run.reply.lastError = message.content.slice(0, MAX_TRACKED_REPLY_PART);
      }
      return;
    case 'stream_end':
    case 'tool_use':
    case 'thinking':
    case 'complete':
      closeOpenReplyStream(run);
      return;
    default:
      return;
  }
}

/**
 * How long a completed run stays available for replay. Covers the window
 * between a run finishing and the client refreshing history over REST (for
 * example when the browser tab was asleep while the run completed).
 */
const COMPLETED_RUN_RETENTION_MS = 5 * 60 * 1000;

/**
 * Upper bound on buffered events per run so a very long tool-heavy run cannot
 * grow memory unbounded. When exceeded, the oldest events are dropped —
 * a reconnecting client whose `lastSeq` predates the buffer falls back to a
 * REST history refresh, which is always the authoritative source.
 */
const MAX_BUFFERED_EVENTS_PER_RUN = 5000;

/**
 * Active and recently-completed runs keyed by app session id.
 *
 * This map is the single in-memory source of truth for "is something running
 * for this session" — the chat websocket handler, abort path, and subscribe
 * path all consult it instead of asking each provider runtime individually.
 */
const runs = new Map<string, ChatRun>();

/**
 * The last `seq` of each session whose run has been evicted, so the session's
 * next run carries on from it (see `startRun`). Bounded: a session forgotten
 * here starts again from 1, which `replayEvents` still copes with.
 */
const lastSeqOfEvictedRuns = new Map<string, number>();
const MAX_REMEMBERED_EVICTED_SEQS = 5000;

function rememberEvictedRunSeq(run: ChatRun): void {
  lastSeqOfEvictedRuns.delete(run.appSessionId);
  lastSeqOfEvictedRuns.set(run.appSessionId, run.lastSeq);
  while (lastSeqOfEvictedRuns.size > MAX_REMEMBERED_EVICTED_SEQS) {
    const oldest = lastSeqOfEvictedRuns.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    lastSeqOfEvictedRuns.delete(oldest);
  }
}

/**
 * Answers whether a completed run must stay registered a while longer. Set by
 * the composition root to the provider runtimes' background-work check: a
 * session whose turn ended but whose agents, workflows or commands are still
 * running keeps sending live events through this run's writer, and a tab that
 * subscribes meanwhile needs the run to attach to.
 */
let retainCompletedRun: (appSessionId: string) => boolean = () => false;

/**
 * Which sessions each chat socket is looking at, as its latest
 * `chat.subscribe` named them, and the same relation keyed the other way.
 *
 * A socket used to join a run's audience only by sending `chat.send` or by
 * subscribing while the run was already going. A run the server starts on
 * its own — a queued message going once the previous turn ends, a scheduled
 * message coming due — or one another tab starts begins after the page
 * subscribed, so the page that has the session open saw nothing of it until
 * a reload. `startRun` reads this to put every current viewer in the new
 * run's audience.
 *
 * Only the latest frame counts: switching sessions replaces the set, so a
 * socket is never added to a run of a session it has navigated away from.
 * Entries go when the socket closes (`forgetConnection`).
 */
const viewedSessionsByConnection = new Map<RealtimeClientConnection, Set<string>>();
const viewersBySession = new Map<string, Set<RealtimeClientConnection>>();

/**
 * What each chat socket last said about its page (`chat.presence`): whether
 * the page is visible and whether it has focus, and when it was last in front
 * of the user. Read only when a run completes, to pick the one socket of the
 * run's audience whose page plays the completion sound — a session open in two
 * tabs, or on a laptop and a phone, used to ding once per page.
 */
type ConnectionPresence = {
  visible: boolean;
  focused: boolean;
  /** When the page was last visible: now while it is, or the moment it was hidden. */
  lastActiveAt: number;
};

const presenceByConnection = new Map<RealtimeClientConnection, ConnectionPresence>();

/**
 * Picks the socket whose page plays the completion sound for a finished run,
 * from the open sockets the `complete` is about to reach. In order of
 * preference: a focused page, a visible one, the page the user looked at most
 * recently, the socket that sent the turn, then the first watcher. A page that
 * never reported its presence ranks below every page that did.
 */
function pickCompletionSoundConnection(
  audience: RealtimeClientConnection[],
  sender: RealtimeClientConnection | null,
): RealtimeClientConnection | null {
  let chosen: RealtimeClientConnection | null = null;
  let chosenRank: [number, number, number] = [-1, -1, -1];
  for (const connection of audience) {
    const presence = presenceByConnection.get(connection);
    const rank: [number, number, number] = [
      presence?.focused ? 2 : presence?.visible ? 1 : 0,
      presence?.lastActiveAt ?? 0,
      connection === sender ? 1 : 0,
    ];
    // Compared field by field; strictly greater, so equal ranks keep the
    // earlier watcher.
    const differingField = rank.findIndex((value, index) => value !== chosenRank[index]);
    if (differingField !== -1 && rank[differingField] > chosenRank[differingField]) {
      chosen = connection;
      chosenRank = rank;
    }
  }
  return chosen;
}

function removeViewer(connection: RealtimeClientConnection): void {
  const viewed = viewedSessionsByConnection.get(connection);
  if (!viewed) {
    return;
  }
  for (const sessionId of viewed) {
    const viewers = viewersBySession.get(sessionId);
    viewers?.delete(connection);
    if (viewers && viewers.size === 0) {
      viewersBySession.delete(sessionId);
    }
  }
  viewedSessionsByConnection.delete(connection);
}

/**
 * Schedules one run's eviction. The timer is bound to the run it was armed
 * for: a later run can take the session's slot while this one's retention —
 * re-armed for as long as the guard holds — is still pending, and firing on
 * the slot alone would evict that newer run early.
 */
function evictRunLater(run: ChatRun): void {
  const timer = setTimeout(() => {
    if (runs.get(run.appSessionId) !== run || run.status !== 'completed') {
      return;
    }
    if (retainCompletedRun(run.appSessionId)) {
      evictRunLater(run);
      return;
    }
    runs.delete(run.appSessionId);
    rememberEvictedRunSeq(run);
  }, COMPLETED_RUN_RETENTION_MS);

  // Never keep the process alive just to evict a buffered run.
  timer.unref?.();
}

/**
 * Decorates one outbound live event for a run and records it in the event log.
 *
 * Responsibilities:
 * 1. Remap `sessionId` (and `actualSessionId` on `complete`) to the stable
 *    app session id — provider-native ids never leave the backend.
 * 2. Assign the next `seq` so clients can detect/replay gaps.
 * 3. Buffer the event for `chat.subscribe` replay.
 * 4. Flip the run to `completed` when the terminal `complete` event passes by.
 */
function decorateAndRecordEvent(run: ChatRun, message: NormalizedMessage): NormalizedMessage | null {
  // Exactly-one-complete contract: when a run is aborted the chat handler
  // emits the terminal `complete` immediately, but the killed runtime may
  // still emit its own `complete` from its exit handler moments later.
  // Whichever arrives first wins; the duplicate is dropped here.
  if (message.kind === 'complete' && run.status === 'completed') {
    return null;
  }

  trackRunReply(run, message);
  run.lastSeq += 1;

  const outbound: NormalizedMessage = {
    ...message,
    sessionId: run.appSessionId,
    seq: run.lastSeq,
  };

  if (message.kind === 'complete') {
    // The provider may report its own id here; the frontend only ever knows
    // the app id, so the "actual" id is by definition the app id as well.
    outbound.actualSessionId = run.appSessionId;
    outbound.runId = run.runId;
    run.status = 'completed';
    run.completedAt = Date.now();
    evictRunLater(run);
    notifyRunSettled(run);
  }

  bufferForReplay(run, outbound);
  if (run.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
    run.events.splice(0, run.events.length - MAX_BUFFERED_EVENTS_PER_RUN);
  }

  return outbound;
}

/**
 * Adds one sequenced event to the run's replay buffer, leaving out what a
 * later copy of the same row makes redundant.
 *
 * A runtime that streams a running tool's output (Codex, every 250 ms) sends
 * the whole row again each time: its `tool_use`, still in progress, and a
 * `tool_result` holding the output so far. Buffering every copy filled the
 * buffer with near-identical frames and could push the start of a long run
 * out of it. A client keeps only the latest result per row anyway, so:
 * - a `tool_result` replaces the buffered result with the same id and tool;
 * - an in-progress `tool_use` identical to one already buffered is not
 *   buffered again (the row's first copy keeps its place, and its finished
 *   copy is buffered as usual).
 * Every copy still goes out live with its own `seq`; a client that missed
 * some catches up from the copies that remain.
 *
 * Text a runtime streams and then sends whole (Claude, Codex: the row flagged
 * `streamed`) is redundant in the same way, and at some 25 frames a second it
 * is what would fill the buffer: when the whole row arrives, the deltas of its
 * stream are dropped from the buffer. A client that replays from before them
 * gets the row, which is all it draws in the end.
 */
function bufferForReplay(run: ChatRun, event: NormalizedMessage): void {
  if (event.kind === 'tool_result' && event.id && event.toolId) {
    const superseded = run.events.findIndex((buffered) => (
      buffered.kind === 'tool_result' && buffered.id === event.id && buffered.toolId === event.toolId
    ));
    if (superseded !== -1) {
      run.events.splice(superseded, 1);
    }
  } else if (event.kind === 'tool_use' && event.status === 'in_progress' && event.id) {
    const toolInput = JSON.stringify(event.toolInput ?? null);
    const alreadyBuffered = run.events.some((buffered) => (
      buffered.kind === 'tool_use'
      && buffered.status === 'in_progress'
      && buffered.id === event.id
      && buffered.toolName === event.toolName
      && JSON.stringify(buffered.toolInput ?? null) === toolInput
    ));
    if (alreadyBuffered) {
      return;
    }
  } else if (event.streamed === true) {
    // The stream this row completes: the deltas since the last stream ended.
    let streamStart = run.events.length;
    while (streamStart > 0 && run.events[streamStart - 1].kind !== 'stream_end') {
      streamStart -= 1;
    }
    const kept = run.events.slice(streamStart).filter((buffered) => buffered.kind !== 'stream_delta');
    run.events.splice(streamStart, run.events.length - streamStart, ...kept);
  }
  run.events.push(event);
}

/** Listeners told each time a run ends; see `onRunSettled`. */
const settledListeners = new Set<(appSessionId: string, runId: string) => void>();

/**
 * Calls `listener` with the app session id and the run's `runId` each time a
 * run reaches its terminal `complete` and the session stops processing.
 *
 * Consumed by the scheduled-messages dispatcher: it sends a session's queued
 * turn as soon as the run it waited on ends instead of on the next poll, and
 * it tells a scheduled send's own turn ending from the end of the run that
 * send interrupted (hence the `runId`: that run's `complete` goes out just
 * before the send's run takes the session's slot).
 *
 * For a Claude turn that leaves background work running, the run ends at the
 * turn's `result` while the CLI process is held open; the runtime decides the
 * hold in the same synchronous step that sent the `complete`, so a listener
 * already sees it.
 *
 * Listeners run on a microtask, after the event that ended the run has been
 * handled, so a throwing listener cannot break it. One unsubscribed meanwhile
 * is not called. Returns the unsubscribe function.
 */
export function onRunSettled(listener: (appSessionId: string, runId: string) => void): () => void {
  settledListeners.add(listener);
  return () => {
    settledListeners.delete(listener);
  };
}

function notifyRunSettled(run: ChatRun): void {
  const { appSessionId, runId } = run;
  for (const listener of settledListeners) {
    queueMicrotask(() => {
      // Unsubscribed between the settle and this microtask: stay quiet.
      if (!settledListeners.has(listener)) {
        return;
      }
      try {
        listener(appSessionId, runId);
      } catch (error: unknown) {
        console.error('[ChatRunRegistry] Run-settled listener failed', {
          appSessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
}

/**
 * Records the provider-native session id for a run and persists the
 * app-id-to-provider-id mapping so history fetches and future resumes can
 * address the provider transcript.
 *
 * Called from the gateway writer when the runtime either calls
 * `setSessionId(...)` or emits its `session_created` event — whichever
 * happens first wins; later calls with the same id are no-ops.
 */
function recordProviderSessionId(run: ChatRun, providerSessionId: string): void {
  if (!providerSessionId || run.providerSessionId === providerSessionId) {
    return;
  }

  run.providerSessionId = providerSessionId;

  try {
    if (run.replacesProviderSession) {
      sessionsDb.replaceProviderSession(run.appSessionId, providerSessionId);
    } else {
      sessionsDb.assignProviderSessionId(run.appSessionId, providerSessionId);
    }
    void broadcastSessionUpserted(run.appSessionId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ChatRunRegistry] Failed to broadcast canonical session mapping', {
        appSessionId: run.appSessionId,
        providerSessionId,
        error: message,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[ChatRunRegistry] Failed to persist provider session id mapping', {
      appSessionId: run.appSessionId,
      providerSessionId,
      error: message,
    });
  }
}

/**
 * Registry of live provider runs keyed by the stable app session id.
 *
 * The registry is what makes the websocket protocol provider-independent:
 * every run gets a `ChatSessionWriter` that remaps provider-native session
 * ids to the app id, assigns `seq` numbers, and buffers events for replay —
 * regardless of which provider runtime produced them.
 */
export const chatRunRegistry = {
  /** Installs the check that keeps a completed run registered while its session still has background work. */
  setRetentionGuard(guard: (appSessionId: string) => boolean): void {
    retainCompletedRun = guard;
  },

  /**
   * Starts tracking a run and returns it, or `null` when a run is already in
   * progress for the session (callers must reject the duplicate send).
   */
  startRun(input: {
    appSessionId: string;
    provider: LLMProvider;
    providerSessionId: string | null;
    /**
     * The socket that asked for this run, or `null` for one the server starts
     * itself — a scheduled or queued message. Either way every socket that
     * has the session open is added as well. The writer's event buffer
     * records everything, so a client that subscribes later replays the run
     * from its start.
     */
    connection: RealtimeClientConnection | null;
    userId: string | number | null;
  }): ChatRun | null {
    const existing = runs.get(input.appSessionId);
    if (existing && existing.status === 'running') {
      return null;
    }

    // `seq` carries on from the session's previous run instead of starting
    // again at 1. A client keeps the highest `seq` it has seen per session,
    // across runs, and sends it as `lastSeq` on `chat.subscribe`; a run
    // numbered from 1 again replayed nothing (or only its tail) to a client
    // whose number came from a longer earlier run.
    const previousSeq = existing?.lastSeq ?? lastSeqOfEvictedRuns.get(input.appSessionId) ?? 0;

    const run: ChatRun = {
      runId: randomUUID(),
      appSessionId: input.appSessionId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      replacesProviderSession: false,
      status: 'running',
      lastSeq: previousSeq,
      events: [],
      writer: null as unknown as ChatSessionWriter,
      startedAt: Date.now(),
      completedAt: null,
      reply: { openStream: '', finalReply: null, finalReplyAfterComplete: false, lastError: null },
    };

    run.writer = new ChatSessionWriter({
      connection: input.connection,
      userId: input.userId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      onProviderSessionId: (providerSessionId) => {
        recordProviderSessionId(run, providerSessionId);
      },
      decorateOutboundEvent: (message) => decorateAndRecordEvent(run, message),
      chooseCompletionSoundConnection: (audience) => pickCompletionSoundConnection(audience, input.connection),
    });

    // Everyone who has the session open watches the run from its first event,
    // whoever started it. The writer's audience is a set, so the socket that
    // sent the turn (usually a viewer too) is not added twice.
    for (const viewer of viewersBySession.get(input.appSessionId) ?? []) {
      if (viewer.readyState === WS_OPEN_STATE) {
        run.writer.updateWebSocket(viewer);
      }
    }

    runs.set(input.appSessionId, run);
    return run;
  },

  /**
   * Records the sessions a socket is now looking at, replacing whatever it
   * named before. Called for every `chat.subscribe` frame, so the next run of
   * any of these sessions reaches the socket however it is started (see
   * `viewersBySession`). It does not attach the socket to a run already going;
   * `attachConnection` does that.
   */
  setViewedSessions(connection: RealtimeClientConnection, sessionIds: Iterable<string>): void {
    removeViewer(connection);
    const viewed = new Set(sessionIds);
    if (viewed.size === 0) {
      return;
    }
    viewedSessionsByConnection.set(connection, viewed);
    for (const sessionId of viewed) {
      let viewers = viewersBySession.get(sessionId);
      if (!viewers) {
        viewers = new Set();
        viewersBySession.set(sessionId, viewers);
      }
      viewers.add(connection);
    }
  },

  /**
   * Records whether a socket's page is visible and focused, as its latest
   * `chat.presence` frame said. The page in front of the user is the one that
   * plays a finished run's completion sound (see `pickCompletionSoundConnection`).
   */
  setConnectionPresence(connection: RealtimeClientConnection, presence: { visible: boolean; focused: boolean }): void {
    const previous = presenceByConnection.get(connection);
    const wasInFront = Boolean(previous?.visible || previous?.focused);
    const isInFront = presence.visible || presence.focused;
    presenceByConnection.set(connection, {
      visible: presence.visible,
      focused: presence.focused,
      // A page going to the background was in front until now; one already in
      // the background keeps the moment it left.
      lastActiveAt: isInFront || wasInFront ? Date.now() : previous?.lastActiveAt ?? 0,
    });
  },

  /**
   * Forgets a socket that has closed, so no later run adds it. Runs it is
   * already watching drop it themselves the next time they find it closed.
   */
  forgetConnection(connection: RealtimeClientConnection): void {
    removeViewer(connection);
    presenceByConnection.delete(connection);
  },

  getRun(appSessionId: string): ChatRun | undefined {
    return runs.get(appSessionId);
  },

  /**
   * What the session's current (or just-finished) run last said: its last
   * assistant reply and last error, as the chat showed them, or `null` when
   * no run is registered. A stream still open is read as if it had ended.
   * Used by the server composition root to let notification channels preview
   * a finished run's reply; the text goes with the run when it is evicted.
   */
  getRunReply(appSessionId: string): ChatRunReplySnapshot | null {
    const run = runs.get(appSessionId);
    if (!run) {
      return null;
    }
    const openStream = run.reply.openStream.trim() ? run.reply.openStream : null;
    return {
      finalReply: openStream ?? run.reply.finalReply,
      finalReplyAfterComplete: openStream ? run.status === 'completed' : run.reply.finalReplyAfterComplete,
      lastError: run.reply.lastError,
      running: run.status === 'running',
    };
  },

  isProcessing(appSessionId: string): boolean {
    return runs.get(appSessionId)?.status === 'running';
  },

  listRunningRuns(): Array<{
    sessionId: string;
    provider: LLMProvider;
    startedAt: number;
    lastSeq: number;
  }> {
    return Array.from(runs.values())
      .filter((run) => run.status === 'running')
      .map((run) => ({
        sessionId: run.appSessionId,
        provider: run.provider,
        startedAt: run.startedAt,
        lastSeq: run.lastSeq,
      }));
  },

  /**
   * Adds a websocket connection to a run's live audience.
   *
   * This is the generic replacement for the Claude-only writer reconnect:
   * after a page refresh the new socket subscribes and immediately starts
   * receiving the still-running stream, for every provider.
   *
   * Subscribing does not take the stream away from sockets that were already
   * watching — a session open in two places stays live in both, and the
   * refreshed tab's abandoned socket is dropped when the next event finds it
   * closed. Replay stays per-connection because each client sends its own
   * `lastSeq` with `chat.subscribe`.
   */
  attachConnection(appSessionId: string, connection: RealtimeClientConnection): boolean {
    const run = runs.get(appSessionId);
    if (!run) {
      return false;
    }

    run.writer.updateWebSocket(connection);
    return true;
  },

  /**
   * Returns buffered events with `seq` greater than `afterSeq` for replay.
   *
   * An `afterSeq` beyond the run's last `seq` was never issued for this
   * session by this server — it comes from before a restart, or from a run
   * whose number was forgotten — so the client has seen none of this run and
   * gets all of it.
   *
   * An empty array with `run.lastSeq > afterSeq` not covered by the buffer
   * means the buffer was truncated; the client should refresh over REST.
   */
  replayEvents(appSessionId: string, afterSeq: number): NormalizedMessage[] {
    const run = runs.get(appSessionId);
    if (!run) {
      return [];
    }

    const replayFrom = afterSeq > run.lastSeq ? 0 : afterSeq;
    return run.events.filter((event) => typeof event.seq === 'number' && event.seq > replayFrom);
  },

  /**
   * Emits a synthetic terminal `complete` if (and only if) the run is still
   * marked running. Used when a provider runtime throws or resolves without
   * having produced its own terminal event, and by the abort path.
   */
  completeRun(appSessionId: string, opts: { exitCode: number; aborted?: boolean; keepsBackgroundWork?: boolean }): void {
    const run = runs.get(appSessionId);
    if (!run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Safety-net variant of `completeRun` scoped to one specific run: a no-op
   * unless `run` is still the session's current, running run. A runtime
   * promise can resolve after its own `complete` already streamed AND a new
   * run has replaced it in the registry (a queued message sends within
   * milliseconds of the previous turn ending) — the session-keyed
   * `completeRun` would terminate that newer run.
   */
  completeRunIfCurrent(run: ChatRun, opts: { exitCode: number; aborted?: boolean; keepsBackgroundWork?: boolean }): void {
    if (runs.get(run.appSessionId) !== run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Test-only escape hatch: clears every tracked run.
   */
  clearAll(): void {
    runs.clear();
    lastSeqOfEvictedRuns.clear();
    presenceByConnection.clear();
    viewedSessionsByConnection.clear();
    viewersBySession.clear();
  },
};
