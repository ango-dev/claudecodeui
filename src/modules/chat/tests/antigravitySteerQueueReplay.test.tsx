import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * An Antigravity turn steered mid-run, with two queued messages sent as the
 * next turn the moment it ended. The frames below are the ones the page
 * received in an end-to-end run against a real signed-in agy (only the
 * session id and provider are left off, and status frames dropped).
 *
 * The live view drew "The Python calculation is currently running…" twice and
 * "one two" both above and below the queued prompt, while a reload showed each
 * row once. The steered message is a live user row that is neither this tab's
 * optimistic echo nor a turn prompt, so its saved copy never retired it, and
 * the replies after it were looked for in the turn of the prompt above it. A
 * reply streamed after a history read had nothing tying it to that read, so
 * the next read, which agy stamps at read time, drew it above everything.
 *
 * These drive the real realtime handler into the real session store, with the
 * history modelled on the Antigravity reader: one row per agy update segment,
 * stamped either at read time (one-millisecond steps ending at the read) or
 * with stable times.
 */

const SESSION_ID = 'e52f21f5-b307-49a9-8c93-b03c68608438';
const PROVIDER_SESSION = 'agy-provider-session';

const sessionMessages = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

vi.mock('@/shared/chatDrafts', () => ({ forgetSentQueuedMessages: vi.fn() }));

const PYTHON_PROMPT = 'Run this shell command and then reply with the word finished: python3 -c "print(sum(i*i for i in range(4*10**8)) % 7)"';
const PYTHON_COMMAND = 'python3 -c "print(sum(i*i for i in range(4*10**8)) % 7)"';
const STEER = 'Also run `touch ag-steer.txt` after that.';
const RUNNING_NOTE = 'The Python calculation is currently running in the background. Once it completes, I will run `touch ag-steer.txt` and reply as requested.';
const QUEUED_PROMPT = 'Reply with the word one.\n\nAlso include the word two.';

/** The recorded frames, `[arrival time, frame]`, in arrival order. */
const FRAMES: Array<[number, Record<string, unknown>]> = [
  [1797234617743, { kind: 'text', role: 'user', id: 'local_1797234617715_spq0jd', timestamp: '2026-12-14T07:50:17.716Z', content: PYTHON_PROMPT, isTurnPrompt: true, seq: 112 }],
  [1797234624849, { id: 'agy_tool_call_1995271694134167352', kind: 'tool_use', toolName: 'Bash', toolInput: { command: PYTHON_COMMAND, description: 'Run python sum calculation' }, toolId: 'call_1995271694134167352', timestamp: '2026-12-14T07:50:24.848Z', seq: 114 }],
  [1797234626604, { id: '974270b5-8149-4888-9f08-79d6f06df8fc', kind: 'text', role: 'user', content: STEER, timestamp: '2026-12-14T07:50:26.584Z', seq: 115 }],
  [1797234626617, { kind: 'chat_steer_accepted', messageId: '974270b5-8149-4888-9f08-79d6f06df8fc', timestamp: '2026-12-14T07:50:26.585Z' }],
  [1797234638015, { kind: 'stream_delta', content: 'The', id: 'stream_delta_7689af3a-84c7-42fa-a2a8-338bf2cc588f', timestamp: '2026-12-14T07:50:38.014Z', seq: 116 }],
  [1797234638171, { kind: 'stream_delta', content: ' Python calculation is currently running in the background. Once it completes, I will run `touch ag-', id: 'stream_delta_b24859ca-dca2-442f-bf7f-2a69098afe88', timestamp: '2026-12-14T07:50:38.170Z', seq: 117 }],
  [1797234638267, { kind: 'stream_delta', content: 'steer.txt` and reply as requested.', id: 'stream_delta_e721610f-0cbc-47a0-8d5a-1c210d03605b', timestamp: '2026-12-14T07:50:38.266Z', seq: 118 }],
  [1797234645337, { kind: 'stream_end', id: 'stream_end_3df90c03-b238-4dec-b8b1-8a15cd202e5d', timestamp: '2026-12-14T07:50:45.335Z', seq: 120 }],
  [1797234645337, { id: 'agy_tool_call_1995271694134167352_result', kind: 'tool_result', toolId: 'call_1995271694134167352', content: '0', isError: false, timestamp: '2026-12-14T07:50:45.335Z', seq: 121 }],
  [1797234649327, { id: 'agy_tool_call_2236069868865292923', kind: 'tool_use', toolName: 'Bash', toolInput: { command: 'touch ag-steer.txt', description: 'Create ag-steer.txt file' }, toolId: 'call_2236069868865292923', timestamp: '2026-12-14T07:50:49.325Z', seq: 123 }],
  [1797234649332, { id: 'agy_tool_call_2236069868865292923_result', kind: 'tool_result', toolId: 'call_2236069868865292923', content: 'Command exited with code 0.\n\nNo output from the command.', isError: false, timestamp: '2026-12-14T07:50:49.331Z', seq: 124 }],
  [1797234654360, { kind: 'stream_delta', content: '\n\nfinished', id: 'stream_delta_d66957f1-a41a-4f22-b662-dd1bf3cd4562', timestamp: '2026-12-14T07:50:54.359Z', seq: 125 }],
  [1797234654415, { kind: 'stream_end', id: 'stream_end_faa4a0dd-0ae1-454b-9708-1ef706ae2969', timestamp: '2026-12-14T07:50:54.412Z', seq: 127 }],
  [1797234654547, { kind: 'complete', exitCode: 0, success: true, aborted: false, id: 'complete_10e0e66e-36b2-4185-aef2-21dc2a055235', timestamp: '2026-12-14T07:50:54.543Z', seq: 129, runId: '5ca35c03-15df-429a-9870-220689109fcd' }],
  [1797234654554, { kind: 'text', role: 'user', id: 'prompt_07df3391-7792-4a77-8ba6-833ed2c3d792', timestamp: '2026-12-14T07:50:54.546Z', content: QUEUED_PROMPT, isTurnPrompt: true, queuedMessageIds: ['6ea4f196-b572-4984-ad3d-409fbbe015eb', 'c65dcfd8-78e0-4af9-82aa-a583d17a54b1'], seq: 130 }],
  [1797234671783, { kind: 'stream_delta', content: 'one two', id: 'stream_delta_c8f53504-57c9-4d76-8d2c-fbe5564a28a2', timestamp: '2026-12-14T07:51:11.782Z', seq: 131 }],
  [1797234671863, { kind: 'stream_end', id: 'stream_end_56305cd0-0ef6-4dfd-a614-6e98450f586c', timestamp: '2026-12-14T07:51:11.861Z', seq: 133 }],
  [1797234671979, { kind: 'complete', exitCode: 0, success: true, aborted: false, id: 'complete_073516cb-bd45-4df1-b651-79f30f2022df', timestamp: '2026-12-14T07:51:11.975Z', seq: 135, runId: '16989ad2-5399-4c7d-ae5b-9fbc15dc5914' }],
];

/** Arrival time of the frame with this `seq`. */
const arrivalOf = (seq: number) => FRAMES.find(([, frame]) => frame.seq === seq)![0];

type HistoryEntry = Omit<NormalizedMessage, 'sessionId' | 'provider' | 'timestamp'> & {
  /** When the row happened, used when the history is stamped with stable times. */
  happenedAt: number;
};

const textRow = (label: string, role: 'user' | 'assistant', content: string, happenedAt: number): HistoryEntry => (
  { id: `agy_${PROVIDER_SESSION}_${label}`, kind: 'text', role, content, happenedAt }
);
const bashRow = (toolId: string, command: string, description: string, result: string, happenedAt: number): HistoryEntry => ({
  id: `agy_tool_${toolId}`,
  kind: 'tool_use',
  toolName: 'Bash',
  toolInput: { command, description },
  toolId,
  toolResult: { content: result, isError: false },
  happenedAt,
});

const EARLIER_TURN: HistoryEntry[] = [
  textRow('user_1', 'user', 'Plan how to create ag-plan.txt containing hi. Keep the plan to one line.', 1797234591963),
  textRow('text_2', 'assistant', 'Create ag-plan.txt with the line hi, if you\'d like me to proceed.', 1797234605593),
];
const PYTHON_TURN: HistoryEntry[] = [
  textRow('user_3', 'user', PYTHON_PROMPT, arrivalOf(112)),
  bashRow('call_1995271694134167352', PYTHON_COMMAND, 'Run python sum calculation', '0', arrivalOf(114)),
  textRow('user_4', 'user', STEER, arrivalOf(115)),
  textRow('text_5', 'assistant', RUNNING_NOTE, arrivalOf(116)),
  bashRow('call_2236069868865292923', 'touch ag-steer.txt', 'Create ag-steer.txt file', 'Command exited with code 0.\n\nNo output from the command.', arrivalOf(123)),
  textRow('text_6', 'assistant', '\n\nfinished', arrivalOf(125)),
];
const QUEUED_PROMPT_ROW = textRow('user_7', 'user', QUEUED_PROMPT, arrivalOf(130));
const QUEUED_REPLY_ROW = textRow('text_8', 'assistant', 'one two', arrivalOf(131));

type Stamping = 'read-time' | 'stable';

/** The rows a history read returns, stamped as the Antigravity reader does. */
function stampHistory(entries: HistoryEntry[], stamping: Stamping, readAt: number): NormalizedMessage[] {
  return entries.map(({ happenedAt, ...row }, index) => ({
    ...row,
    sessionId: SESSION_ID,
    provider: 'antigravity',
    timestamp: new Date(stamping === 'stable' ? happenedAt : readAt - (entries.length - index)).toISOString(),
  } as NormalizedMessage));
}

let historyEntries: HistoryEntry[] = [];
let historyStamping: Stamping = 'read-time';

beforeEach(() => {
  historyEntries = [...EARLIER_TURN];
  sessionMessages.mockReset();
  sessionMessages.mockImplementation(async () => {
    const rows = stampHistory(historyEntries, historyStamping, Date.now());
    return {
      ok: true,
      json: async () => ({ data: { messages: rows, total: rows.length, hasMore: false } }),
    };
  });
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.setSystemTime(1797234606000);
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
    provider: 'antigravity',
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
    // Reads are made by the test, at the times a real read would land.
    requestLatestMessages: async () => {},
    sessionStore: store.result.current,
  }));

  /** Delivers the recorded frames up to and including `lastSeq`, each at its arrival time. */
  const replayThrough = async (lastSeq: number) => {
    while (nextFrame < FRAMES.length) {
      const [arrivedAt, frame] = FRAMES[nextFrame];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.max(0, arrivedAt - Date.now()));
      });
      act(() => {
        listener?.({ sessionId: SESSION_ID, provider: 'antigravity', ...frame } as unknown as ServerEvent);
      });
      nextFrame += 1;
      if (frame.seq === lastSeq) break;
    }
  };
  let nextFrame = 0;

  /** A history read landing at `readAt`. */
  const readHistoryAt = async (readAt: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(Math.max(0, readAt - Date.now()));
      await store.result.current.refreshLatestFromServer(SESSION_ID, { limit: 50 });
    });
  };

  /** What the chat draws, one line per row. */
  const drawn = () => normalizedToChatMessages(store.result.current.getMessages(SESSION_ID)).map((message) => {
    if (message.isToolUse) {
      return `tool: ${String((JSON.parse(String(message.toolInput ?? '{}')) as { command?: string }).command)}`;
    }
    return `${message.type}: ${(message.content || '').trim()}`;
  });

  return { replayThrough, readHistoryAt, drawn };
}

const EARLIER_LINES = [
  'user: Plan how to create ag-plan.txt containing hi. Keep the plan to one line.',
  'assistant: Create ag-plan.txt with the line hi, if you\'d like me to proceed.',
];
const PYTHON_TURN_LINES = [
  `user: ${PYTHON_PROMPT}`,
  `tool: ${PYTHON_COMMAND}`,
  `user: ${STEER}`,
  `assistant: ${RUNNING_NOTE}`,
  'tool: touch ag-steer.txt',
  'assistant: finished',
];

for (const stamping of ['read-time', 'stable'] as const) {
  for (const queuedPromptSaved of [true, false]) {
    describe(`a steered Antigravity turn followed by a queued one (history stamped ${stamping}, queued prompt ${queuedPromptSaved ? 'already' : 'not yet'} saved at the first read)`, () => {
      it('draws every row once, in the order a reload shows', async () => {
        historyStamping = stamping;
        const view = await renderViewedSession();

        await view.replayThrough(130);
        // The read the first `complete` asked for lands while the queued
        // prompt's turn is running (agy replays the session in a new process).
        historyEntries = [...EARLIER_TURN, ...PYTHON_TURN, ...(queuedPromptSaved ? [QUEUED_PROMPT_ROW] : [])];
        await view.readHistoryAt(arrivalOf(130) + 2_500);

        assert.deepEqual(view.drawn(), [...EARLIER_LINES, ...PYTHON_TURN_LINES, `user: ${QUEUED_PROMPT}`]);

        await view.replayThrough(135);
        assert.deepEqual(view.drawn(), [...EARLIER_LINES, ...PYTHON_TURN_LINES, `user: ${QUEUED_PROMPT}`, 'assistant: one two']);

        // The read the second `complete` asked for.
        historyEntries = [...EARLIER_TURN, ...PYTHON_TURN, QUEUED_PROMPT_ROW, QUEUED_REPLY_ROW];
        await view.readHistoryAt(arrivalOf(135) + 1_500);

        assert.deepEqual(view.drawn(), [...EARLIER_LINES, ...PYTHON_TURN_LINES, `user: ${QUEUED_PROMPT}`, 'assistant: one two']);

        // And it stays so on every later read (agy restamps each one).
        await view.readHistoryAt(arrivalOf(135) + 30_000);
        assert.deepEqual(view.drawn(), [...EARLIER_LINES, ...PYTHON_TURN_LINES, `user: ${QUEUED_PROMPT}`, 'assistant: one two']);
      });
    });
  }
}
