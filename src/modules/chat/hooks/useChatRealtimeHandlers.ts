import { useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

import type { ServerEvent,MarkSessionIdle,MarkSessionProcessing,PendingPermissionRequest,ProjectSession,LLMProvider,NormalizedMessage,GetSessionActivity,MarkSessionBackground,SideQuestionEvent,SteerOutcome } from '@/shared/types';
import { showCompletionTitleIndicator } from '@/modules/chat/utils/pageTitleNotification';
import { playSessionNotification } from '@/shared/spokenSessionNames';
import { forgetSentQueuedMessages } from '@/shared/chatDrafts';
import { noteServerTime, serverNowIso } from '@/shared/serverClock';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { expectReplayedText, markLiveTextArrival } from '@/modules/chat/utils/liveTextArrivals';
import { collectRunningBackgroundTasks, listRunningBackgroundLaunches, readBackgroundTaskId, readBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';

const isActionablePermissionRequest = (request: { toolName?: unknown } | null | undefined): boolean => {
  return request?.toolName !== 'ExitPlanMode' && request?.toolName !== 'exit_plan_mode';
};

const hasActionablePermissionRequests = (requests: Array<{ toolName?: unknown }> | null | undefined): boolean => {
  return Array.isArray(requests) && requests.some((request) => isActionablePermissionRequest(request));
};

/** How many finished runs per session are remembered for `complete` dedupe; a page only ever re-sees recent ones. */
const HANDLED_RUNS_PER_SESSION = 20;

/** How often the streaming row of the open session is rewritten while text arrives. */
const STREAM_FLUSH_MS = 100;

/**
 * The same for a session that is not open. Nobody is looking at it, so this
 * only keeps its row close enough that opening the session mid-stream shows
 * most of the reply.
 */
const OFFSCREEN_STREAM_FLUSH_MS = 500;

/** Where a session's stream in progress came from, as its first delta said. */
type StreamOrigin = {
  /** The server's stamp on the first delta; the streaming row sorts by it. */
  startedAt: string | null;
  provider: LLMProvider;
};

/** What this page has seen of a session's current run, by `seq`. */
type RunSeqState = {
  /** The id of the turn prompt that opened the run, once it has been seen. */
  promptId: string | null;
  /** Every `seq` of the run this page has acted on; a replayed one is dropped. */
  seen: Set<number>;
};

/**
 * Whether a frame starts a row of the main thread that ends the message being
 * streamed before it. Most providers close a message themselves (`stream_end`,
 * or its final row flagged `streamed`); one that does not would grow every
 * reply of the turn into a single row.
 *
 * Only a new tool call or thought counts. Other rows can arrive in the middle
 * of a message that goes on: a running command reporting more output (a frame
 * for a row already drawn), a message the user steered in, a subagent's work,
 * which goes inside its card. Cutting the message there would leave its first
 * part behind as a row of its own when its whole final row arrives.
 */
const startsRowAfterStream = (msg: ServerEvent, drawnRows: NormalizedMessage[]): boolean => {
  if (msg.parentToolUseId) {
    return false;
  }
  return msg.kind === 'thinking'
    || (msg.kind === 'tool_use' && !drawnRows.some((row) => row.kind === 'tool_use' && row.toolId === msg.toolId));
};

type UseChatRealtimeHandlersArgs = {
  isActive: boolean;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  provider: LLMProvider;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  setTokenBudget: (budget: Record<string, unknown> | null) => void;
  pendingPermissionRequests: PendingPermissionRequest[];
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  /**
   * Pending flush timer per session id. Keyed by session because the row each
   * flush writes to is already per session: a single timer let a terminal
   * frame on one session cancel another session's pending flush.
   */
  streamTimersRef: MutableRefObject<Map<string, number>>;
  /**
   * Text streamed so far for the message each session is currently writing,
   * keyed by session id. An entry exists exactly while that session has a
   * stream open, whichever session is on screen: a single accumulator flushed
   * a background session's text into whichever session started the timer, and
   * one emptied on a session switch lost the start of the reply left behind.
   */
  accumulatedStreamsRef: MutableRefObject<Map<string, string>>;
  /**
   * Highest live `seq` observed per session in its current run (cleared when
   * the run ends or a new one opens). Essential for reconnect catch-up:
   * `chat.subscribe` sends this value as `lastSeq` so the server replays only
   * the events this client actually missed. Written here on every sequenced
   * frame; read wherever a `chat.subscribe` is sent (session open, reconnect).
   */
  lastSeqRef: MutableRefObject<Map<string, number>>;
  /** When each session's `chat.subscribe` was last sent; guards stale idle acks. */
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  onSessionProcessing?: MarkSessionProcessing;
  onSessionIdle?: MarkSessionIdle;
  /** Reports the tasks a session still runs once its turn ends, so it reads as background work rather than idle. */
  onSessionBackground?: MarkSessionBackground;
  getSessionActivity?: GetSessionActivity;
  onWebSocketReconnect?: () => void;
  requestLatestMessages: (sessionId: string, allowNetwork?: boolean) => Promise<void>;
  sessionStore: SessionStore;
  /**
   * Reports what became of a message sent into a running turn, so the
   * composer can settle its card: the server's acceptance or refusal, and —
   * for every live user message, steered or not — `delivered` with its id.
   */
  onSteerOutcome?: (sessionId: string, messageId: string, outcome: SteerOutcome) => void;
  /** Called when a run's `complete` arrives, so messages sent into it that the agent never read go out next. */
  onRunEndedWithSteers?: (sessionId: string) => void;
};

/* ------------------------------------------------------------------ */
/*  Hook                                                              */
/* ------------------------------------------------------------------ */

/**
 * Routes server events into the session store and processing-state map.
 *
 * This is intentionally a thin reducer over the unified `kind`-based
 * protocol: every frame is keyed by the stable app session id, so there is
 * no session-id handoff, no provider branching, and no navigation here.
 * Sidebar events (`session_upserted`, `loading_progress`) are handled by
 * `useProjectsState`, not in this hook.
 */
export function useChatRealtimeHandlers({
  isActive,
  subscribe,
  provider,
  selectedSession,
  currentSessionId,
  setTokenBudget,
  pendingPermissionRequests,
  setPendingPermissionRequests,
  streamTimersRef,
  accumulatedStreamsRef,
  lastSeqRef,
  statusCheckSentAtRef,
  onSessionProcessing,
  onSessionIdle,
  onSessionBackground,
  getSessionActivity,
  onWebSocketReconnect,
  requestLatestMessages,
  sessionStore,
  onSteerOutcome,
  onRunEndedWithSteers,
}: UseChatRealtimeHandlersArgs) {
  // Session switches can send `chat.subscribe` before this effect has a chance
  // to rebind the websocket listener. Read the visible session id from a ref
  // so a fast `chat_subscribed` ack is matched against the current view, not
  // the previous render's closed-over selection.
  const activeViewSessionIdRef = useRef<string | null>(selectedSession?.id || currentSessionId || null);
  activeViewSessionIdRef.current = selectedSession?.id || currentSessionId || null;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  // The runs (by the gateway's `runId`) whose `complete` this page has already
  // acted on, per session, oldest first. A run ends with exactly one
  // `complete`, but the same frame reaching the page again — a replay, a
  // second attach — must not mark the session idle twice or ding again.
  const handledRunIdsRef = useRef(new Map<string, string[]>());
  // Beside each open stream's text: when it began, by the server's clock, and
  // the provider writing it. The streaming row sorts by that stamp, so a
  // browser whose clock is off the server's cannot draw the reply in progress
  // above the prompt, or below the tool call that followed it.
  const streamOriginsRef = useRef(new Map<string, StreamOrigin>());
  // Per session, the `seq`s of its current run this page has seen. The server
  // may number each run from 1 again, so both the `lastSeq` a subscribe sends
  // and the replay dedupe below are kept per run, not per session.
  const runSeqStatesRef = useRef(new Map<string, RunSeqState>());

  // Keep the latest pending-permission snapshot available to the websocket
  // listener so back-to-back permission events can dedupe and re-arm the
  // notification sound before React finishes a rerender.
  const pendingPermissionRequestsRef = useRef(pendingPermissionRequests);

  useEffect(() => {
    pendingPermissionRequestsRef.current = pendingPermissionRequests;
  }, [pendingPermissionRequests]);

  useEffect(() => {
    // What a session that has finished responding is left with: the tasks it
    // launched that are still running, or nothing, which marks it idle. The
    // store's records are what the transcript's cards fold their live status
    // from, so this reads the same answer they draw.
    const reportRemainingBackgroundWork = (sid: string, opts?: { ifBackground?: boolean }) => {
      onSessionBackground?.(sid, collectRunningBackgroundTasks(normalizedToChatMessages(sessionStore.getMessages(sid))), opts);
    };

    // Writes a session's text so far into its one `__streaming_<sid>` row.
    const writeStreamedText = (sessionId: string) => {
      const text = accumulatedStreamsRef.current.get(sessionId);
      if (text) {
        const origin = streamOriginsRef.current.get(sessionId);
        sessionStore.updateStreaming(sessionId, text, origin?.provider ?? provider, origin?.startedAt ?? undefined);
      }
    };

    const forgetStream = (sessionId: string) => {
      clearTimeout(streamTimersRef.current.get(sessionId));
      streamTimersRef.current.delete(sessionId);
      accumulatedStreamsRef.current.delete(sessionId);
      streamOriginsRef.current.delete(sessionId);
    };

    // Ends a session's stream, whichever session is open: its whole text is
    // written as its streaming row and turned into a reply row, which the saved
    // copy then retires (see `findSavedCopyInTurn` in the store). The reply row
    // has an id of its own, so the next message's first delta starts a new row.
    const finishSessionStream = (sessionId: string) => {
      writeStreamedText(sessionId);
      forgetStream(sessionId);
      sessionStore.finalizeStreaming(sessionId);
    };

    // Ends a session's stream with the row the provider sent as its final
    // form: the streaming row becomes that row. False when no streaming row
    // was written yet (the stream was shorter than a flush), which leaves the
    // row to be appended like any other.
    const settleSessionStream = (sessionId: string, finalMessage: NormalizedMessage): boolean => {
      forgetStream(sessionId);
      return sessionStore.settleStreaming(sessionId, finalMessage);
    };

    const handleEvent = (msg: ServerEvent) => {
      if (!msg.kind) {
        return;
      }

      const activeViewSessionId = activeViewSessionIdRef.current;
      const sid = (typeof msg.sessionId === 'string' && msg.sessionId) || activeViewSessionId;
      // The notification sound may name only the event's own session: the
      // fallback to the viewed session above would name the wrong one.
      const soundSessionId = (typeof msg.sessionId === 'string' && msg.sessionId) || undefined;

      // Record replay progress for every sequenced live event — per run, as
      // the server may number each run from 1 again. A turn prompt this page
      // has not seen opens a new run: the `lastSeq` a subscribe sends starts
      // over from it (a `complete` resets it too, below). A `seq` already seen
      // in this run is a replay — a second subscribe, or a server replaying the
      // run from its start to a `lastSeq` it never issued — and is dropped
      // whole: stored again, a row would show twice and a delta repeat its text.
      if (sid && typeof msg.seq === 'number') {
        const opensNewRun = msg.kind === 'text'
          && msg.isTurnPrompt === true
          && typeof msg.id === 'string'
          && runSeqStatesRef.current.get(sid)?.promptId !== msg.id;
        if (opensNewRun) {
          runSeqStatesRef.current.set(sid, { promptId: msg.id as string, seen: new Set() });
          lastSeqRef.current.delete(sid);
        }
        let runSeqState = runSeqStatesRef.current.get(sid);
        if (!runSeqState) {
          runSeqState = { promptId: null, seen: new Set() };
          runSeqStatesRef.current.set(sid, runSeqState);
        }
        if (runSeqState.seen.has(msg.seq)) {
          return;
        }
        runSeqState.seen.add(msg.seq);
        const known = lastSeqRef.current.get(sid) ?? 0;
        if (msg.seq > known) {
          lastSeqRef.current.set(sid, msg.seq);
        }
      }

      switch (msg.kind) {
        case 'websocket_reconnected':
          onWebSocketReconnect?.();
          return;

        case 'history_truncated': {
          // An already-sent message was replaced. Every client watching this
          // session drops the superseded turns before the replacement streams
          // in, so a second tab does not end up showing the question twice.
          if (sid && typeof msg.anchorId === 'string') {
            sessionStore.truncateAt(sid, msg.anchorId);
          }
          return;
        }

        case 'chat_subscribed': {
          // The server stamps this ack as it sends it, which makes it the
          // measure of how far the browser's clock is from the server's.
          noteServerTime(msg.timestamp);

          // Ack for chat.subscribe: authoritative processing state plus any
          // pending tool-permission prompts for the run.
          if (!sid) return;

          if (msg.isProcessing) {
            onSessionProcessing?.(sid);
            // The run so far is replayed next; that is not text arriving now.
            expectReplayedText(sid);
          } else {
            // Idle ack: ignore it if a newer request started after the
            // subscribe was sent — the ack describes the older state.
            onSessionIdle?.(sid, {
              ifStartedBefore: statusCheckSentAtRef.current.get(sid),
            });
          }

          const isViewedSession = sid === activeViewSessionId;
          if (isViewedSession && Array.isArray(msg.pendingPermissions)) {
            const nextPendingPermissionRequests = msg.pendingPermissions as PendingPermissionRequest[];
            const hadActionablePermissionRequests = hasActionablePermissionRequests(pendingPermissionRequestsRef.current);
            const hasPendingActionablePermissionRequests = hasActionablePermissionRequests(nextPendingPermissionRequests);

            pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
            setPendingPermissionRequests(nextPendingPermissionRequests);

            if (hasPendingActionablePermissionRequests && !hadActionablePermissionRequests) {
              void playSessionNotification({ event: 'attention', sessionId: soundSessionId });
            }
          }
          return;
        }

        case 'chat_steer_accepted': {
          // Only the tab that sent the message gets this; it is not a
          // transcript row.
          if (sid && typeof msg.messageId === 'string') {
            onSteerOutcome?.(sid, msg.messageId, 'accepted');
          }
          return;
        }

        case 'chat_steer_canceled': {
          // The answer to this tab's request to take a message back.
          if (sid && typeof msg.messageId === 'string') {
            onSteerOutcome?.(sid, msg.messageId, msg.canceled === true ? 'canceled' : 'cancelRefused');
          }
          return;
        }

        case 'protocol_error': {
          // The background work ended, or a turn began, as its Stop arrived:
          // nothing is wrong, and the busy state is right as it is.
          if (msg.code === 'BACKGROUND_STOP_REFUSED') {
            return;
          }
          // A message sent into a turn that had already ended. The run is not
          // failing — it finished — so nothing is shown or idled here; the
          // composer sends the message as the next turn instead.
          if (sid && msg.code === 'STEER_UNAVAILABLE' && typeof msg.messageId === 'string') {
            onSteerOutcome?.(sid, msg.messageId, 'refused');
            return;
          }
          console.error('[Chat] Protocol error:', msg.code, msg.error);
          // The ✕ on a task whose end never reached this client (its process
          // went away, say): settle its card and chip instead of reporting a
          // failure the user can do nothing about.
          if (sid && msg.code === 'NO_SUCH_TASK' && typeof msg.taskId === 'string') {
            const rows = normalizedToChatMessages(sessionStore.getMessages(sid))
              .filter((message) => readBackgroundTaskId(message) === msg.taskId);
            // A resumed agent can name the task on more than one running row.
            const launches = listRunningBackgroundLaunches(rows);
            for (const launch of launches) {
              handleEvent({
                kind: 'task_status',
                event: 'updated',
                id: `task_gone_${launch.toolId}`,
                sessionId: sid,
                provider,
                timestamp: serverNowIso(),
                taskId: msg.taskId,
                toolUseId: launch.toolId,
                status: 'stopped',
              });
            }
            if (launches.length > 0) {
              return;
            }
            // Its end arrived before the refusal: the card has settled already.
            if (rows.some((message) => {
              const status = readBackgroundTaskStatus(message);
              return status !== undefined && status !== 'running';
            })) {
              return;
            }
          }
          if (sid) {
            // Surface the failure in the conversation and stop the spinner —
            // the run never started (or was rejected), so no `complete` follows.
            // A refused or failed stop request is not about the run, and
            // idling here would drop a response in flight on that session.
            if (msg.code !== 'NO_SUCH_TASK' && msg.code !== 'TASK_ID_REQUIRED' && msg.code !== 'TASK_STOP_FAILED') {
              onSessionIdle?.(sid);
            }
            sessionStore.appendRealtime(sid, {
              id: `protocol_error_${Date.now()}`,
              sessionId: sid,
              timestamp: serverNowIso(),
              provider,
              kind: 'error',
              content: String(msg.error || 'Request failed'),
            } as NormalizedMessage);
          }
          return;
        }

        case 'side_question': {
          // A side question never touches the session's transcript: it goes
          // to the side-question store, for whichever session it names, and
          // never falls through to the message-kind handling below.
          sideQuestionStore.applyEvent(msg as unknown as SideQuestionEvent);
          return;
        }

        // Sidebar/global events — owned by useProjectsState.
        case 'session_upserted':
        case 'loading_progress':
        // Owned by useScheduledMessages, which reads the composer banner's
        // list again. Not a transcript row.
        case 'scheduled_messages_changed':
        // Owned by useChatSchedules.
        case 'chat_schedules_changed':
          return;

        default:
          break;
      }

      /* -------------------------------------------------------------- */
      /*  Provider NormalizedMessage handling                            */
      /* -------------------------------------------------------------- */

      // The gateway stamps every event of a run with its session. One that
      // names none cannot be placed, and showing it in whichever session is
      // open would put another session's output there.
      if (typeof msg.sessionId !== 'string' || !msg.sessionId) {
        return;
      }
      const isFromViewedSession = sid === activeViewSessionId;

      // --- Streaming: buffer for performance ---
      // Each session's text goes into its own stream only: this socket also
      // watches the runs it started in sessions it has since left, and their
      // text joined into one buffer streamed one session's reply into another.
      if (msg.kind === 'stream_delta') {
        const text = (msg.content as string) || '';
        if (!text) return;
        const streamSessionId = msg.sessionId;
        const textBefore = accumulatedStreamsRef.current.get(streamSessionId) ?? '';
        if (!textBefore) {
          // No stream in progress, so this delta starts a new one.
          const startedAt = typeof msg.timestamp === 'string' ? msg.timestamp : null;
          streamOriginsRef.current.set(streamSessionId, {
            startedAt,
            provider: typeof msg.provider === 'string' ? msg.provider as LLMProvider : provider,
          });
          if (isFromViewedSession) {
            // A stream starting in front of the reader is revealed from its first word.
            markLiveTextArrival(streamSessionId, startedAt);
          }
        }
        accumulatedStreamsRef.current.set(streamSessionId, textBefore + text);
        // One row per stream in every session, open or not: stored a row per
        // delta, a reply's saved copy could retire none of them.
        if (!streamTimersRef.current.has(streamSessionId)) {
          streamTimersRef.current.set(streamSessionId, window.setTimeout(() => {
            streamTimersRef.current.delete(streamSessionId);
            writeStreamedText(streamSessionId);
          }, isFromViewedSession ? STREAM_FLUSH_MS : OFFSCREEN_STREAM_FLUSH_MS));
        }
        return;
      }

      if (msg.kind === 'stream_end') {
        finishSessionStream(msg.sessionId);
        return;
      }

      // --- Message boundary: a streamed row ends where a new row starts ---
      if (
        accumulatedStreamsRef.current.has(msg.sessionId)
        && startsRowAfterStream(msg, sessionStore.getMessages(msg.sessionId))
      ) {
        finishSessionStream(msg.sessionId);
      }

      // --- All other messages: route to store ---
      const shouldPersist =
        msg.kind !== 'complete'
        && msg.kind !== 'status'
        && msg.kind !== 'permission_request'
        && msg.kind !== 'permission_resolved'
        && msg.kind !== 'permission_cancelled';

      if (sid && shouldPersist) {
        // The final row of the text that has been streaming takes the stream's
        // place, and is drawn by the row already revealing it.
        const settledStream = msg.streamed === true
          && accumulatedStreamsRef.current.has(sid)
          && settleSessionStream(sid, msg as unknown as NormalizedMessage);
        if (!settledStream) {
          if (msg.kind === 'text' && msg.role === 'assistant' && isFromViewedSession) {
            // A reply that arrives whole is revealed by the row drawn for it.
            markLiveTextArrival(sid, typeof msg.timestamp === 'string' ? msg.timestamp : null);
          }
          sessionStore.appendRealtime(sid, msg as unknown as NormalizedMessage);
        }
      }

      // A user message on the live stream is either a steered message the
      // agent just read — the composer drops its card if it is one of its own
      // — or the prompt the run opened with.
      if (sid && msg.kind === 'text' && msg.role === 'user' && typeof msg.id === 'string') {
        if (msg.isTurnPrompt === true) {
          // A run has started, possibly one this tab did not send (a queued
          // or scheduled message, another tab's turn): show it as busy now
          // rather than at the next running-sessions poll, so Enter queues
          // instead of colliding with it.
          onSessionProcessing?.(sid);
          // A stream still open here is from a run whose end never reached
          // this page; it is over, and must not run into this run's reply.
          if (accumulatedStreamsRef.current.has(sid)) {
            finishSessionStream(sid);
          }
          // The queued messages it was made of are sent; their cards go now.
          if (Array.isArray(msg.queuedMessageIds)) {
            forgetSentQueuedMessages(
              sid,
              msg.queuedMessageIds.filter((id): id is string => typeof id === 'string'),
            );
          }
        } else {
          onSteerOutcome?.(sid, msg.id, 'delivered');
        }
      }

      // --- UI side effects for specific kinds ---
      switch (msg.kind) {
        case 'complete': {
          // A `complete` this page has already acted on changes nothing; acting
          // again would ding twice and could idle a session's newer run.
          const runId = typeof msg.runId === 'string' && msg.runId ? msg.runId : null;
          if (sid && runId) {
            const handledRunIds = handledRunIdsRef.current.get(sid) ?? [];
            if (handledRunIds.includes(runId)) {
              break;
            }
            handledRunIdsRef.current.set(sid, [...handledRunIds, runId].slice(-HANDLED_RUNS_PER_SESSION));
          }

          // The run is over: the `lastSeq` a subscribe sends starts over, as
          // nothing of the session's next run has been seen yet.
          if (sid) {
            runSeqStatesRef.current.delete(sid);
            lastSeqRef.current.delete(sid);
          }

          // Flush any remaining streaming state for the session that ended.
          if (sid && accumulatedStreamsRef.current.has(sid)) {
            finishSessionStream(sid);
          }

          // `complete` is the unified terminal event — every provider run ends
          // with exactly one, regardless of success, failure, or abort. The
          // indicator derives from the processing map, so the entry changes
          // immediately and atomically: a turn that ended with tasks still
          // running leaves the session as background work — the CLI is held
          // open for them — and any other leaves it idle. A stopped turn
          // leaves such work running too when the server says so; otherwise
          // the stop took it down.
          if (sid && (!msg.aborted || msg.keepsBackgroundWork === true)) {
            reportRemainingBackgroundWork(sid);
          } else {
            onSessionIdle?.(sid);
          }
          if (sid) {
            onRunEndedWithSteers?.(sid);
          }
          if (sid === activeViewSessionId) {
            pendingPermissionRequestsRef.current = [];
            setPendingPermissionRequests([]);
          }

          if (msg.aborted) {
            // Abort was requested — the complete event confirms it. The calls
            // it cut short are stopped, not still running (Codex never
            // reports their end) and not failed.
            if (sid) {
              sessionStore.settleStoppedTools(sid);
            }
            break;
          }

          // Celebrate only successful runs (failed runs end with success: false).
          // Every page shows the title indicator, but the sound plays in one
          // place only: when the session is open in several tabs or devices
          // the server marks a single page's copy with `playSound: true` (the
          // one in front of the user) and the rest with `false`. A server
          // that does not choose leaves the field out, and the page plays.
          // A turn Claude started itself, as a watcher or finished command woke
          // it, is not an answer anyone waits for, and can come every minute.
          if (msg.success !== false && msg.startedByAgent !== true) {
            showCompletionTitleIndicator();
            if (msg.playSound !== false) {
              void playSessionNotification({ event: 'finished', sessionId: soundSessionId });
            }
          }

          // The session id is stable for the whole conversation (allocated
          // before the first send), so the only follow-up is syncing the
          // viewed conversation with the now-persisted transcript.
          if (sid && sid === activeViewSessionId) {
            void requestLatestMessages(sid, isActiveRef.current);
          }

          break;
        }

        // 'error' is an informational message row, not a terminal event —
        // providers emit it for mid-run stderr output too. Run teardown is
        // always signalled by the unified 'complete' that follows.

        case 'permission_request': {
          if (!msg.requestId) break;
          if (isActionablePermissionRequest({ toolName: msg.toolName })) {
            void playSessionNotification({ event: 'attention', sessionId: soundSessionId });
          }

          if (sid === activeViewSessionId) {
            const previousPendingPermissionRequests = pendingPermissionRequestsRef.current;
            if (!previousPendingPermissionRequests.some((request) => request.requestId === msg.requestId)) {
              const nextPendingPermissionRequests = [...previousPendingPermissionRequests, {
                requestId: msg.requestId as string,
                toolName: (msg.toolName as string) || 'UnknownTool',
                input: msg.input,
                context: msg.context,
                sessionId: sid || null,
                receivedAt: new Date(),
              }];

              pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
              setPendingPermissionRequests(nextPendingPermissionRequests);
            }
          }
          if (sid) {
            onSessionProcessing?.(sid);
          }
          break;
        }

        // `permission_resolved` arrives when any client answers the prompt: it
        // retracts a replayed `permission_request` after a mid-run refresh and
        // clears the prompt in other tabs watching the same run.
        case 'permission_resolved':
        case 'permission_cancelled': {
          if (msg.requestId && sid === activeViewSessionId) {
            const nextPendingPermissionRequests = pendingPermissionRequestsRef.current.filter(
              (request: PendingPermissionRequest) => request.requestId !== msg.requestId,
            );

            pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
            setPendingPermissionRequests(nextPendingPermissionRequests);
          }
          break;
        }

        case 'status': {
          if (msg.text === 'token_budget' && msg.tokenBudget) {
            // The counter shows the viewed session's context; budgets from
            // other concurrently running sessions must not overwrite it.
            if (sid === activeViewSessionId) {
              setTokenBudget(msg.tokenBudget as Record<string, unknown>);
            }
          } else if (msg.text && sid) {
            onSessionProcessing?.(sid, {
              statusText: msg.text as string,
              canInterrupt: msg.canInterrupt !== false,
            });
          }
          break;
        }

        case 'task_status': {
          // A task's notification, or the patch that killed it, can leave a
          // session that was only doing background work with nothing left
          // to do. A turn in flight is left alone: its `complete` reports.
          // The read below can predate a turn whose prompt was handled a
          // moment ago, before React re-rendered (a queued turn starting as
          // the held process relays its task), so the update itself checks
          // again on the latest map.
          if (
            sid
            && (msg.event === 'notification' || msg.event === 'updated')
            && getSessionActivity?.(sid)?.background
          ) {
            reportRemainingBackgroundWork(sid, { ifBackground: true });
          }
          // The notification carries only a summary; the task's actual result
          // is folded onto its card by the history reader, so a card that
          // just settled live shows it only after a sync — the same sync a
          // turn's `complete` triggers. Without it the result waited for a
          // manual reload.
          if (sid && sid === activeViewSessionId && msg.event === 'notification') {
            void requestLatestMessages(sid, isActiveRef.current);
          }
          break;
        }

        // text, tool_use, tool_result, thinking, task_notification
        // → already routed to store above, no UI side effects needed
        default:
          break;
      }
    };

    return subscribe(handleEvent);
  }, [
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    streamTimersRef,
    accumulatedStreamsRef,
    lastSeqRef,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    onWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
    onSteerOutcome,
    onRunEndedWithSteers,
  ]);
}
