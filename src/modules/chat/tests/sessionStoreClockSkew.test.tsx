import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * A prompt and the reply to it are stamped by different clocks: the optimistic
 * echo by the browser, the turn-prompt row and every live frame by the server,
 * and the persisted transcript by the provider (sometimes synthetically). A
 * phone whose clock runs a few seconds ahead of the server used to see the
 * agent's first message drawn above the prompt that started it.
 *
 * Whatever the clocks say, nothing the agent produces in reply may sort above
 * the user message that started the turn, and the prompt may not sort below
 * its own replies once the transcript is re-read.
 *
 * These drive the real realtime handler into the real session store.
 */

const SESSION_ID = 'session-1';
/** The server's clock when the turn starts. */
const SERVER_TURN_START = Date.parse('2026-11-09T10:01:00.000Z');

const sessionMessages = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

vi.mock('@/shared/chatDrafts', () => ({ forgetSentQueuedMessages: vi.fn() }));

let historyRows: NormalizedMessage[] = [];

const at = (offsetMs: number) => new Date(SERVER_TURN_START + offsetMs).toISOString();

const historyRow = (
  id: string,
  role: 'user' | 'assistant',
  content: string,
  timestamp: string | undefined,
): NormalizedMessage => ({
  id,
  kind: 'text',
  role,
  content,
  provider: 'claude',
  sessionId: SESSION_ID,
  timestamp: timestamp as string,
});

const EARLIER_TURN = [
  historyRow('h-u1', 'user', 'count slowly to three', at(-60_000)),
  historyRow('h-a1', 'assistant', 'one, two, three', at(-55_000)),
];

const ECHO_ID = 'local_1762682460000_skew01';
const PROMPT = 'what time is it?';

beforeEach(() => {
  historyRows = [...EARLIER_TURN];
  sessionMessages.mockReset();
  sessionMessages.mockImplementation(async () => ({
    ok: true,
    json: async () => ({ data: { messages: historyRows, total: historyRows.length, hasMore: false } }),
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

/** Puts the browser's clock `skewMs` ahead of (or, negative, behind) the server's. */
function setBrowserClock(skewMs: number) {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.setSystemTime(SERVER_TURN_START + skewMs);
}

async function renderViewedSession() {
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const { useChatRealtimeHandlers } = await import('@/modules/chat/hooks/useChatRealtimeHandlers');

  let listener: ((event: ServerEvent) => void) | null = null;

  const store = renderHook(() => useSessionStore());
  await act(async () => {
    await store.result.current.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  });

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
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    onSessionProcessing: () => {},
    onSessionIdle: () => {},
    onSessionBackground: () => {},
    requestLatestMessages: async () => {},
    sessionStore: store.result.current,
  }));

  const dispatch = (event: Record<string, unknown>) => act(() => {
    listener?.({ sessionId: SESSION_ID, provider: 'claude', ...event } as unknown as ServerEvent);
  });
  /** The composer's optimistic echo, stamped by the browser's clock. */
  const sendFromThisTab = (content = PROMPT, id = ECHO_ID) => act(() => {
    store.result.current.appendRealtime(SESSION_ID, {
      id, kind: 'text', role: 'user', content, provider: 'claude',
      sessionId: SESSION_ID, timestamp: new Date().toISOString(),
    });
  });
  /** The run's opening event, stamped by the server's clock. */
  const turnPrompt = (fields: Record<string, unknown> = {}) => dispatch({
    kind: 'text', role: 'user', id: ECHO_ID, timestamp: at(0), content: PROMPT, isTurnPrompt: true, ...fields,
  });
  const reply = (id: string, content: string, offsetMs: number) => dispatch({
    kind: 'text', role: 'assistant', id, timestamp: at(offsetMs), content,
  });
  const toolUse = (toolId: string, offsetMs: number) => dispatch({
    kind: 'tool_use', id: `tool-${toolId}`, toolId, toolName: 'Bash', toolInput: { command: 'date' }, timestamp: at(offsetMs),
  });
  const streamDelta = (content: string, offsetMs: number) => dispatch({
    kind: 'stream_delta', content, timestamp: at(offsetMs),
  });
  const flushStream = () => act(async () => { await vi.advanceTimersByTimeAsync(150); });
  const transcript = () => store.result.current.getMessages(SESSION_ID)
    .map((message) => `${message.role ?? message.kind}: ${message.content ?? message.toolId ?? ''}`);
  const refreshHistory = () => act(async () => {
    await store.result.current.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  });

  return { store, dispatch, sendFromThisTab, turnPrompt, reply, toolUse, streamDelta, flushStream, transcript, refreshHistory };
}

const EARLIER_LINES = ['user: count slowly to three', 'assistant: one, two, three'];

describe('a browser clock ahead of the server', () => {
  it('keeps the first reply under the prompt that started the turn', async () => {
    setBrowserClock(5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    view.reply('live-a1', 'It is ten past ten.', 1_000);

    assert.deepEqual(view.transcript(), [
      ...EARLIER_LINES,
      `user: ${PROMPT}`,
      'assistant: It is ten past ten.',
    ]);
  });

  it('keeps the reply under the prompt even when no turn-prompt echo arrives', async () => {
    setBrowserClock(5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.reply('live-a1', 'It is ten past ten.', 1_000);
    view.toolUse('t1', 2_000);

    assert.deepEqual(view.transcript(), [
      ...EARLIER_LINES,
      `user: ${PROMPT}`,
      'assistant: It is ten past ten.',
      'tool_use: t1',
    ]);
  });

  it('keeps a streamed reply above the tool call the server sent after it', async () => {
    setBrowserClock(5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    view.streamDelta('Let me ', 500);
    view.streamDelta('check.', 600);
    await view.flushStream();
    view.dispatch({ kind: 'stream_end' });
    view.toolUse('t1', 2_000);

    assert.deepEqual(view.transcript(), [
      ...EARLIER_LINES,
      `user: ${PROMPT}`,
      'assistant: Let me check.',
      'tool_use: t1',
    ]);
  });

  it('leaves one prompt, above its reply, once the transcript is re-read', async () => {
    // Further ahead than the window the echo is matched to its persisted copy in.
    setBrowserClock(15_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    view.reply('live-a1', 'It is ten past ten.', 1_000);
    view.dispatch({ kind: 'complete', exitCode: 0, success: true });

    historyRows = [
      ...EARLIER_TURN,
      historyRow('h-u2', 'user', PROMPT, at(200)),
      historyRow('h-a2', 'assistant', 'It is ten past ten.', at(1_500)),
    ];
    await view.refreshHistory();

    assert.deepEqual(view.transcript(), [
      ...EARLIER_LINES,
      `user: ${PROMPT}`,
      'assistant: It is ten past ten.',
    ]);
  });
});

describe('a browser clock behind the server', () => {
  it('keeps the streaming reply under the prompt', async () => {
    setBrowserClock(-5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    view.streamDelta('It is ', 500);
    await view.flushStream();

    assert.deepEqual(view.transcript().slice(-2), [`user: ${PROMPT}`, 'stream_delta: It is ']);
  });

  it('keeps a later prompt below the previous turn\'s live replies', async () => {
    setBrowserClock(-5_000);
    const view = await renderViewedSession();

    // A turn the server started (no echo of ours), still live.
    view.turnPrompt({ id: 'prompt_first', content: 'first' });
    view.reply('live-a1', 'first answer', 1_000);
    // Typed a moment later, by a clock five seconds behind.
    vi.setSystemTime(SERVER_TURN_START - 5_000 + 2_000);
    view.sendFromThisTab('second');

    assert.deepEqual(view.transcript().slice(-3), ['user: first', 'assistant: first answer', 'user: second']);
  });
});

describe('a transcript re-read while the turn is running', () => {
  it('keeps live replies under a persisted prompt stamped after them', async () => {
    // A provider whose transcript stamps rows by its own clock (or at read
    // time, as replayed histories do) puts the prompt after the live replies.
    setBrowserClock(0);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    view.reply('live-a1', 'Checking the clock.', 1_000);
    view.toolUse('t1', 2_000);

    historyRows = [...EARLIER_TURN, historyRow('h-u2', 'user', PROMPT, at(30_000))];
    await view.refreshHistory();

    const expected = [
      ...EARLIER_LINES,
      `user: ${PROMPT}`,
      'assistant: Checking the clock.',
      'tool_use: t1',
    ];
    assert.deepEqual(view.transcript(), expected);

    // A second re-read no longer has the echo the first one retired to go by.
    await view.refreshHistory();
    assert.deepEqual(view.transcript(), expected);

    // Frames that keep arriving stay with the turn too.
    view.reply('live-a2', 'Ten past ten.', 3_000);
    assert.deepEqual(view.transcript(), [...expected, 'assistant: Ten past ten.']);
  });

  it('keeps a reply stamped in the same millisecond as the persisted prompt under it', async () => {
    setBrowserClock(0);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    view.reply('live-a1', 'Checking the clock.', 1_000);

    historyRows = [...EARLIER_TURN, historyRow('h-u2', 'user', PROMPT, at(1_000))];
    await view.refreshHistory();

    assert.deepEqual(view.transcript().slice(-2), [`user: ${PROMPT}`, 'assistant: Checking the clock.']);
  });

  it('keeps a queued turn the server started under the previous turn', async () => {
    setBrowserClock(3_000);
    const view = await renderViewedSession();

    view.turnPrompt({ id: 'prompt_queued', content: 'queued follow-up', queuedMessageIds: ['q-1'] });
    view.reply('live-a1', 'On it.', 400);

    // The previous run's `complete` re-reads the transcript mid-way through this one.
    await view.refreshHistory();

    assert.deepEqual(view.transcript(), [...EARLIER_LINES, 'user: queued follow-up', 'assistant: On it.']);
  });
});

describe('history rows without a usable timestamp', () => {
  it('keep their place in the transcript while live rows are present', async () => {
    historyRows = [
      historyRow('h-u1', 'user', 'count slowly to three', at(-60_000)),
      historyRow('h-a1', 'assistant', 'one, two, three', undefined),
    ];
    setBrowserClock(0);
    const view = await renderViewedSession();
    assert.deepEqual(view.transcript(), EARLIER_LINES);

    view.sendFromThisTab();
    assert.deepEqual(view.transcript(), [...EARLIER_LINES, `user: ${PROMPT}`]);
  });
});
