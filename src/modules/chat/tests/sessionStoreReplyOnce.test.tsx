import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * Every reply the agent sends is drawn exactly once, under the prompt that
 * started its turn — live, after the transcript is re-read at the end of the
 * turn, and after later turns re-read it again.
 *
 * Most providers' live rows do not carry the id their saved copy is read back
 * with (Codex, Cursor, OpenCode and Antigravity stream or number their rows
 * differently from their history readers), so the store matches a live reply
 * to its saved copy by its text, within the turn it belongs to. The turn was
 * worked out from the rows' raw timestamps and counted the prompt twice while
 * both its optimistic echo and its saved copy were present, so the live reply
 * was taken for the next turn's and never retired. It stayed drawn next to its
 * saved copy, and once a later re-read restamped the history (Cursor and
 * Antigravity stamp it at read time) it jumped above the conversation.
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
/** Cursor and Antigravity history has no times of its own: rows are stamped 100 ms apart, ending at the read. */
let stampHistoryAtRead = false;

const at = (offsetMs: number) => new Date(SERVER_TURN_START + offsetMs).toISOString();

const historyRow = (
  id: string,
  role: 'user' | 'assistant',
  content: string,
  timestamp: string,
): NormalizedMessage => ({
  id,
  kind: 'text',
  role,
  content,
  provider: 'claude',
  sessionId: SESSION_ID,
  timestamp,
});

const historyThinking = (id: string, content: string, timestamp: string): NormalizedMessage => ({
  id,
  kind: 'thinking',
  content,
  provider: 'claude',
  sessionId: SESSION_ID,
  timestamp,
});

const historyTool = (toolId: string, timestamp: string): NormalizedMessage => ({
  id: `h-tool-${toolId}`,
  kind: 'tool_use',
  toolId,
  toolName: 'Bash',
  toolInput: { command: 'date' },
  provider: 'claude',
  sessionId: SESSION_ID,
  timestamp,
});

const EARLIER_TURN = [
  historyRow('h-u1', 'user', 'count slowly to three', at(-60_000)),
  historyRow('h-a1', 'assistant', 'one, two, three', at(-55_000)),
];
const EARLIER_LINES = ['user: count slowly to three', 'assistant: one, two, three'];

const ECHO_ID = 'local_1762682460000_once01';
const SECOND_ECHO_ID = 'local_1762682480000_once02';
const PROMPT = 'what time is it?';
const REPLY = 'It is ten past ten.';

beforeEach(() => {
  historyRows = [...EARLIER_TURN];
  stampHistoryAtRead = false;
  sessionMessages.mockReset();
  sessionMessages.mockImplementation(async () => {
    const readTime = Date.now();
    const messages = stampHistoryAtRead
      ? historyRows.map((row, index) => ({
        ...row,
        timestamp: new Date(readTime - (historyRows.length - 1 - index) * 100).toISOString(),
      }))
      : historyRows;
    return {
      ok: true,
      json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
    };
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

/** Puts the browser's clock `skewMs` ahead of (or, negative, behind) the server's at `serverOffsetMs` into the turn. */
function setBrowserClock(skewMs: number, serverOffsetMs = 0) {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.setSystemTime(SERVER_TURN_START + serverOffsetMs + skewMs);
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

  let runCount = 0;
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
  const thinking = (id: string, content: string, offsetMs: number) => dispatch({
    kind: 'thinking', id, timestamp: at(offsetMs), content,
  });
  const toolUse = (toolId: string, offsetMs: number) => dispatch({
    kind: 'tool_use', id: `tool-${toolId}`, toolId, toolName: 'Bash', toolInput: { command: 'date' }, timestamp: at(offsetMs),
  });
  const streamDelta = (content: string, offsetMs: number) => dispatch({
    kind: 'stream_delta', content, timestamp: at(offsetMs),
  });
  const flushStream = () => act(async () => { await vi.advanceTimersByTimeAsync(150); });
  /** A reply streamed in two chunks and closed, as Cursor, OpenCode and Antigravity send text. */
  const streamReply = async (content: string, offsetMs: number) => {
    const half = Math.ceil(content.length / 2);
    await streamDelta(content.slice(0, half), offsetMs);
    await streamDelta(content.slice(half), offsetMs + 100);
    await flushStream();
    await dispatch({ kind: 'stream_end' });
  };
  const complete = () => {
    runCount += 1;
    return dispatch({ kind: 'complete', exitCode: 0, success: true, runId: `run-${runCount}` });
  };
  const transcript = () => store.result.current.getMessages(SESSION_ID)
    .map((message) => `${message.role ?? message.kind}: ${message.content ?? message.toolId ?? ''}`);
  /** Live rows the store still holds that are assistant output (text, stream or thinking). */
  const liveAgentRows = () => (store.result.current.getSessionSlot(SESSION_ID)?.realtimeMessages ?? [])
    .filter((message) => (
      (message.kind === 'text' && message.role === 'assistant')
      || message.kind === 'stream_delta'
      || message.kind === 'thinking'
    ))
    .map((message) => `${message.kind}: ${message.content ?? ''}`);
  const refreshHistory = () => act(async () => {
    await store.result.current.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  });

  return {
    store, dispatch, sendFromThisTab, turnPrompt, reply, thinking, toolUse, streamDelta, streamReply,
    flushStream, complete, transcript, liveAgentRows, refreshHistory,
  };
}

const CLOCKS = [
  { name: 'ahead of', skewMs: 5_000 },
  { name: 'behind', skewMs: -5_000 },
  { name: 'level with', skewMs: 0 },
];

describe('a reply whose live id is not its saved copy\'s', () => {
  for (const clock of CLOCKS) {
    it(`is drawn once after the turn is re-read, with the browser clock ${clock.name} the server`, async () => {
      setBrowserClock(clock.skewMs);
      const view = await renderViewedSession();

      view.sendFromThisTab();
      view.turnPrompt();
      view.reply('item_1', REPLY, 1_000);
      view.complete();

      historyRows = [
        ...EARLIER_TURN,
        historyRow('h-u2', 'user', PROMPT, at(100)),
        historyRow('h-a2', 'assistant', REPLY, at(900)),
      ];
      await view.refreshHistory();

      assert.deepEqual(view.transcript(), [...EARLIER_LINES, `user: ${PROMPT}`, `assistant: ${REPLY}`]);
      assert.deepEqual(view.liveAgentRows(), [], 'the saved copy retires the live reply');

      // The next turn, and the re-read that ends it.
      vi.setSystemTime(SERVER_TURN_START + 20_000 + clock.skewMs);
      view.sendFromThisTab('and in Tokyo?', SECOND_ECHO_ID);
      view.turnPrompt({ id: SECOND_ECHO_ID, content: 'and in Tokyo?', timestamp: at(20_000) });
      view.reply('item_2', 'Ten past six in the evening.', 21_000);
      view.complete();

      historyRows = [
        ...historyRows,
        historyRow('h-u3', 'user', 'and in Tokyo?', at(20_100)),
        historyRow('h-a3', 'assistant', 'Ten past six in the evening.', at(20_900)),
      ];
      await view.refreshHistory();

      assert.deepEqual(view.transcript(), [
        ...EARLIER_LINES,
        `user: ${PROMPT}`,
        `assistant: ${REPLY}`,
        'user: and in Tokyo?',
        'assistant: Ten past six in the evening.',
      ]);
      assert.deepEqual(view.liveAgentRows(), []);
    });
  }

  it('is drawn once when the server never echoes the prompt, with the browser clock behind', async () => {
    setBrowserClock(-5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.reply('item_1', REPLY, 1_000);
    view.complete();

    historyRows = [
      ...EARLIER_TURN,
      historyRow('h-u2', 'user', PROMPT, at(100)),
      historyRow('h-a2', 'assistant', REPLY, at(900)),
    ];
    await view.refreshHistory();

    assert.deepEqual(view.transcript(), [...EARLIER_LINES, `user: ${PROMPT}`, `assistant: ${REPLY}`]);
    assert.deepEqual(view.liveAgentRows(), []);
  });

  it('is drawn once when the server never echoes the prompt, with the browser clock ahead', async () => {
    setBrowserClock(5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.reply('item_1', REPLY, 1_000);
    view.complete();

    historyRows = [
      ...EARLIER_TURN,
      historyRow('h-u2', 'user', PROMPT, at(100)),
      historyRow('h-a2', 'assistant', REPLY, at(900)),
    ];
    await view.refreshHistory();

    assert.deepEqual(view.transcript(), [...EARLIER_LINES, `user: ${PROMPT}`, `assistant: ${REPLY}`]);
    assert.deepEqual(view.liveAgentRows(), []);
  });

  it('is drawn once in a queued turn the server started', async () => {
    setBrowserClock(3_000);
    const view = await renderViewedSession();

    view.turnPrompt({ id: 'prompt_queued', content: 'queued follow-up', queuedMessageIds: ['q-1'] });
    view.reply('item_1', 'On it.', 400);
    view.complete();

    historyRows = [
      ...EARLIER_TURN,
      historyRow('h-u2', 'user', 'queued follow-up', at(100)),
      historyRow('h-a2', 'assistant', 'On it.', at(300)),
    ];
    await view.refreshHistory();

    assert.deepEqual(view.transcript(), [...EARLIER_LINES, 'user: queued follow-up', 'assistant: On it.']);
    assert.deepEqual(view.liveAgentRows(), []);
  });

  it('is drawn once when its live id is its saved copy\'s (Claude)', async () => {
    setBrowserClock(5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    view.reply('uuid-a2_text', REPLY, 1_000);
    view.complete();

    historyRows = [
      ...EARLIER_TURN,
      historyRow('uuid-u2', 'user', PROMPT, at(100)),
      historyRow('uuid-a2_text', 'assistant', REPLY, at(900)),
    ];
    await view.refreshHistory();

    assert.deepEqual(view.transcript(), [...EARLIER_LINES, `user: ${PROMPT}`, `assistant: ${REPLY}`]);
    assert.deepEqual(view.liveAgentRows(), []);
  });
});

describe('a streamed reply in a history stamped when it is read (Cursor, Antigravity)', () => {
  for (const clock of CLOCKS) {
    it(`stays once and under its prompt across later turns, with the browser clock ${clock.name} the server`, async () => {
      stampHistoryAtRead = true;
      setBrowserClock(clock.skewMs);
      const view = await renderViewedSession();

      view.sendFromThisTab();
      view.turnPrompt();
      await view.streamReply('Let me look.', 500);
      view.complete();

      vi.setSystemTime(SERVER_TURN_START + 5_000 + clock.skewMs);
      historyRows = [
        ...EARLIER_TURN,
        historyRow('cursor-u2', 'user', PROMPT, at(0)),
        historyRow('cursor-a2', 'assistant', 'Let me look.', at(0)),
      ];
      await view.refreshHistory();

      const firstTurn = [...EARLIER_LINES, `user: ${PROMPT}`, 'assistant: Let me look.'];
      assert.deepEqual(view.transcript(), firstTurn);
      assert.deepEqual(view.liveAgentRows(), []);

      vi.setSystemTime(SERVER_TURN_START + 20_000 + clock.skewMs);
      view.sendFromThisTab('and again?', SECOND_ECHO_ID);
      view.turnPrompt({ id: SECOND_ECHO_ID, content: 'and again?', timestamp: at(20_000) });
      await view.streamReply('Looked again.', 20_500);
      view.complete();

      vi.setSystemTime(SERVER_TURN_START + 25_000 + clock.skewMs);
      historyRows = [
        ...historyRows,
        historyRow('cursor-u3', 'user', 'and again?', at(0)),
        historyRow('cursor-a3', 'assistant', 'Looked again.', at(0)),
      ];
      await view.refreshHistory();

      assert.deepEqual(view.transcript(), [...firstTurn, 'user: and again?', 'assistant: Looked again.']);
      assert.deepEqual(view.liveAgentRows(), []);
    });
  }

  it('retires a reply the end-of-turn read missed once a later read has it', async () => {
    stampHistoryAtRead = true;
    setBrowserClock(5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    await view.streamReply('Let me look.', 500);
    view.complete();

    // The store had not written the reply yet.
    vi.setSystemTime(SERVER_TURN_START + 5_000);
    historyRows = [...EARLIER_TURN, historyRow('cursor-u2', 'user', PROMPT, at(0))];
    await view.refreshHistory();
    const expected = [...EARLIER_LINES, `user: ${PROMPT}`, 'assistant: Let me look.'];
    assert.deepEqual(view.transcript(), expected);

    vi.setSystemTime(SERVER_TURN_START + 30_000);
    historyRows = [...historyRows, historyRow('cursor-a2', 'assistant', 'Let me look.', at(0))];
    await view.refreshHistory();
    assert.deepEqual(view.transcript(), expected);
    assert.deepEqual(view.liveAgentRows(), []);
  });

  it('keeps a row only the live stream had under its turn across later reads', async () => {
    stampHistoryAtRead = true;
    setBrowserClock(0);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    await view.streamReply('Let me look.', 500);
    view.dispatch({ kind: 'error', id: 'err-1', content: 'rate limited', timestamp: at(900) });
    view.complete();

    vi.setSystemTime(SERVER_TURN_START + 5_000);
    historyRows = [
      ...EARLIER_TURN,
      historyRow('cursor-u2', 'user', PROMPT, at(0)),
      historyRow('cursor-a2', 'assistant', 'Let me look.', at(0)),
    ];
    await view.refreshHistory();
    const expected = [...EARLIER_LINES, `user: ${PROMPT}`, 'assistant: Let me look.', 'error: rate limited'];
    assert.deepEqual(view.transcript(), expected);

    vi.setSystemTime(SERVER_TURN_START + 30_000);
    await view.refreshHistory();
    assert.deepEqual(view.transcript(), expected);
  });

  it('draws a thought and the reply after it once each (Antigravity)', async () => {
    stampHistoryAtRead = true;
    setBrowserClock(5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    view.thinking('agy_live01_thinking_1', 'Reading the clock.', 300);
    await view.streamReply('Let me look.', 500);
    view.complete();

    vi.setSystemTime(SERVER_TURN_START + 5_000);
    historyRows = [
      ...EARLIER_TURN,
      historyRow('agy_s_user_3', 'user', PROMPT, at(0)),
      historyThinking('agy_s_thinking_4', 'Reading the clock.', at(0)),
      historyRow('agy_s_text_5', 'assistant', 'Let me look.', at(0)),
    ];
    await view.refreshHistory();

    const expected = [...EARLIER_LINES, `user: ${PROMPT}`, 'thinking: Reading the clock.', 'assistant: Let me look.'];
    assert.deepEqual(view.transcript(), expected);
    assert.deepEqual(view.liveAgentRows(), []);

    // The next re-read stamps everything again.
    vi.setSystemTime(SERVER_TURN_START + 9_000);
    await view.refreshHistory();
    assert.deepEqual(view.transcript(), expected);
  });
});

describe('a transcript re-read while the reply is still coming', () => {
  it('keeps the streaming reply once, under its prompt, and once more after the turn', async () => {
    setBrowserClock(5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    await view.streamDelta('Checking ', 500);
    await view.flushStream();

    historyRows = [...EARLIER_TURN, historyRow('h-u2', 'user', PROMPT, at(100))];
    await view.refreshHistory();
    assert.deepEqual(view.transcript(), [...EARLIER_LINES, `user: ${PROMPT}`, 'stream_delta: Checking ']);

    await view.streamDelta('the clock.', 600);
    await view.flushStream();
    await view.dispatch({ kind: 'stream_end' });
    view.complete();

    historyRows = [...historyRows, historyRow('h-a2', 'assistant', 'Checking the clock.', at(900))];
    await view.refreshHistory();

    assert.deepEqual(view.transcript(), [...EARLIER_LINES, `user: ${PROMPT}`, 'assistant: Checking the clock.']);
    assert.deepEqual(view.liveAgentRows(), []);
  });

  it('keeps the streaming reply under its prompt when the read stamps the history (Cursor)', async () => {
    stampHistoryAtRead = true;
    setBrowserClock(5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    await view.streamDelta('Checking ', 500);
    await view.flushStream();

    vi.setSystemTime(SERVER_TURN_START + 5_000);
    historyRows = [...EARLIER_TURN, historyRow('cursor-u2', 'user', PROMPT, at(0))];
    await view.refreshHistory();
    assert.deepEqual(view.transcript(), [...EARLIER_LINES, `user: ${PROMPT}`, 'stream_delta: Checking ']);

    // More of the same stream, after the read.
    await view.streamDelta('the clock.', 600);
    await view.flushStream();
    assert.deepEqual(view.transcript(), [...EARLIER_LINES, `user: ${PROMPT}`, 'stream_delta: Checking the clock.']);

    await view.dispatch({ kind: 'stream_end' });
    view.complete();
    vi.setSystemTime(SERVER_TURN_START + 9_000);
    historyRows = [...historyRows, historyRow('cursor-a2', 'assistant', 'Checking the clock.', at(0))];
    await view.refreshHistory();
    assert.deepEqual(view.transcript(), [...EARLIER_LINES, `user: ${PROMPT}`, 'assistant: Checking the clock.']);
    assert.deepEqual(view.liveAgentRows(), []);
  });

  it('retires a first reply already saved while the second streams', async () => {
    setBrowserClock(5_000);
    const view = await renderViewedSession();

    view.sendFromThisTab();
    view.turnPrompt();
    view.reply('item_1', 'First, the clock.', 1_000);
    view.toolUse('t1', 1_500);
    await view.streamDelta('It is ', 2_000);
    await view.flushStream();

    historyRows = [
      ...EARLIER_TURN,
      historyRow('h-u2', 'user', PROMPT, at(100)),
      historyRow('h-a2', 'assistant', 'First, the clock.', at(900)),
      historyTool('t1', at(1_400)),
    ];
    await view.refreshHistory();

    assert.deepEqual(view.transcript(), [
      ...EARLIER_LINES,
      `user: ${PROMPT}`,
      'assistant: First, the clock.',
      'tool_use: t1',
      'stream_delta: It is ',
    ]);
    assert.deepEqual(view.liveAgentRows(), ['stream_delta: It is ']);

    await view.streamDelta('ten.', 2_100);
    await view.flushStream();
    await view.dispatch({ kind: 'stream_end' });
    view.complete();

    historyRows = [...historyRows, historyRow('h-a3', 'assistant', 'It is ten.', at(2_500))];
    await view.refreshHistory();

    assert.deepEqual(view.transcript(), [
      ...EARLIER_LINES,
      `user: ${PROMPT}`,
      'assistant: First, the clock.',
      'tool_use: t1',
      'assistant: It is ten.',
    ]);
    assert.deepEqual(view.liveAgentRows(), []);
  });
});

describe('the same reply text in two turns', () => {
  const RUN_TURN = [
    historyRow('h-u1', 'user', 'run the tests', at(-60_000)),
    historyRow('h-a1', 'assistant', 'Done.', at(-55_000)),
  ];
  const RUN_LINES = ['user: run the tests', 'assistant: Done.'];

  for (const clock of CLOCKS) {
    it(`keeps this turn's reply until its own copy is saved, with the browser clock ${clock.name} the server`, async () => {
      historyRows = [...RUN_TURN];
      setBrowserClock(clock.skewMs);
      const view = await renderViewedSession();

      view.sendFromThisTab('run them again');
      view.turnPrompt({ content: 'run them again' });
      view.reply('item_2', 'Done.', 1_000);

      // Read before anything of this turn was saved.
      await view.refreshHistory();
      assert.deepEqual(view.transcript(), [...RUN_LINES, 'user: run them again', 'assistant: Done.']);

      // Read once the prompt, but not the reply, was saved.
      historyRows = [...RUN_TURN, historyRow('h-u2', 'user', 'run them again', at(100))];
      await view.refreshHistory();
      assert.deepEqual(view.transcript(), [...RUN_LINES, 'user: run them again', 'assistant: Done.']);
      assert.deepEqual(view.liveAgentRows(), ['text: Done.']);

      view.complete();
      historyRows = [...historyRows, historyRow('h-a2', 'assistant', 'Done.', at(900))];
      await view.refreshHistory();
      assert.deepEqual(view.transcript(), [...RUN_LINES, 'user: run them again', 'assistant: Done.']);
      assert.deepEqual(view.liveAgentRows(), []);
    });
  }
});
