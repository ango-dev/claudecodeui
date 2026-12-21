/**
 * Session-keyed message store.
 *
 * Holds per-session state in a Map keyed by sessionId.
 * Session switch = change activeSessionId pointer. No clearing. Old data stays.
 * WebSocket handler = store.appendRealtime(msg.sessionId, msg). One line.
 * No localStorage for messages. Backend JSONL is the source of truth.
 */

import { useCallback, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { LLMProvider, NormalizedMessage } from '@/shared/types';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { matchOptimisticUserEchoes } from '@/modules/chat/utils/sessionMessageReconciliation';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';
import { serverNowIso } from '@/shared/serverClock';
import {
  hasReachedCachedTailTimeBoundary,
  mergeLatestServerPage,
  mergeOlderServerPage,
  planLatestPageBridge,
  resolveLatestPagePagination,
} from '@/modules/chat/utils/sessionMessagePagination';
import { readSessionMessagesPageSize } from '@/shared/userSettings';
import type { SessionMessagesRequestOptions } from '@/modules/chat/utils/sessionMessagePagination';

// ─── NormalizedMessage (mirrors server/adapters/types.js) ────────────────────


// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

export type SessionSlot = {
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastRealtimeRef: NormalizedMessage[];
  /**
   * @internal Serializes history reads for this session so an older-page
   * request calculates its offset after any latest-page refresh completes.
   */
  _historyMutationQueue: Promise<void>;
  status: SessionStatus;
  fetchedAt: number;
  total: number;
  hasMore: boolean;
  offset: number;
  tokenUsage: unknown;
};

const EMPTY: NormalizedMessage[] = [];
const SESSION_HISTORY_REQUEST_TIMEOUT_MS = 30_000;

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    realtimeMessages: EMPTY,
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastRealtimeRef: EMPTY,
    status: 'idle',
    fetchedAt: 0,
    total: 0,
    hasMore: false,
    offset: 0,
    // `undefined` means "no page has reported usage for this session yet", and
    // every consumer distinguishes that from a reported `null`. Initialising it
    // to `null` made the two indistinguishable, so a provider whose history
    // payload carries no usage looked like one reporting zero — and every
    // history refresh overwrote the value fetched from the token-usage
    // endpoint with it.
    tokenUsage: undefined,
    _historyMutationQueue: Promise.resolve(),
  };
}

type SessionHistoryPage = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  tokenUsage?: unknown;
};

function enqueueHistoryMutation<T>(
  slot: SessionSlot,
  operation: () => Promise<T>,
): Promise<T> {
  const result = slot._historyMutationQueue.then(operation);
  slot._historyMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function requestSessionHistoryPage(
  sessionId: string,
  options: SessionMessagesRequestOptions,
): Promise<SessionHistoryPage> {
  const response = await api.providers.sessionMessages(sessionId, options, {
    signal: AbortSignal.timeout(SESSION_HISTORY_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const body = await response.json();
  const data = body?.data ?? body;
  const messages: NormalizedMessage[] = Array.isArray(data.messages) ? data.messages : [];

  // The server sends the session's whole side-question list on every page
  // (not just the page's own rows), so the store is replaced here rather
  // than merged, regardless of which page this request fetched.
  if (Array.isArray(data.sideQuestions)) {
    sideQuestionStore.replaceForSession(sessionId, data.sideQuestions);
  }

  return {
    messages,
    total: typeof data.total === 'number' ? data.total : messages.length,
    hasMore: Boolean(data.hasMore),
    ...(
      data && typeof data === 'object' && 'tokenUsage' in data
        ? { tokenUsage: data.tokenUsage }
        : {}
    ),
  };
}

/**
 * Compute merged messages: server + realtime, deduped by id and adjacent
 * assistant echo (same trimmed text), so finalized stream rows do not stack
 * on top of the persisted copy before realtime is cleared.
 */
function readMessageTime(m: NormalizedMessage): number | null {
  const time = Date.parse(m.timestamp);
  return Number.isFinite(time) ? time : null;
}

/**
 * The time a row sorts by, which is its own except for one case.
 *
 * The optimistic echo of an edited message is the row whose clock cannot be
 * trusted against the rows around it. Providers that rewind by branching —
 * Codex has no way to resume a transcript partway, so an edit copies the kept
 * history into a new one — write the copy with the timestamps of the copy. So
 * every turn that survived the cut comes back from the next refresh stamped a
 * moment *after* the replacement was typed, and the message the user just sent
 * jumps to the top of the conversation.
 *
 * A replacement is by definition the newest thing in the conversation, so it
 * is sorted as such instead of by what the clock said when it was typed.
 */
function readSortTime(message: NormalizedMessage, replacementFloor: number): number {
  const time = readMessageTime(message) ?? 0;
  return message.replacesAnchorId ? Math.max(time, replacementFloor) : time;
}

/**
 * A live row as the store keeps it. Both fields are client-only, recorded
 * when a history refresh retires the rows around this one, so the order they
 * implied outlives them:
 * - `liveSortAnchorId`: the persisted row drawn right above this one. Its
 *   time is read again from each refresh, because Cursor and Antigravity
 *   stamp their whole history at the moment it is read — a time remembered
 *   from one read is older than every row of the next, and the row it floors
 *   would jump to the top of the conversation.
 * - `liveSortFloor`: the sort time of the rows that arrived before this one,
 *   for when the anchor is not in the next read (Codex gives its rows new ids
 *   on every read, but does not restamp them).
 */
type LiveRow = NormalizedMessage & { liveSortFloor?: number; liveSortAnchorId?: string };

type LiveRowPlacement = {
  message: LiveRow;
  /** The persisted row that now stands for this live one, which is then not drawn. */
  persistedCopy: NormalizedMessage | null;
  /** Where the row sorts against the persisted transcript. */
  sortTime: number;
  /**
   * The time this row may not sort before: the latest sort time of the rows
   * that arrived before it, and the order a previous refresh recorded on it.
   */
  floor: number;
};

/**
 * Places live rows against the persisted transcript.
 *
 * Live rows are stamped by three clocks — the optimistic echo of a sent
 * message by the browser, live frames by the server, persisted rows by the
 * provider (and by some only synthetically, at read time) — so their
 * timestamps alone cannot say which came first. A phone a few seconds ahead
 * of the server drew the agent's first reply above the prompt it answered.
 *
 * The order they arrived in can: the server streams a run's frames in order,
 * and opens every run with its prompt. So a live row never sorts before one
 * that arrived ahead of it — nor before the persisted copy that replaced that
 * one — whatever its own clock says. Timestamps still decide where live rows
 * fall among persisted rows, which keeps them with their turn after a refresh
 * instead of piling up at the bottom.
 */
function placeLiveRows(
  serverMessages: NormalizedMessage[],
  realtimeMessages: LiveRow[],
  replacementFloor: number,
): LiveRowPlacement[] {
  const serverById = new Map(serverMessages.map((message) => [message.id, message]));
  const echoCopies = matchOptimisticUserEchoes(serverMessages, realtimeMessages);
  let floor = Number.NEGATIVE_INFINITY;

  return realtimeMessages.map((message) => {
    const floorBefore = floor;
    const persistedCopy = serverById.get(message.id) ?? echoCopies.get(message) ?? null;
    const anchor = message.liveSortAnchorId ? serverById.get(message.liveSortAnchorId) : undefined;
    const inheritedFloor = (anchor ? readMessageTime(anchor) : null)
      ?? message.liveSortFloor
      ?? Number.NEGATIVE_INFINITY;
    const rowFloor = Math.max(inheritedFloor, floorBefore);
    const sortTime = persistedCopy
      ? readMessageTime(persistedCopy) ?? floorBefore
      : Math.max(readSortTime(message, replacementFloor), rowFloor);
    floor = Math.max(floorBefore, sortTime);
    return { message, persistedCopy, sortTime, floor: rowFloor };
  });
}

function readNewestServerTime(serverMessages: NormalizedMessage[]): number {
  return serverMessages.reduce(
    (newest, message) => Math.max(newest, readMessageTime(message) ?? 0),
    0,
  );
}

/**
 * Merges the live rows that are drawn (those without a persisted copy) into
 * the persisted transcript.
 *
 * Merge, rather than sort, the two lists: each is already in its own order
 * (the transcript's, and arrival), and only where one meets the other is
 * left to the timestamps. A persisted row comes first on a tie, so a
 * replacement whose time was floored to the newest persisted row lands after
 * it, and a persisted row without a usable time stays with the row before it.
 */
function mergeLiveRows(
  serverMessages: NormalizedMessage[],
  drawnLiveRows: LiveRowPlacement[],
): NormalizedMessage[] {
  const merged: NormalizedMessage[] = [];
  let serverIndex = 0;
  for (const { message, sortTime } of drawnLiveRows) {
    while (
      serverIndex < serverMessages.length
      && (readMessageTime(serverMessages[serverIndex]) ?? Number.NEGATIVE_INFINITY) <= sortTime
    ) {
      merged.push(serverMessages[serverIndex++]);
    }
    merged.push(message);
  }
  while (serverIndex < serverMessages.length) {
    merged.push(serverMessages[serverIndex++]);
  }
  return merged;
}

function isUserTurnRow(message: NormalizedMessage): boolean {
  return message.kind === 'text' && message.role === 'user';
}

/** Where a drawn live row sits in the merged transcript. */
type LiveRowContext = {
  /**
   * Index in the persisted transcript of the prompt that opens the turn the
   * row is drawn in; -1 above the first persisted prompt (a page that starts
   * partway through a turn). `null` when the prompt above it is live only:
   * that turn is not saved yet, so nothing saved can stand for the row.
   */
  turnStart: number | null;
  /** The persisted row drawn right above it. */
  anchor: NormalizedMessage | null;
};

/**
 * Reads, for every drawn live row, the turn it is drawn in and the persisted
 * row above it, from the same merged order the chat draws.
 *
 * The turn used to be counted on the rows' raw timestamps, over both the
 * optimistic echo of the prompt and the persisted copy that stands for it.
 * Once both were present every live reply was taken for the next turn's, so
 * its saved copy — read back under another id than it streamed with by Codex,
 * Cursor, OpenCode and Antigravity — never retired it. The reply stayed drawn
 * next to its copy, and above the whole conversation once a history stamped
 * at read time was read again.
 */
function readLiveRowContexts(
  serverMessages: NormalizedMessage[],
  placements: LiveRowPlacement[],
): Map<NormalizedMessage, LiveRowContext> {
  const serverIndexes = new Map(serverMessages.map((message, index) => [message, index]));
  const drawnLiveRows = placements.filter((placement) => !placement.persistedCopy);
  const contexts = new Map<NormalizedMessage, LiveRowContext>();
  let turnStart: number | null = -1;
  let anchor: NormalizedMessage | null = null;

  for (const message of mergeLiveRows(serverMessages, drawnLiveRows)) {
    const serverIndex = serverIndexes.get(message);
    if (serverIndex !== undefined) {
      anchor = message;
      if (isUserTurnRow(message)) {
        turnStart = serverIndex;
      }
      continue;
    }
    if (isUserTurnRow(message)) {
      turnStart = null;
    }
    contexts.set(message, { turnStart, anchor });
  }

  return contexts;
}

/**
 * The row of the persisted turn opened at `turnStart` that stands for this
 * live one: the same assistant text (a reply, finalized or still streaming)
 * or the same thought. Matching only within the turn keeps a reply that
 * repeats an earlier turn's word for word ("Done.") until its own copy is
 * saved.
 */
function findSavedCopyInTurn(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  turnStart: number | null,
): NormalizedMessage | null {
  const content = (message.content || '').trim();
  if (turnStart === null || !content) {
    return null;
  }

  const isThought = message.kind === 'thinking';
  for (let index = turnStart + 1; index < serverMessages.length; index++) {
    const serverMessage = serverMessages[index];
    if (isUserTurnRow(serverMessage)) {
      break;
    }
    const isSameKind = isThought
      ? serverMessage.kind === 'thinking'
      : serverMessage.kind === 'text' && serverMessage.role === 'assistant';
    if (isSameKind && (serverMessage.content || '').trim() === content) {
      return serverMessage;
    }
  }
  return null;
}

/**
 * After `finalizeStreaming`, the client holds a synthetic assistant `text` row
 * while the sessions API soon returns the same reply with a different id.
 * Those sit back-to-back in merged order and look like duplicate bubbles until
 * A persisted-tail refresh reconciles realtime. Collapse same-text assistant rows and
 * stream_placeholder → text when content matches.
 */
function dedupeAdjacentAssistantEchoes(merged: NormalizedMessage[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  for (const m of merged) {
    const prev = out[out.length - 1];
    if (prev) {
      if (prev.kind === 'stream_delta' && m.kind === 'text' && m.role === 'assistant') {
        const ps = (prev.content || '').trim();
        const ms = (m.content || '').trim();
        if (ps.length > 0 && ps === ms) {
          out[out.length - 1] = m;
          continue;
        }
      }
      if (
        prev.kind === 'text'
        && m.kind === 'text'
        && prev.role === 'assistant'
        && m.role === 'assistant'
      ) {
        const ms = (m.content || '').trim();
        if (ms.length > 0 && ms === (prev.content || '').trim()) {
          continue;
        }
      }
    }
    out.push(m);
  }
  return out;
}

/**
 * After a server refresh, drop only the realtime rows the persisted transcript
 * already owns. Anything not yet on disk (common right after `complete`, while
 * JSONL indexing lags) stays in `realtimeMessages` so the chat pane never
 * flashes the empty "Continue your conversation" state.
 */
function pruneRealtimeSupersededByServer(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  if (realtimeMessages.length === 0) {
    return realtimeMessages;
  }

  const newestServerTime = readNewestServerTime(serverMessages);
  const placements = placeLiveRows(serverMessages, realtimeMessages, newestServerTime);
  const contexts = readLiveRowContexts(serverMessages, placements);
  /** Each kept row as it was, and as it is about to be stored. */
  const kept: Array<{ original: LiveRow; row: LiveRow }> = [];
  let retiredFloor = Number.NEGATIVE_INFINITY;
  const toolCopyClaims = createToolCopyClaims(serverMessages, realtimeMessages);

  for (const { message, persistedCopy, floor } of placements) {
    const standIn = persistedCopy
      ?? findPersistedStandIn(message, serverMessages, contexts.get(message)?.turnStart ?? null, toolCopyClaims);
    if (standIn) {
      retiredFloor = Math.max(retiredFloor, readMessageTime(standIn) ?? Number.NEGATIVE_INFINITY);
      continue;
    }
    // The rows before this one may be the ones dropped here, so the order
    // they implied is written onto it — a reply stays below the persisted
    // prompt that retired its echo even when the provider stamped that prompt
    // later than the reply, and a row stays below the saved copy of a reply
    // that arrived before it.
    const rowFloor = Math.max(floor, retiredFloor);
    const ownTime = readMessageTime(message) ?? Number.NEGATIVE_INFINITY;
    const liveSortFloor = rowFloor > ownTime ? rowFloor : undefined;
    // Placed on its floor alone; the anchor is recorded below, from where
    // the row is now drawn.
    kept.push({ original: message, row: withLiveOrder(message, liveSortFloor, undefined) });
  }

  // The persisted row drawn right above each kept row is where the next read
  // puts it back, whatever times that read stamps the history with.
  const keptRows = kept.map(({ row }) => row);
  const contextsAfter = readLiveRowContexts(serverMessages, placeLiveRows(serverMessages, keptRows, newestServerTime));
  return kept.map(({ original, row }) => {
    const liveSortAnchorId = contextsAfter.get(row)?.anchor?.id;
    return liveSortAnchorId === original.liveSortAnchorId && row.liveSortFloor === original.liveSortFloor
      ? original
      : withLiveOrder(row, row.liveSortFloor, liveSortAnchorId);
  });
}

/** A copy of a live row carrying only the order fields that are set. */
function withLiveOrder(message: LiveRow, liveSortFloor: number | undefined, liveSortAnchorId: string | undefined): LiveRow {
  const row: LiveRow = { ...message };
  delete row.liveSortFloor;
  delete row.liveSortAnchorId;
  if (liveSortFloor !== undefined) row.liveSortFloor = liveSortFloor;
  if (liveSortAnchorId !== undefined) row.liveSortAnchorId = liveSortAnchorId;
  return row;
}

/**
 * The saved tool calls a refresh may still pair with a live call by what it
 * did rather than by its id. A saved call that carries the id of a live one
 * belongs to that one, and each is paired once, so a turn that runs the same
 * command twice keeps two rows.
 */
type ToolCopyClaims = {
  claimed: Set<NormalizedMessage>;
};

function createToolCopyClaims(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): ToolCopyClaims {
  const liveToolIds = new Set(realtimeMessages
    .filter((message) => message.kind === 'tool_use' && message.toolId)
    .map((message) => message.toolId));
  return {
    claimed: new Set(serverMessages.filter((message) => (
      message.kind === 'tool_use' && message.toolId !== undefined && liveToolIds.has(message.toolId)
    ))),
  };
}

/**
 * A tool call's arguments as comparable text. The live frame carries them as
 * an object and some history readers as the JSON text of one (Codex), so both
 * are parsed and written back with their keys in one order.
 */
function readToolInputKey(toolInput: unknown): string {
  const sortKeys = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]));
    }
    return value;
  };
  return JSON.stringify(sortKeys(parseToolPayload(toolInput ?? null))) ?? '';
}

/**
 * The saved copy of a live tool call read back under another id than it
 * streamed with: Codex streams a command under the app-server's item id and
 * reads it back under the rollout's call id, and a plan likewise. The copy is
 * the first unclaimed call of the same tool with the same arguments in the
 * turn the live row is drawn in.
 */
function findSavedToolCopyInTurn(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  turnStart: number | null,
  claims: ToolCopyClaims,
): NormalizedMessage | null {
  if (turnStart === null) {
    return null;
  }
  const inputKey = readToolInputKey(message.toolInput);
  for (let index = turnStart + 1; index < serverMessages.length; index++) {
    const serverMessage = serverMessages[index];
    if (isUserTurnRow(serverMessage) && !serverMessage.parentToolUseId) {
      break;
    }
    if (
      serverMessage.kind === 'tool_use'
      && !claims.claimed.has(serverMessage)
      && serverMessage.toolName === message.toolName
      && (serverMessage.parentToolUseId ?? null) === (message.parentToolUseId ?? null)
      && readToolInputKey(serverMessage.toolInput) === inputKey
    ) {
      claims.claimed.add(serverMessage);
      return serverMessage;
    }
  }
  return null;
}

/**
 * The persisted row that stands for a live one, or `null` while the live row
 * is still the only copy: a reply or thought by its text within its turn, a
 * tool call by its id — or, read back under another id, by its tool and
 * arguments within its turn. A user row is retired only by the copy
 * `placeLiveRows` pairs it with.
 */
function findPersistedStandIn(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  turnStart: number | null,
  toolCopyClaims: ToolCopyClaims,
): NormalizedMessage | null {
  if (
    message.kind === 'stream_delta'
    || message.id === `__streaming_${message.sessionId}`
    || (message.kind === 'text' && message.role === 'assistant')
    || message.kind === 'thinking'
  ) {
    return findSavedCopyInTurn(message, serverMessages, turnStart);
  }

  if (message.kind === 'tool_use' && message.toolId) {
    return serverMessages.find((serverMessage) => (
      serverMessage.kind === 'tool_use' && serverMessage.toolId === message.toolId
    )) ?? findSavedToolCopyInTurn(message, serverMessages, turnStart, toolCopyClaims);
  }

  return null;
}

function computeMerged(server: NormalizedMessage[], realtime: NormalizedMessage[]): NormalizedMessage[] {
  if (realtime.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }
  if (server.length === 0) {
    return dedupeAdjacentAssistantEchoes(realtime);
  }

  const drawnLiveRows = placeLiveRows(server, realtime, readNewestServerTime(server))
    .filter((placement) => !placement.persistedCopy);

  if (drawnLiveRows.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }

  return dedupeAdjacentAssistantEchoes(mergeLiveRows(server, drawnLiveRows));
}

/**
 * Recompute slot.merged only when the input arrays have actually changed
 * (by reference). Returns true if merged was recomputed.
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  if (slot.serverMessages === slot._lastServerRef && slot.realtimeMessages === slot._lastRealtimeRef) {
    return false;
  }
  slot._lastServerRef = slot.serverMessages;
  slot._lastRealtimeRef = slot.realtimeMessages;
  slot.merged = computeMerged(slot.serverMessages, slot.realtimeMessages);
  return true;
}

type LatestHistoryRefreshResult = {
  applied: boolean;
  changed: boolean;
  deferred: boolean;
};

type CanRequestHistory = () => boolean;

// Token usage is JSON response data, so compare its serialized value instead
// of treating each freshly parsed response object as a state change.
function hasEquivalentTokenUsage(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

function olderPagePrecedesCachedHistory(
  olderMessages: NormalizedMessage[],
  cachedMessages: NormalizedMessage[],
): boolean {
  const olderNewest = olderMessages[olderMessages.length - 1];
  const cachedOldest = cachedMessages[0];
  if (!olderNewest || !cachedOldest) return true;

  const olderTime = readMessageTime(olderNewest);
  const cachedTime = readMessageTime(cachedOldest);
  return olderTime === null || cachedTime === null || olderTime <= cachedTime;
}

/**
 * Fetches and atomically applies a bounded persisted-tail reconciliation.
 * Every request is finite. Claude/Codex bridge discovery may use more than one
 * bounded chunk because their response `total` omits paginated tool results.
 */
async function refreshLatestSlotFromServer(
  sessionId: string,
  slot: SessionSlot,
  limit: number,
  canRequest: CanRequestHistory = () => true,
): Promise<LatestHistoryRefreshResult> {
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }

  const previousServerMessages = slot.serverMessages;
  const previousTotal = slot.total;
  const previousHasMore = slot.hasMore;
  const latestPage = await requestSessionHistoryPage(sessionId, {
    limit,
    offset: 0,
  });

  let nextServerMessages: NormalizedMessage[] | null = null;
  let nextHasMore = previousHasMore;

  // A page with no older rows is the complete authoritative transcript. This
  // also removes cached rows after a provider-side truncation.
  if (!latestPage.hasMore) {
    nextServerMessages = latestPage.messages;
    nextHasMore = false;
  } else if (previousServerMessages.length === 0) {
    nextServerMessages = latestPage.messages;
    nextHasMore = true;
  } else {
    let fetchedWindow = latestPage.messages;
    let oldestFetchedPage = latestPage;
    let bridgeRowsFetched = 0;
    let reachedStartOfHistory = false;
    let mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

    while (
      mergedPage.overlapLength === 0
      && !hasReachedCachedTailTimeBoundary(previousServerMessages, fetchedWindow)
    ) {
      const bridgeRequest = planLatestPageBridge(
        previousServerMessages,
        latestPage.messages,
        previousTotal,
        latestPage.total,
        bridgeRowsFetched,
      );
      if (!bridgeRequest) break;
      if (!canRequest()) {
        return { applied: false, changed: false, deferred: true };
      }

      const bridgePage = await requestSessionHistoryPage(sessionId, bridgeRequest);
      if (bridgePage.total !== latestPage.total) {
        console.warn(`[SessionStore] History changed while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }
      if (bridgePage.messages.length === 0) break;

      const bridgeMerge = mergeOlderServerPage(fetchedWindow, bridgePage.messages);
      if (
        bridgeMerge.overlapLength > 0
        || !olderPagePrecedesCachedHistory(bridgePage.messages, fetchedWindow)
      ) {
        console.warn(`[SessionStore] History shifted while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }

      fetchedWindow = bridgeMerge.messages;
      oldestFetchedPage = bridgePage;
      bridgeRowsFetched += bridgePage.messages.length;
      mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

      if (!bridgePage.hasMore) {
        reachedStartOfHistory = true;
        break;
      }
    }

    if (reachedStartOfHistory) {
      nextServerMessages = fetchedWindow;
      nextHasMore = false;
    } else if (mergedPage.overlapLength > 0) {
      nextServerMessages = mergedPage.messages;
      nextHasMore = resolveLatestPagePagination(
        previousServerMessages.length,
        nextServerMessages.length,
        previousHasMore,
        oldestFetchedPage.hasMore,
      ).hasMore;
    }
  }

  let changed = false;
  if (
    latestPage.tokenUsage !== undefined
    && !hasEquivalentTokenUsage(latestPage.tokenUsage, slot.tokenUsage)
  ) {
    slot.tokenUsage = latestPage.tokenUsage;
    changed = true;
  }

  if (!nextServerMessages) {
    console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; retaining cached suffix.`);
    return { applied: false, changed, deferred: false };
  }

  slot.serverMessages = nextServerMessages;
  slot.total = latestPage.total;
  slot.offset = nextServerMessages.length;
  slot.hasMore = nextHasMore;
  slot.fetchedAt = Date.now();
  slot.realtimeMessages = pruneRealtimeSupersededByServer(
    slot.serverMessages,
    slot.realtimeMessages,
  );
  recomputeMergedIfNeeded(slot);

  return { applied: true, changed: true, deferred: false };
}

/**
 * Moves the sending tab's optimistic echo onto the server's clock once the
 * run's turn-prompt row repeats it.
 *
 * The echo is stamped by the browser and every reply by the server, so a
 * device whose clock runs ahead of the server's drew the first reply above
 * the prompt — and, far enough ahead, the echo could not be matched to its
 * persisted copy and stayed as a second prompt below the reply. The estimate
 * the echo is stamped with (see `serverClock`) is missing until a subscribe
 * was acknowledged, and off by however long that took to arrive. The turn
 * prompt is stamped just before the provider is asked for anything, so it is
 * the server's own time for the start of the turn. The echo keeps its place
 * and everything else (its attachments' local previews included).
 */
function adoptTurnPromptTime(slot: SessionSlot, echoIndex: number, turnPrompt: NormalizedMessage): boolean {
  const echo = slot.realtimeMessages[echoIndex];
  if (
    turnPrompt.isTurnPrompt !== true
    || readMessageTime(turnPrompt) === null
    || echo.timestamp === turnPrompt.timestamp
  ) {
    return false;
  }
  slot.realtimeMessages = slot.realtimeMessages.map((message, index) => (
    index === echoIndex ? { ...message, timestamp: turnPrompt.timestamp } : message
  ));
  return recomputeMergedIfNeeded(slot);
}

/**
 * Ties a row arriving live to the bottom of the persisted transcript it
 * arrives below.
 *
 * Its own time keeps it there only while the history keeps its times. Cursor
 * and Antigravity stamp their whole history at the moment it is read, so the
 * next read put every row of it after a reply that streamed in between two
 * reads — the reply jumped above the prompt it answers, where its saved copy
 * (looked for within the turn it is drawn in) could not retire it. The
 * persisted row it was drawn under is read again on every refresh, as the
 * anchors a refresh records are (see `LiveRow`).
 *
 * Only a row drawn below the whole transcript is tied: one that sorts among
 * the persisted rows (a replay of earlier frames) keeps sorting by its time,
 * and the echo of an edit is placed by the cut it replaces.
 */
function anchorBelowPersistedTail(slot: SessionSlot, message: LiveRow): LiveRow {
  const tail = slot.serverMessages[slot.serverMessages.length - 1];
  const ownTime = readMessageTime(message);
  if (
    !tail
    || ownTime === null
    || message.replacesAnchorId
    || message.liveSortAnchorId !== undefined
    || message.liveSortFloor !== undefined
    || ownTime < readNewestServerTime(slot.serverMessages)
  ) {
    return message;
  }
  return withLiveOrder(message, undefined, tail.id);
}

/**
 * The live row a frame reports on again, or -1: a tool call by its tool id,
 * a tool result by its own id. Anything else is a row of its own.
 */
function findLiveRowToUpdate(realtimeMessages: NormalizedMessage[], message: NormalizedMessage): number {
  if (message.kind === 'tool_use' && message.toolId) {
    return realtimeMessages.findIndex((existing) => existing.kind === 'tool_use' && existing.toolId === message.toolId);
  }
  if (message.kind === 'tool_result' && message.id) {
    return realtimeMessages.findIndex((existing) => existing.kind === 'tool_result' && existing.id === message.id);
  }
  return -1;
}

// ─── Stale threshold ─────────────────────────────────────────────────────────

const STALE_THRESHOLD_MS = 30_000;

const MAX_REALTIME_MESSAGES = 500;

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useSessionStore() {
  const storeRef = useRef(new Map<string, SessionSlot>());
  const activeSessionIdRef = useRef<string | null>(null);
  // Bump to force re-render — only when the active session's data changes.
  // Session ids are stable for the whole conversation lifetime (the backend
  // allocates them before the first send), so slots are keyed directly with
  // no alias/redirect indirection.
  const [, setTick] = useState(0);
  const notify = useCallback((sessionId: string) => {
    if (sessionId === activeSessionIdRef.current) {
      setTick(n => n + 1);
    }
  }, []);

  const setActiveSession = useCallback((sessionId: string | null) => {
    activeSessionIdRef.current = sessionId;
  }, []);

  const getSlot = useCallback((sessionId: string): SessionSlot => {
    const store = storeRef.current;
    if (!store.has(sessionId)) {
      store.set(sessionId, createEmptySlot());
    }
    return store.get(sessionId)!;
  }, []);

  /**
   * Fetch messages from the provider sessions endpoint and populate serverMessages.
   *
   * Provider and project metadata are resolved server-side from `sessionId`.
   * The endpoint returns the standard `{ success, data }` envelope.
   */
  const fetchFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number | null;
      offset?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    slot.status = 'loading';
    notify(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      const { canRequest = () => true, ...requestOptions } = opts;
      if (!canRequest()) {
        slot.status = 'idle';
        notify(sessionId);
        return null;
      }

      try {
        const data = await requestSessionHistoryPage(sessionId, requestOptions);
        slot.serverMessages = data.messages;
        slot.total = data.total;
        slot.hasMore = data.hasMore;
        slot.offset = (requestOptions.offset ?? 0) + data.messages.length;
        slot.fetchedAt = Date.now();
        slot.status = 'idle';
        slot.realtimeMessages = pruneRealtimeSupersededByServer(
          slot.serverMessages,
          slot.realtimeMessages,
        );
        recomputeMergedIfNeeded(slot);
        if (data.tokenUsage !== undefined) {
          slot.tokenUsage = data.tokenUsage;
        }

        notify(sessionId);
        return slot;
      } catch (error) {
        console.error(`[SessionStore] fetch failed for ${sessionId}:`, error);
        slot.status = 'error';
        notify(sessionId);
        return slot;
      }
    });
  }, [getSlot, notify]);

  /**
   * Load older (paginated) messages and prepend to serverMessages.
   */
  const fetchMore = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    return enqueueHistoryMutation(slot, async () => {
      let prependedCount = 0;
      let changed = false;
      const canRequest = opts.canRequest ?? (() => true);
      if (!slot.hasMore || !canRequest()) return { slot, prependedCount };

      try {
        // A tail-relative offset can shift while JSONL is still growing. One
        // bounded latest-page reconciliation realigns the cache, after which
        // the older-page request is retried once with the new raw-row offset.
        for (let attempt = 0; attempt < 2 && slot.hasMore; attempt++) {
          if (!canRequest()) break;

          const cachedMessages = slot.serverMessages;
          const expectedTotal = slot.total;
          const data = await requestSessionHistoryPage(sessionId, {
            limit: opts.limit ?? readSessionMessagesPageSize(),
            offset: slot.offset,
          });
          const olderMerge = mergeOlderServerPage(cachedMessages, data.messages);
          const shiftedWhileFetching = (
            data.total !== expectedTotal
            || olderMerge.overlapLength > 0
            || !olderPagePrecedesCachedHistory(data.messages, cachedMessages)
          );

          if (shiftedWhileFetching) {
            if (attempt > 0 || !canRequest()) break;
            const latestResult = await refreshLatestSlotFromServer(
              sessionId,
              slot,
              readSessionMessagesPageSize(),
              canRequest,
            );
            changed = changed || latestResult.changed;
            if (!latestResult.applied) break;
            continue;
          }

          slot.serverMessages = olderMerge.messages;
          slot.hasMore = data.hasMore;
          slot.total = data.total;
          slot.offset = slot.serverMessages.length;
          prependedCount = olderMerge.prependedCount;
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          changed = true;
          break;
        }

        if (changed) notify(sessionId);
        return { slot, prependedCount };
      } catch (error) {
        console.error(`[SessionStore] fetchMore failed for ${sessionId}:`, error);
        if (changed) notify(sessionId);
        return { slot, prependedCount };
      }
    });
  }, [getSlot, notify]);

  /**
   * Append a realtime (WebSocket) message to the correct session slot.
   * This works regardless of which session is actively viewed.
   */
  /**
   * Drops the message carrying `anchorId` and everything after it.
   *
   * Sent when an already-sent message is edited: the replacement streams in
   * from the provider, so the rows it supersedes have to go first or the
   * transcript shows the question twice. Runs on every subscribed client, not
   * just the one that made the edit.
   */
  const truncateAt = useCallback((sessionId: string, anchorId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;

    const cutIndex = slot.serverMessages.findIndex(
      (message) => message.transcriptAnchorId === anchorId,
    );
    if (cutIndex < 0) return;

    slot.serverMessages = slot.serverMessages.slice(0, cutIndex);
    // Anything already streamed belonged to the turn being replaced — except
    // the replacement itself. The client that made the edit appends its
    // optimistic echo before the server acknowledges, so clearing live rows
    // outright took the message the user had just sent with it, and it only
    // came back when the run finished and the transcript was re-read.
    // Only the last one: a send that was refused leaves its echo behind, so a
    // second attempt at the same message would otherwise survive the cut
    // alongside the abandoned first and show the user both.
    const replacements = slot.realtimeMessages.filter(
      (message) => message.replacesAnchorId === anchorId,
    );
    slot.realtimeMessages = replacements.length > 0
      // Stamped here because this is the only place that knows how much of the
      // conversation survived, which is what tells the echo apart from the
      // turns it now sits after.
      ? [{ ...replacements[replacements.length - 1], replacesAfterRowCount: cutIndex }]
      : EMPTY;
    // `total` counts what the server would serve; it is about to be re-fetched
    // anyway, but leaving it high makes the pager offer pages that do not exist.
    slot.total = slot.serverMessages.length;
    slot.offset = slot.serverMessages.length;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [notify]);

  const appendRealtime = useCallback((sessionId: string, msg: NormalizedMessage) => {
    const slot = getSlot(sessionId);
    // A user message can reach the store twice under one id: the sending
    // tab's optimistic echo and the run's turn-prompt row that repeats it
    // (in either order — a new chat flushes its echo only once the session
    // id is known), or a prompt replayed after a reconnect. One row is shown,
    // on the server's clock once the turn prompt has been seen.
    if (msg.kind === 'text' && msg.role === 'user') {
      const existingIndex = slot.realtimeMessages.findIndex((existing) => existing.id === msg.id);
      if (existingIndex >= 0) {
        if (adoptTurnPromptTime(slot, existingIndex, msg)) {
          notify(sessionId);
        }
        return;
      }
    }
    const sessionMessage = msg.sessionId === sessionId ? msg : { ...msg, sessionId };
    // A tool call is reported again as it progresses — Codex sends a command
    // when it starts and when it ends under the same id, and its output (for
    // a long command, more than once) under one result id — so a frame for a
    // row already held updates that row where it is instead of adding one.
    const updatedIndex = findLiveRowToUpdate(slot.realtimeMessages, sessionMessage);
    if (updatedIndex >= 0) {
      const previous = slot.realtimeMessages[updatedIndex] as LiveRow;
      slot.realtimeMessages = slot.realtimeMessages.map((message, index) => (
        index === updatedIndex
          // Keeps the place the row was drawn in (its first time, and any
          // order a history read recorded on it) and what the newer frame
          // does not repeat.
          ? withLiveOrder({ ...previous, ...sessionMessage, timestamp: previous.timestamp }, previous.liveSortFloor, previous.liveSortAnchorId)
          : message
      ));
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
      return;
    }
    const normalizedMessage = anchorBelowPersistedTail(slot, sessionMessage);
    let updated = [...slot.realtimeMessages, normalizedMessage];
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Refreshes only the persisted tail and stitches it onto the contiguous
   * cached suffix. Large turns request a small offset bridge rather than the
   * whole transcript, and the final state is applied atomically.
   */
  const refreshLatestFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      try {
        const result = await refreshLatestSlotFromServer(
          sessionId,
          slot,
          opts.limit ?? readSessionMessagesPageSize(),
          opts.canRequest,
        );
        if (result.changed) notify(sessionId);
        return { slot, ...result };
      } catch (error) {
        console.error(`[SessionStore] latest refresh failed for ${sessionId}:`, error);
        return { slot, applied: false, changed: false, deferred: false };
      }
    });
  }, [getSlot, notify]);

  /**
   * Check if a session's data is stale (>30s old).
   */
  const isStale = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return true;
    return Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }, []);

  /**
   * Update or create a streaming message (accumulated text so far).
   * Uses a well-known ID so subsequent calls replace the same message.
   */
  const updateStreaming = useCallback((
    sessionId: string,
    accumulatedText: string,
    msgProvider: LLMProvider,
    // The server's stamp on the stream's first delta. Without one the row
    // takes the browser's estimate of the server's clock, which stamps every
    // row around this one.
    startedAt?: string,
  ) => {
    const slot = getSlot(sessionId);
    const streamId = `__streaming_${sessionId}`;
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      timestamp: startedAt && Number.isFinite(Date.parse(startedAt)) ? startedAt : serverNowIso(),
      provider: msgProvider,
      kind: 'stream_delta',
      content: accumulatedText,
    };
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      // A history read during the stream may have recorded where the row
      // belongs (its prompt's echo is gone by then); more text keeps it there.
      const { liveSortFloor, liveSortAnchorId } = slot.realtimeMessages[idx] as LiveRow;
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = withLiveOrder(msg, liveSortFloor, liveSortAnchorId);
    } else {
      slot.realtimeMessages = [...slot.realtimeMessages, anchorBelowPersistedTail(slot, msg)];
    }
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Finalize streaming: convert the streaming message to a regular text message.
   * The well-known streaming ID is replaced with a unique text message ID.
   */
  const finalizeStreaming = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      const stream = slot.realtimeMessages[idx];
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = {
        ...stream,
        id: `text_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: 'text',
        role: 'assistant',
      };
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify]);

  /**
   * Ends a stream with the provider's own final row for it (`streamed`): the
   * streaming row becomes that row, in place, so the reply is one row the
   * whole time and its saved copy retires it by id. False when no streaming
   * row is stored, in which case the caller appends the row as any other.
   */
  const settleStreaming = useCallback((sessionId: string, finalMessage: NormalizedMessage): boolean => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return false;
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx < 0) return false;
    const { liveSortFloor, liveSortAnchorId } = slot.realtimeMessages[idx] as LiveRow;
    slot.realtimeMessages = [...slot.realtimeMessages];
    slot.realtimeMessages[idx] = withLiveOrder(
      finalMessage.sessionId === sessionId ? finalMessage : { ...finalMessage, sessionId },
      liveSortFloor,
      liveSortAnchorId,
    );
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
    return true;
  }, [notify]);

  /**
   * Marks the session's live tool calls still open when the user stopped the
   * run as stopped. Codex never reports the end of a command its interrupted
   * turn leaves behind, so without this the row kept spinning as running.
   * A call that has a result already reports its own end and is left alone.
   */
  const settleStoppedTools = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;
    const answeredToolIds = new Set(slot.realtimeMessages
      .filter((message) => message.kind === 'tool_result' && message.toolId)
      .map((message) => message.toolId));
    const isOpenCall = (message: NormalizedMessage) => (
      message.kind === 'tool_use'
      && !message.toolResult
      && !(message.toolId && answeredToolIds.has(message.toolId))
      && (message.status === undefined || message.status === 'in_progress' || message.status === 'running')
    );
    if (!slot.realtimeMessages.some(isOpenCall)) return;
    slot.realtimeMessages = slot.realtimeMessages.map((message) => (
      isOpenCall(message) ? { ...message, status: 'stopped' } : message
    ));
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [notify]);

  /**
   * Get merged messages for a session (for rendering).
   */
  const getMessages = useCallback((sessionId: string): NormalizedMessage[] => {
    return storeRef.current.get(sessionId)?.merged ?? EMPTY;
  }, []);

  /**
   * Get session slot (for status, pagination info, etc.).
   */
  const getSessionSlot = useCallback((sessionId: string): SessionSlot | undefined => {
    return storeRef.current.get(sessionId);
  }, []);

  return useMemo(() => ({
    fetchFromServer,
    fetchMore,
    appendRealtime,
    truncateAt,
    refreshLatestFromServer,
    setActiveSession,
    isStale,
    updateStreaming,
    finalizeStreaming,
    settleStreaming,
    settleStoppedTools,
    getMessages,
    getSessionSlot,
  }), [
    fetchFromServer, fetchMore, appendRealtime, truncateAt, refreshLatestFromServer,
    setActiveSession, isStale, updateStreaming, finalizeStreaming, settleStreaming,
    settleStoppedTools, getMessages, getSessionSlot,
  ]);
}

/** Full store API returned by useSessionStore; chat hooks take it as a parameter. */
export type SessionStore = ReturnType<typeof useSessionStore>;
