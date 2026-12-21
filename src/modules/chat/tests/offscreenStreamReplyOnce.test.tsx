import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * A reply streamed while its session is not the open one is drawn once when
 * the user comes back to it, and is retired by its saved copy like a reply
 * streamed on screen.
 *
 * The socket keeps watching the runs it started in sessions the user has
 * since left. Their `stream_delta` frames used to be stored raw — one row per
 * delta, with no `__streaming_<sid>` row — so finalizing the stream changed
 * nothing and the saved copy matched none of them: going back showed "The ",
 * "answer ", "is ", "42." as separate bubbles above "The answer is 42.".
 *
 * Drives the real realtime handler into the real session store.
 */

const VIEWED = 'session-viewed';
const OTHER = 'session-other';
const PROMPT_ID = 'local_prompt_other';
const PROMPT = 'what is the answer?';
const REPLY = 'The answer is 42.';
const TURN_START = Date.parse('2026-12-10T10:00:00.000Z');
const at = (offsetMs: number) => new Date(TURN_START + offsetMs).toISOString();

const sessionMessages = vi.fn();
vi.mock('@/shared/api', () => ({
  api: { providers: { sessionMessages: (...args: unknown[]) => sessionMessages(...args) } },
}));
vi.mock('@/shared/chatDrafts', () => ({ forgetSentQueuedMessages: vi.fn() }));

/** The other session's saved transcript once its turn has ended. */
const SAVED_TURN: NormalizedMessage[] = [
  { id: PROMPT_ID, kind: 'text', role: 'user', content: PROMPT, provider: 'antigravity', sessionId: OTHER, timestamp: at(0) },
  { id: 'saved-reply', kind: 'text', role: 'assistant', content: REPLY, provider: 'antigravity', sessionId: OTHER, timestamp: at(1_000) },
];

beforeEach(() => {
  sessionMessages.mockReset();
  sessionMessages.mockImplementation(async () => ({
    ok: true,
    json: async () => ({ data: { messages: SAVED_TURN, total: SAVED_TURN.length, hasMore: false } }),
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

async function renderPage(initialViewed: string) {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.setSystemTime(TURN_START);
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const { useChatRealtimeHandlers } = await import('@/modules/chat/hooks/useChatRealtimeHandlers');
  let listener: ((event: ServerEvent) => void) | null = null;
  const store = renderHook(() => useSessionStore());
  // The page's stream buffers, as ChatInterface owns them.
  const streamTimersRef = { current: new Map<string, number>() };
  const accumulatedStreamsRef = { current: new Map<string, string>() };

  const handlers = renderHook(({ viewed }: { viewed: string }) => useChatRealtimeHandlers({
    isActive: true,
    subscribe: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    provider: 'antigravity',
    selectedSession: { id: viewed } as ProjectSession,
    currentSessionId: viewed,
    setTokenBudget: () => {},
    pendingPermissionRequests: [],
    setPendingPermissionRequests: () => {},
    streamTimersRef,
    accumulatedStreamsRef,
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    onSessionProcessing: () => {},
    onSessionIdle: () => {},
    onSessionBackground: () => {},
    requestLatestMessages: async () => {},
    sessionStore: store.result.current,
  }), { initialProps: { viewed: initialViewed } });

  let offset = 0;
  const dispatch = (fields: Record<string, unknown>) => act(() => {
    offset += 10;
    listener?.({ sessionId: OTHER, provider: 'antigravity', timestamp: at(offset), ...fields } as unknown as ServerEvent);
  });
  const flushTimers = () => act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  /** Opens another session, cancelling the pending stream writes as ChatInterface does. */
  const view = async (sessionId: string) => {
    for (const timer of streamTimersRef.current.values()) {
      clearTimeout(timer);
    }
    streamTimersRef.current.clear();
    store.result.current.setActiveSession(sessionId);
    await act(async () => { handlers.rerender({ viewed: sessionId }); });
  };
  const readSaved = () => act(async () => {
    await store.result.current.fetchFromServer(OTHER, { limit: 20, offset: 0 });
  });
  const agentText = () => store.result.current.getMessages(OTHER)
    .filter((message) => message.role !== 'user' && (message.kind === 'text' || message.kind === 'stream_delta'))
    .map((message) => String(message.content ?? ''));

  store.result.current.setActiveSession(initialViewed);
  return { dispatch, flushTimers, view, readSaved, agentText };
}

describe('a reply streamed in a session that is not open', () => {
  it('is one row while it streams, and its saved copy retires it', async () => {
    const page = await renderPage(VIEWED);

    await page.dispatch({ kind: 'text', role: 'user', id: PROMPT_ID, content: PROMPT, isTurnPrompt: true, timestamp: at(0) });
    for (const chunk of ['The ', 'answer ', 'is ', '42.']) {
      await page.dispatch({ kind: 'stream_delta', content: chunk });
    }
    await page.flushTimers();

    assert.deepEqual(page.agentText(), [REPLY], 'one streaming row, not a row per delta');

    await page.dispatch({ kind: 'stream_end' });
    await page.dispatch({ kind: 'complete', exitCode: 0, success: true, runId: 'run-other' });
    await page.view(OTHER);
    await page.readSaved();

    assert.deepEqual(page.agentText(), [REPLY]);
  });

  it('keeps the start of a reply the user left mid-stream, and its saved copy retires it', async () => {
    const page = await renderPage(OTHER);

    await page.dispatch({ kind: 'text', role: 'user', id: PROMPT_ID, content: PROMPT, isTurnPrompt: true, timestamp: at(0) });
    await page.dispatch({ kind: 'stream_delta', content: 'The ' });
    await page.dispatch({ kind: 'stream_delta', content: 'answer ' });
    // Left before the buffer's 100 ms flush.
    await page.view(VIEWED);
    await page.dispatch({ kind: 'stream_delta', content: 'is ' });
    await page.dispatch({ kind: 'stream_delta', content: '42.' });
    await page.dispatch({ kind: 'stream_end' });
    await page.dispatch({ kind: 'complete', exitCode: 0, success: true, runId: 'run-other' });

    await page.view(OTHER);
    assert.deepEqual(page.agentText(), [REPLY], 'the whole reply, in one row');

    await page.readSaved();
    assert.deepEqual(page.agentText(), [REPLY]);
  });

  it('keeps the start of a reply when the user opens its session mid-stream', async () => {
    const page = await renderPage(VIEWED);

    await page.dispatch({ kind: 'text', role: 'user', id: PROMPT_ID, content: PROMPT, isTurnPrompt: true, timestamp: at(0) });
    await page.dispatch({ kind: 'stream_delta', content: 'The ' });
    await page.dispatch({ kind: 'stream_delta', content: 'answer ' });
    await page.view(OTHER);
    await page.dispatch({ kind: 'stream_delta', content: 'is ' });
    await page.dispatch({ kind: 'stream_delta', content: '42.' });
    await page.flushTimers();

    assert.deepEqual(page.agentText(), [REPLY]);

    await page.dispatch({ kind: 'stream_end' });
    await page.dispatch({ kind: 'complete', exitCode: 0, success: true, runId: 'run-other' });
    await page.readSaved();
    assert.deepEqual(page.agentText(), [REPLY]);
  });
});
