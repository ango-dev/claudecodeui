import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';

import type { ProjectSession, ServerEvent } from '@/shared/types';

/**
 * The `lastSeq` a page sends on `chat.subscribe` must belong to the session's
 * current run, and a run replayed to the page must not show twice.
 *
 * A server may number each run's events from 1 again. The page kept the
 * highest `seq` it had ever seen for the session, so after a long run a
 * re-subscribe during a shorter later one asked only for events past the
 * earlier run's end, and was replayed nothing. And a replay of events the
 * page already had (a server replaying the run from its start, or two
 * subscribes in a row) was stored a second time.
 *
 * Drives the real realtime handler into the real session store.
 */

const SESSION_ID = 'session-seq';

vi.mock('@/shared/api', () => ({
  api: { providers: { sessionMessages: vi.fn() } },
}));
vi.mock('@/shared/chatDrafts', () => ({ forgetSentQueuedMessages: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

async function renderPage() {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const { useChatRealtimeHandlers } = await import('@/modules/chat/hooks/useChatRealtimeHandlers');
  let listener: ((event: ServerEvent) => void) | null = null;
  const store = renderHook(() => useSessionStore());
  store.result.current.setActiveSession(SESSION_ID);
  const lastSeqRef = { current: new Map<string, number>() };

  renderHook(() => useChatRealtimeHandlers({
    isActive: true,
    subscribe: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    provider: 'claude',
    selectedSession: { id: SESSION_ID } as ProjectSession,
    currentSessionId: SESSION_ID,
    setTokenBudget: () => {},
    pendingPermissionRequests: [],
    setPendingPermissionRequests: () => {},
    streamTimersRef: { current: new Map() },
    accumulatedStreamsRef: { current: new Map() },
    lastSeqRef,
    statusCheckSentAtRef: { current: new Map() },
    onSessionProcessing: () => {},
    onSessionIdle: () => {},
    onSessionBackground: () => {},
    requestLatestMessages: async () => {},
    sessionStore: store.result.current,
  }));

  const dispatch = (fields: Record<string, unknown>) => act(() => {
    listener?.({
      sessionId: SESSION_ID,
      provider: 'claude',
      timestamp: '2026-12-10T10:00:00.000Z',
      ...fields,
    } as unknown as ServerEvent);
  });
  const flushStream = () => act(async () => { await vi.advanceTimersByTimeAsync(150); });
  const lastSeq = () => lastSeqRef.current.get(SESSION_ID) ?? 0;
  const rows = () => store.result.current.getMessages(SESSION_ID)
    .map((message) => `${message.role ?? message.kind}: ${message.content ?? ''}`);
  return { dispatch, flushStream, lastSeq, rows };
}

const turnPrompt = (id: string, seq: number) => ({
  kind: 'text', role: 'user', id, content: `prompt ${id}`, isTurnPrompt: true, seq,
});

describe('the lastSeq a page subscribes with', () => {
  it('starts again when a run ends, so it never comes from an earlier, longer run', async () => {
    const page = await renderPage();

    await page.dispatch(turnPrompt('p1', 1));
    for (let seq = 2; seq <= 40; seq++) {
      await page.dispatch({ kind: 'thinking', id: `t-${seq}`, content: `step ${seq}`, seq });
    }
    await page.dispatch({ kind: 'complete', exitCode: 0, success: true, runId: 'run-1', seq: 41 });

    assert.equal(page.lastSeq(), 0, 'no run is going on: nothing of the next one has been seen');

    // The next run, numbered from 1 again.
    await page.dispatch(turnPrompt('p2', 1));
    await page.dispatch({ kind: 'thinking', id: 'run2-t2', content: 'second run', seq: 2 });

    assert.equal(page.lastSeq(), 2);
  });

  it('follows a new run numbered from 1 even when the end of the previous one was missed', async () => {
    const page = await renderPage();

    await page.dispatch(turnPrompt('p1', 1));
    await page.dispatch({ kind: 'thinking', id: 'r1', content: 'first run', seq: 30 });
    // The socket dropped before run 1's `complete`; run 2 starts from 1.
    await page.dispatch(turnPrompt('p2', 1));
    await page.dispatch({ kind: 'thinking', id: 'r2', content: 'second run', seq: 2 });

    assert.equal(page.lastSeq(), 2);
    assert.ok(page.rows().includes('thinking: second run'), 'the new run is shown, not taken for a replay');
  });
});

describe('a run replayed to the page', () => {
  it('is not stored a second time', async () => {
    const page = await renderPage();
    const run = [
      turnPrompt('p1', 1),
      { kind: 'text', role: 'assistant', id: 'a-1', content: 'Looking.', seq: 2 },
      { kind: 'stream_delta', content: 'Hel', seq: 3 },
      { kind: 'stream_delta', content: 'lo', seq: 4 },
    ];

    for (const frame of run) await page.dispatch(frame);
    await page.flushStream();
    // A re-subscribe: the server replays the run from its start.
    for (const frame of run) await page.dispatch(frame);
    await page.dispatch({ kind: 'stream_delta', content: '!', seq: 5 });
    await page.flushStream();

    assert.deepEqual(page.rows(), [
      'user: prompt p1',
      'assistant: Looking.',
      'stream_delta: Hello!',
    ]);
    assert.equal(page.lastSeq(), 5);
  });
});
