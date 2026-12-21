import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * A Codex turn that edits files and keeps a plan shows each file row and the
 * plan card once, live and after the transcript is re-read at the end of the
 * turn. The store retires a live tool row when the history carries a row with
 * the same tool id, so this holds only while the server numbers them alike:
 * a file of a patch as `<callId>#<index>` and the turn's plan card as
 * `<turnId>-plan`. Live rows used to be `<itemId>_<index>` and the history
 * kept one card per `update_plan` call id, so each such row was drawn twice.
 *
 * These drive the real realtime handler into the real session store.
 */

const SESSION_ID = 'codex-session-1';
const TURN_START = Date.parse('2026-12-01T10:00:00.000Z');
const PROMPT = 'edit the files';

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

const at = (offsetMs: number) => new Date(TURN_START + offsetMs).toISOString();

const editInput = (filePath: string) => ({ file_path: filePath, old_string: 'old', new_string: 'new' });
const planInput = (status: string) => ({ todos: [{ content: 'Edit', status }] });

beforeEach(() => {
  historyRows = [];
  sessionMessages.mockReset();
  sessionMessages.mockImplementation(async () => ({
    ok: true,
    json: async () => ({ data: { messages: historyRows, total: historyRows.length, hasMore: false } }),
  }));
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.setSystemTime(TURN_START);
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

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

  const dispatch = (event: Record<string, unknown>) => act(() => {
    listener?.({ sessionId: SESSION_ID, provider: 'codex', ...event } as unknown as ServerEvent);
  });
  const toolRows = () => store.result.current.getMessages(SESSION_ID)
    .filter((message) => message.kind === 'tool_use')
    .map((message) => `${message.toolName}:${String(message.toolId)}`);
  const refreshHistory = () => act(async () => {
    await store.result.current.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  });
  return { store, dispatch, toolRows, refreshHistory };
}

describe('a Codex turn\'s file rows and plan card', () => {
  it('are each drawn once after the transcript is re-read', async () => {
    const view = await renderViewedSession();

    // Live, as the Codex runtime streams the turn.
    await view.dispatch({ kind: 'text', role: 'user', id: 'local_echo_1', timestamp: at(0), content: PROMPT, isTurnPrompt: true });
    await view.dispatch({ kind: 'tool_use', id: 'turn-1-plan', toolId: 'turn-1-plan', toolName: 'TodoWrite', toolInput: planInput('in_progress'), timestamp: at(500) });
    await view.dispatch({ kind: 'tool_use', id: 'call-patch-1#0', toolId: 'call-patch-1#0', toolName: 'Edit', toolInput: editInput('/p/a.ts'), timestamp: at(1_000) });
    await view.dispatch({ kind: 'tool_use', id: 'call-patch-1#1', toolId: 'call-patch-1#1', toolName: 'Edit', toolInput: editInput('/p/b.ts'), timestamp: at(1_000) });
    // The plan is re-sent under the same id (the chat draws one card per id).
    await view.dispatch({ kind: 'tool_use', id: 'turn-1-plan', toolId: 'turn-1-plan', toolName: 'TodoWrite', toolInput: planInput('completed'), timestamp: at(1_500) });

    assert.deepEqual([...new Set(view.toolRows())], ['TodoWrite:turn-1-plan', 'Edit:call-patch-1#0', 'Edit:call-patch-1#1']);

    await view.dispatch({ kind: 'complete', exitCode: 0, success: true, runId: 'run-1' });

    // The rollout as the history reader returns it for the same turn.
    historyRows = [
      { id: 'h-u1', kind: 'text', role: 'user', content: PROMPT, provider: 'codex', sessionId: SESSION_ID, timestamp: at(100) },
      { id: 'turn-1-plan', kind: 'tool_use', toolId: 'turn-1-plan', toolName: 'TodoWrite', toolInput: planInput('completed'), provider: 'codex', sessionId: SESSION_ID, timestamp: at(500) },
      { id: 'call-patch-1#0', kind: 'tool_use', toolId: 'call-patch-1#0', toolName: 'Edit', toolInput: editInput('/p/a.ts'), provider: 'codex', sessionId: SESSION_ID, timestamp: at(1_000) },
      { id: 'call-patch-1#1', kind: 'tool_use', toolId: 'call-patch-1#1', toolName: 'Edit', toolInput: editInput('/p/b.ts'), provider: 'codex', sessionId: SESSION_ID, timestamp: at(1_000) },
    ];
    await view.refreshHistory();

    assert.deepEqual(view.toolRows(), ['TodoWrite:turn-1-plan', 'Edit:call-patch-1#0', 'Edit:call-patch-1#1']);
    const liveToolRows = (view.store.result.current.getSessionSlot(SESSION_ID)?.realtimeMessages ?? [])
      .filter((message) => message.kind === 'tool_use');
    assert.deepEqual(liveToolRows, [], 'the saved copies retire every live tool row');
  });
});
