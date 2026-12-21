import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * Codex app-server turns as the page received them in an end-to-end run
 * against a real signed-in Codex (session id, provider and status frames left
 * off). The app-server reports a command when it starts and again when it
 * ends, under the same item id, and then its output as a `tool_result` — for
 * a long command, the output twice. Each frame was stored as one more row, so
 * every command was drawn as "Bash ×3" while it ran; and since the history
 * reads the same command back under the rollout's call id, the live rows were
 * never retired by the saved copy either, and stayed drawn beside it until a
 * reload. The same held for a plan: one `ExitPlanMode` live, one read back.
 *
 * These drive the real realtime handler into the real session store, with the
 * history shaped as the Codex rollout reader returns it.
 */

const SESSION_ID = '8beeffb9-2c00-44a9-a142-2d27d1407750';

const sessionMessages = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

vi.mock('@/shared/chatDrafts', () => ({ forgetSentQueuedMessages: vi.fn() }));

const DENY_PROMPT = 'Run the shell command `touch codex1.txt` and nothing else.';
const DENY_REPLY = 'The command was rejected, so `codex1.txt` was not created.';
const PLAN_PROMPT = 'Plan how to create cx-plan.txt containing hi. Keep the plan to one line.';
const PLAN = 'Create `cx-plan.txt` in the workspace with the single line `hi`.';
const PYTHON_PROMPT = 'Run this shell command and then reply with the word finished: python3 -c "print(sum(i*i for i in range(4*10**8)) % 7)"';
const PYTHON_COMMAND = 'python3 -c "print(sum(i*i for i in range(4*10**8)) % 7)"';
const STEER = 'Also run `touch cx-steer.txt` after that.';

type Frame = [number, Record<string, unknown>];

const DENY_TURN: Frame[] = [
  [1797234049318, { kind: 'text', role: 'user', id: 'local_1797234049288_v3l1i9', timestamp: '2026-12-14T07:40:49.291Z', content: DENY_PROMPT, isTurnPrompt: true, seq: 20 }],
  [1797234053676, { id: 'exec-057d9b2b-8afa-46f6-925f-4e5de2916f40', timestamp: '2026-12-14T07:40:53.675Z', kind: 'tool_use', toolName: 'Bash', toolInput: { command: 'touch codex1.txt' }, toolId: 'exec-057d9b2b-8afa-46f6-925f-4e5de2916f40', status: 'in_progress', seq: 22 }],
  [1797234058438, { id: 'exec-057d9b2b-8afa-46f6-925f-4e5de2916f40', timestamp: '2026-12-14T07:40:58.435Z', kind: 'tool_use', toolName: 'Bash', toolInput: { command: 'touch codex1.txt' }, toolId: 'exec-057d9b2b-8afa-46f6-925f-4e5de2916f40', status: 'failed', seq: 25 }],
  [1797234058443, { id: 'exec-057d9b2b-8afa-46f6-925f-4e5de2916f40_result', timestamp: '2026-12-14T07:40:58.435Z', kind: 'tool_result', toolId: 'exec-057d9b2b-8afa-46f6-925f-4e5de2916f40', content: 'The command was declined.', isError: true, seq: 26 }],
  [1797234060109, { id: 'msg_0261a94dbe6c4e51016b1f9d8bbee887d1af4382e46bd42e3f', timestamp: '2026-12-14T07:41:00.108Z', kind: 'text', role: 'assistant', content: DENY_REPLY, streamed: true, seq: 31 }],
  [1797234060111, { kind: 'stream_end', id: 'stream_end_547ff69f-2fb2-4c7b-9d69-3fa8152eef9f', timestamp: '2026-12-14T07:41:00.108Z', seq: 32 }],
  [1797234060135, { kind: 'complete', exitCode: 0, success: true, aborted: false, id: 'complete_61e65251-49e9-4d5c-bfdd-61b2c4fb4767', timestamp: '2026-12-14T07:41:00.128Z', seq: 34, runId: '1c83df88-0f0c-4e78-ae14-9ce5ede5fb2b' }],
];

const PLAN_TURN: Frame[] = [
  [1797234195680, { kind: 'text', role: 'user', id: 'local_1797234195661_6f8sac', timestamp: '2026-12-14T07:43:15.662Z', content: PLAN_PROMPT, isTurnPrompt: true, seq: 94 }],
  [1797234198902, { id: '01a27381-8487-79e1-a395-22d4d7f46d64', timestamp: '2026-12-14T07:43:18.900Z', kind: 'tool_use', toolName: 'ExitPlanMode', toolInput: { plan: PLAN }, toolId: '01a27381-8487-79e1-a395-22d4d7f46d64', seq: 95 }],
  [1797234198921, { kind: 'complete', exitCode: 0, success: true, aborted: false, id: 'complete_c7e07c8f-8621-478e-9f6f-8de123a00a1b', timestamp: '2026-12-14T07:43:18.910Z', seq: 97, runId: '1622387b-8956-4735-9bfe-7eaacbd902d4' }],
];

const PYTHON_TURN: Frame[] = [
  [1797234244129, { kind: 'text', role: 'user', id: 'local_1797234244100_gcxgyk', timestamp: '2026-12-14T07:44:04.102Z', content: PYTHON_PROMPT, isTurnPrompt: true, seq: 107 }],
  [1797234249641, { id: 'exec-a57d8219-d7ba-441f-8453-0697d8a16fbc', timestamp: '2026-12-14T07:44:09.639Z', kind: 'tool_use', toolName: 'Bash', toolInput: { command: PYTHON_COMMAND }, toolId: 'exec-a57d8219-d7ba-441f-8453-0697d8a16fbc', status: 'in_progress', seq: 109 }],
  [1797234251379, { id: 'de2c353a-d08e-4cbe-b7b5-47bcb72b4ea3', kind: 'text', role: 'user', content: STEER, timestamp: '2026-12-14T07:44:11.365Z', seq: 111 }],
  [1797234271815, { id: 'exec-a57d8219-d7ba-441f-8453-0697d8a16fbc', timestamp: '2026-12-14T07:44:31.814Z', kind: 'tool_use', toolName: 'Bash', toolInput: { command: PYTHON_COMMAND }, toolId: 'exec-a57d8219-d7ba-441f-8453-0697d8a16fbc', status: 'in_progress', seq: 113 }],
  [1797234271821, { id: 'exec-a57d8219-d7ba-441f-8453-0697d8a16fbc_result', timestamp: '2026-12-14T07:44:31.814Z', kind: 'tool_result', toolId: 'exec-a57d8219-d7ba-441f-8453-0697d8a16fbc', content: '0\n', isError: false, seq: 114 }],
  [1797234271829, { id: 'exec-a57d8219-d7ba-441f-8453-0697d8a16fbc', timestamp: '2026-12-14T07:44:31.823Z', kind: 'tool_use', toolName: 'Bash', toolInput: { command: PYTHON_COMMAND }, toolId: 'exec-a57d8219-d7ba-441f-8453-0697d8a16fbc', status: 'completed', seq: 115 }],
  [1797234271834, { id: 'exec-a57d8219-d7ba-441f-8453-0697d8a16fbc_result', timestamp: '2026-12-14T07:44:31.823Z', kind: 'tool_result', toolId: 'exec-a57d8219-d7ba-441f-8453-0697d8a16fbc', content: '0\n', isError: false, seq: 116 }],
  [1797234275366, { id: 'exec-7ac95a5c-593e-4411-9b18-b05430cadb8d', timestamp: '2026-12-14T07:44:35.365Z', kind: 'tool_use', toolName: 'Bash', toolInput: { command: 'touch cx-steer.txt' }, toolId: 'exec-7ac95a5c-593e-4411-9b18-b05430cadb8d', status: 'in_progress', seq: 118 }],
  [1797234275369, { id: 'exec-7ac95a5c-593e-4411-9b18-b05430cadb8d', timestamp: '2026-12-14T07:44:35.366Z', kind: 'tool_use', toolName: 'Bash', toolInput: { command: 'touch cx-steer.txt' }, toolId: 'exec-7ac95a5c-593e-4411-9b18-b05430cadb8d', status: 'completed', seq: 119 }],
  [1797234275373, { id: 'exec-7ac95a5c-593e-4411-9b18-b05430cadb8d_result', timestamp: '2026-12-14T07:44:35.366Z', kind: 'tool_result', toolId: 'exec-7ac95a5c-593e-4411-9b18-b05430cadb8d', content: '', isError: false, seq: 120 }],
  [1797234276469, { id: 'msg_0c89fbf29e06e409016b1f9e64655487d193283ce31655d825', timestamp: '2026-12-14T07:44:36.467Z', kind: 'text', role: 'assistant', content: 'finished', streamed: true, seq: 123 }],
  [1797234276474, { kind: 'stream_end', id: 'stream_end_b0b2048f-1fa8-4ede-92a0-131513ac6183', timestamp: '2026-12-14T07:44:36.467Z', seq: 124 }],
  [1797234276500, { kind: 'complete', exitCode: 0, success: true, aborted: false, id: 'complete_python', timestamp: '2026-12-14T07:44:36.480Z', seq: 125, runId: 'run-python' }],
];

const row = (fields: Record<string, unknown>, at: string): NormalizedMessage => (
  { sessionId: SESSION_ID, provider: 'codex', timestamp: at, ...fields } as NormalizedMessage
);

/** The rollout read back: the call ids of the rollout, arguments as JSON text, results as rows of their own. */
const DENY_HISTORY: NormalizedMessage[] = [
  row({ id: 'codex_u1', kind: 'text', role: 'user', content: DENY_PROMPT }, '2026-12-14T07:40:49.400Z'),
  row({ id: 'codex_t1', kind: 'tool_use', toolName: 'Bash', toolInput: '{"command":"touch codex1.txt"}', toolId: 'call_deny1' }, '2026-12-14T07:40:53.600Z'),
  row({ id: 'codex_r1', kind: 'tool_result', toolId: 'call_deny1', content: 'The command was declined.', isError: true }, '2026-12-14T07:40:58.400Z'),
  row({ id: 'msg_0261a94dbe6c4e51016b1f9d8bbee887d1af4382e46bd42e3f', kind: 'text', role: 'assistant', content: DENY_REPLY }, '2026-12-14T07:41:00.100Z'),
];
const PLAN_HISTORY: NormalizedMessage[] = [
  row({ id: 'codex_u2', kind: 'text', role: 'user', content: PLAN_PROMPT }, '2026-12-14T07:43:15.700Z'),
  row({ id: 'codex_p2', kind: 'tool_use', toolName: 'ExitPlanMode', toolInput: JSON.stringify({ plan: PLAN }), toolId: 'msg_plan_item' }, '2026-12-14T07:43:18.800Z'),
  row({ id: 'codex_pr2', kind: 'tool_result', toolId: 'msg_plan_item', content: '' }, '2026-12-14T07:43:18.800Z'),
];
const PYTHON_HISTORY: NormalizedMessage[] = [
  row({ id: 'codex_u3', kind: 'text', role: 'user', content: PYTHON_PROMPT }, '2026-12-14T07:44:04.200Z'),
  row({ id: 'codex_t3', kind: 'tool_use', toolName: 'Bash', toolInput: JSON.stringify({ command: PYTHON_COMMAND }), toolId: 'call_python' }, '2026-12-14T07:44:09.600Z'),
  row({ id: 'codex_s3', kind: 'text', role: 'user', content: STEER }, '2026-12-14T07:44:11.400Z'),
  row({ id: 'codex_r3', kind: 'tool_result', toolId: 'call_python', content: '0\n' }, '2026-12-14T07:44:31.800Z'),
  row({ id: 'codex_t4', kind: 'tool_use', toolName: 'Bash', toolInput: '{"command":"touch cx-steer.txt"}', toolId: 'call_steer' }, '2026-12-14T07:44:35.300Z'),
  row({ id: 'codex_r4', kind: 'tool_result', toolId: 'call_steer', content: '' }, '2026-12-14T07:44:35.360Z'),
  row({ id: 'msg_0c89fbf29e06e409016b1f9e64655487d193283ce31655d825', kind: 'text', role: 'assistant', content: 'finished' }, '2026-12-14T07:44:36.400Z'),
];

let historyRows: NormalizedMessage[] = [];

beforeEach(() => {
  historyRows = [];
  sessionMessages.mockReset();
  sessionMessages.mockImplementation(async () => ({
    ok: true,
    json: async () => ({ data: { messages: historyRows, total: historyRows.length, hasMore: false } }),
  }));
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.setSystemTime(1797234040000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

async function renderViewedSession() {
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const { useChatRealtimeHandlers } = await import('@/modules/chat/hooks/useChatRealtimeHandlers');
  const { normalizedToChatMessages } = await import('@/modules/chat/hooks/useChatMessages');

  let listener: ((event: ServerEvent) => void) | null = null;
  const store = renderHook(() => useSessionStore());
  await act(async () => {
    await store.result.current.refreshLatestFromServer(SESSION_ID, { limit: 50 });
  });

  renderHook(() => useChatRealtimeHandlers({
    isActive: true,
    subscribe: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    provider: 'codex',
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

  const replay = async (frames: Frame[], untilSeq?: number) => {
    for (const [arrivedAt, frame] of frames) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.max(0, arrivedAt - Date.now()));
      });
      act(() => {
        listener?.({ sessionId: SESSION_ID, provider: 'codex', ...frame } as unknown as ServerEvent);
      });
      if (frame.seq === untilSeq) break;
    }
  };

  const readHistory = (rows: NormalizedMessage[]) => act(async () => {
    historyRows = rows;
    await store.result.current.refreshLatestFromServer(SESSION_ID, { limit: 50 });
  });

  /** The tool rows the chat draws: name, command (or plan), status and result. */
  const toolRows = () => normalizedToChatMessages(store.result.current.getMessages(SESSION_ID))
    .filter((message) => message.isToolUse)
    .map((message) => {
      const input = JSON.parse(String(message.toolInput ?? '{}')) as { command?: string; plan?: string };
      const result = message.toolResult ? ` -> ${message.toolResult.isError ? 'error' : 'ok'}` : '';
      return `${message.toolName}: ${input.command ?? input.plan}${message.toolStatus ? ` [${message.toolStatus}]` : ''}${result}`;
    });

  return { replay, readHistory, toolRows };
}

describe('a Codex command', () => {
  it('is one row live, updated in place as it runs and ends', async () => {
    const view = await renderViewedSession();

    await view.replay(DENY_TURN, 22);
    assert.deepEqual(view.toolRows(), ['Bash: touch codex1.txt [in_progress]']);

    await view.replay(DENY_TURN.slice(2), 26);
    assert.deepEqual(view.toolRows(), ['Bash: touch codex1.txt [failed] -> error']);
  });

  it('is retired by its saved copy, read back under the rollout\'s call id', async () => {
    const view = await renderViewedSession();

    await view.replay(DENY_TURN);
    await view.readHistory(DENY_HISTORY);

    assert.deepEqual(view.toolRows(), ['Bash: touch codex1.txt -> error']);
  });

  it('that streams its output twice and was steered is still one row, live and read back', async () => {
    historyRows = [...DENY_HISTORY];
    const view = await renderViewedSession();

    await view.replay(PYTHON_TURN, 116);
    assert.deepEqual(view.toolRows().slice(-1), [`Bash: ${PYTHON_COMMAND} [completed] -> ok`]);
    assert.equal(view.toolRows().length, 2);

    await view.replay(PYTHON_TURN.slice(7));
    assert.deepEqual(view.toolRows().slice(1), [
      `Bash: ${PYTHON_COMMAND} [completed] -> ok`,
      'Bash: touch cx-steer.txt [completed] -> ok',
    ]);

    await view.readHistory([...DENY_HISTORY, ...PYTHON_HISTORY]);
    assert.deepEqual(view.toolRows(), [
      'Bash: touch codex1.txt -> error',
      `Bash: ${PYTHON_COMMAND} -> ok`,
      'Bash: touch cx-steer.txt -> ok',
    ]);
  });
});

describe('a Codex plan', () => {
  it('is one card, live and once the transcript is re-read', async () => {
    historyRows = [...DENY_HISTORY];
    const view = await renderViewedSession();

    await view.replay(PLAN_TURN);
    assert.deepEqual(view.toolRows().slice(1), [`ExitPlanMode: ${PLAN}`]);

    await view.readHistory([...DENY_HISTORY, ...PLAN_HISTORY]);
    assert.deepEqual(view.toolRows().slice(1), [`ExitPlanMode: ${PLAN} -> ok`]);
  });
});
