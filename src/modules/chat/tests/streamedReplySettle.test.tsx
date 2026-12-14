import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * Claude and Codex report a reply twice: as `stream_delta` frames while it is
 * written, and as one final row when it is done (flagged `streamed`), followed
 * by `stream_end`. The reply must be one row the whole time: the final row
 * takes the stream's place, under its own id, so the saved copy retires it by
 * id and nothing is drawn twice.
 *
 * Drives the real realtime handler into the real session store.
 */

const SESSION = 'session-streamed';
const PROMPT_ID = 'local_prompt';
const PROMPT = 'do the tests pass?';
const REPLY = 'All tests pass.';
const TURN_START = Date.parse('2026-12-14T10:00:00.000Z');
const at = (offsetMs: number) => new Date(TURN_START + offsetMs).toISOString();

const sessionMessages = vi.fn();
vi.mock('@/shared/api', () => ({
  api: { providers: { sessionMessages: (...args: unknown[]) => sessionMessages(...args) } },
}));
vi.mock('@/shared/chatDrafts', () => ({ forgetSentQueuedMessages: vi.fn() }));

const SAVED_TURN: NormalizedMessage[] = [
  { id: PROMPT_ID, kind: 'text', role: 'user', content: PROMPT, provider: 'claude', sessionId: SESSION, timestamp: at(0) },
  { id: 'reply-row', kind: 'text', role: 'assistant', content: REPLY, provider: 'claude', sessionId: SESSION, timestamp: at(900) },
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

async function renderPage(viewed: string) {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.setSystemTime(TURN_START);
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
    provider: 'claude',
    selectedSession: { id: viewed } as ProjectSession,
    currentSessionId: viewed,
    setTokenBudget: () => {},
    pendingPermissionRequests: [],
    setPendingPermissionRequests: () => {},
    streamTimerRef: { current: null as number | null },
    accumulatedStreamRef: { current: '' },
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    onSessionProcessing: () => {},
    onSessionIdle: () => {},
    onSessionBackground: () => {},
    requestLatestMessages: async () => {},
    sessionStore: store.result.current,
  }));

  let offset = 0;
  const dispatch = (fields: Record<string, unknown>) => act(() => {
    offset += 10;
    listener?.({ sessionId: SESSION, provider: 'claude', timestamp: at(offset), ...fields } as unknown as ServerEvent);
  });
  const flushTimers = () => act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  const readSaved = () => act(async () => {
    await store.result.current.fetchFromServer(SESSION, { limit: 20, offset: 0 });
  });
  const agentRows = () => store.result.current.getMessages(SESSION)
    .filter((message) => message.role !== 'user')
    .map((message) => `${message.kind}:${message.id.startsWith('__streaming') ? 'stream' : message.id}:${message.content ?? ''}`);

  store.result.current.setActiveSession(viewed);
  return { dispatch, flushTimers, readSaved, agentRows };
}

const streamReply = async (page: Awaited<ReturnType<typeof renderPage>>) => {
  await page.dispatch({ kind: 'text', role: 'user', id: PROMPT_ID, content: PROMPT, isTurnPrompt: true, timestamp: at(0) });
  await page.dispatch({ kind: 'stream_delta', content: 'All tests ' });
  await page.flushTimers();
};
const finalRow = { kind: 'text', role: 'assistant', id: 'reply-row', content: REPLY, streamed: true, model: 'claude-sonnet-4-5' };

for (const [name, viewed] of [['the open session', SESSION], ['a session that is not open', 'session-elsewhere']] as const) {
  describe(`a reply that streams and then arrives whole, in ${name}`, () => {
    it('is one row throughout, and ends as the final row itself', async () => {
      const page = await renderPage(viewed);
      await streamReply(page);
      assert.deepEqual(page.agentRows(), ['stream_delta:stream:All tests ']);

      await page.dispatch(finalRow);
      assert.deepEqual(page.agentRows(), [`text:reply-row:${REPLY}`], 'the final row takes the stream\'s place');

      await page.dispatch({ kind: 'stream_end' });
      await page.dispatch({ kind: 'complete', exitCode: 0, success: true, runId: 'run-1' });
      await page.flushTimers();
      assert.deepEqual(page.agentRows(), [`text:reply-row:${REPLY}`], 'stream_end has nothing left to turn into a second row');

      await page.readSaved();
      assert.deepEqual(page.agentRows(), [`text:reply-row:${REPLY}`], 'the saved copy retires it by id');
    });

    it('does not run the next block\'s text into the one that settled', async () => {
      const page = await renderPage(viewed);
      await streamReply(page);
      await page.dispatch(finalRow);
      await page.dispatch({ kind: 'stream_end' });
      await page.dispatch({ kind: 'tool_use', id: 'tool-1', toolId: 'tool-1', toolName: 'Bash', toolInput: { command: 'ls' } });
      await page.dispatch({ kind: 'stream_delta', content: 'Done.' });
      await page.flushTimers();

      assert.deepEqual(page.agentRows(), [`text:reply-row:${REPLY}`, 'tool_use:tool-1:', 'stream_delta:stream:Done.']);
    });
  });
}

describe('a final row for a stream too short to have been drawn', () => {
  it('is appended as the reply, once', async () => {
    const page = await renderPage(SESSION);
    await page.dispatch({ kind: 'text', role: 'user', id: PROMPT_ID, content: PROMPT, isTurnPrompt: true, timestamp: at(0) });
    await page.dispatch({ kind: 'stream_delta', content: 'All tests ' });
    // Before the stream's first flush.
    await page.dispatch(finalRow);
    await page.dispatch({ kind: 'stream_end' });
    await page.flushTimers();

    assert.deepEqual(page.agentRows(), [`text:reply-row:${REPLY}`]);
  });
});

describe('a row flagged streamed with no stream open', () => {
  it('is an ordinary row (a replayed frame, a stream this page never saw)', async () => {
    const page = await renderPage(SESSION);
    await page.dispatch({ kind: 'text', role: 'user', id: PROMPT_ID, content: PROMPT, isTurnPrompt: true, timestamp: at(0) });
    await page.dispatch(finalRow);
    await page.dispatch({ kind: 'stream_end' });

    assert.deepEqual(page.agentRows(), [`text:reply-row:${REPLY}`]);
  });
});
