import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';

import type { ProjectSession, ServerEvent } from '@/shared/types';

/**
 * A socket keeps watching the runs it started in sessions it has since left,
 * so the page gets their events while another session is open. Each event
 * names its session; nothing of one session may land in another — which is
 * what happened to text streamed as `stream_delta` (Antigravity, OpenCode):
 * one stream buffer was shared by every session, so another project's reply
 * streamed into the open chat.
 *
 * Drives the real realtime handler into the real session store.
 */

vi.mock('@/shared/api', () => ({
  api: { providers: { sessionMessages: vi.fn() } },
}));

const VIEWED = 'session-b';
const OTHER = 'session-a';

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

let seq = 0;
const frame = (sessionId: string | undefined, fields: Record<string, unknown>): ServerEvent => ({
  id: `f-${++seq}`,
  provider: 'antigravity',
  timestamp: new Date().toISOString(),
  ...(sessionId ? { sessionId } : {}),
  ...fields,
} as unknown as ServerEvent);

async function renderViewing(sessionId: string) {
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const { useChatRealtimeHandlers } = await import('@/modules/chat/hooks/useChatRealtimeHandlers');
  let listener: ((event: ServerEvent) => void) | null = null;
  const store = renderHook(() => useSessionStore());

  renderHook(() => useChatRealtimeHandlers({
    isActive: true,
    subscribe: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    provider: 'antigravity',
    selectedSession: { id: sessionId } as ProjectSession,
    currentSessionId: sessionId,
    setTokenBudget: () => {},
    pendingPermissionRequests: [],
    setPendingPermissionRequests: () => {},
    streamTimersRef: { current: new Map() },
    accumulatedStreamsRef: { current: new Map() },
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    onSessionProcessing: () => {},
    onSessionIdle: () => {},
    onSessionBackground: () => {},
    requestLatestMessages: async () => {},
    sessionStore: store.result.current,
  }));

  const dispatch = (event: ServerEvent) => act(() => { listener?.(event); });
  const text = (id: string) => store.result.current.getMessages(id)
    .filter((message) => message.kind === 'text' || message.kind === 'stream_delta' || message.kind === 'error')
    .map((message) => String(message.content ?? ''))
    .join('|');
  return { dispatch, text };
}

describe('events of a session other than the open one', () => {
  it('never reach the open session, while it streams a reply of its own', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = await renderViewing(VIEWED);

    view.dispatch(frame(VIEWED, { kind: 'stream_delta', content: 'Hello ' }));
    view.dispatch(frame(OTHER, { kind: 'stream_delta', content: 'OTHER-PROJECT ' }));
    view.dispatch(frame(VIEWED, { kind: 'stream_delta', content: 'there' }));
    view.dispatch(frame(OTHER, { kind: 'stream_delta', content: 'reply' }));
    await act(async () => { vi.advanceTimersByTime(150); });
    // Another session's stream ending, or its run completing, mid-stream here.
    view.dispatch(frame(OTHER, { kind: 'stream_end' }));
    view.dispatch(frame(OTHER, { kind: 'complete', exitCode: 0, runId: 'run-other' }));
    view.dispatch(frame(VIEWED, { kind: 'stream_delta', content: '!' }));
    view.dispatch(frame(VIEWED, { kind: 'stream_end' }));

    assert.equal(view.text(VIEWED), 'Hello there!');
    assert.ok(!view.text(VIEWED).includes('OTHER'));
    assert.ok(view.text(OTHER).includes('OTHER-PROJECT'));
  });

  it('a transcript event naming no session is not shown in the open one', async () => {
    const view = await renderViewing(VIEWED);

    view.dispatch(frame(undefined, { kind: 'text', role: 'assistant', content: 'from nowhere' }));
    view.dispatch(frame(undefined, { kind: 'error', content: 'nowhere failed' }));

    assert.equal(view.text(VIEWED), '');
  });
});
