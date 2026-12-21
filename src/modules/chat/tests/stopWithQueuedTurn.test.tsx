import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { useSessionProtection } from '@/shared/hooks/useSessionProtection';
import type { BackgroundTaskSummary, NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * "I start a chat, queue a message, and then cannot Stop the turn to get the
 * queued one going: Stop is greyed out." The composer's Stop (and the send
 * menu's Stop row, and Esc) is enabled by `canAbortSession`, which is the
 * viewed session's activity entry being a response in flight with
 * `canInterrupt` set. The entry is written from three directions — the
 * page's own sends, the run's frames, and the running-sessions poll — and
 * these tests drive the real activity map with the real frame handler in the
 * orders that greyed Stop out for a turn the queue dispatcher started.
 */

const SESSION_ID = 'queued-session';
const viewedSession = { id: SESSION_ID } as ProjectSession;

const agentTask = (): BackgroundTaskSummary => ({
  taskId: 'a1',
  toolUseId: 'toolu_agent_1',
  taskType: 'local_agent',
  description: 'Survey the repo',
  startedAt: Date.now() - 30_000,
});

const frame = (fields: Record<string, unknown>): ServerEvent => ({
  id: `frame-${Math.random()}`,
  sessionId: SESSION_ID,
  provider: 'claude',
  timestamp: new Date().toISOString(),
  ...fields,
} as unknown as ServerEvent);

/** The prompt a server-started (queued) turn opens with; the page never sent it. */
const queuedTurnPrompt = () => frame({
  kind: 'text',
  role: 'user',
  id: `prompt-${Math.random()}`,
  content: 'and then this',
  isTurnPrompt: true,
  queuedMessageIds: ['queued-1'],
});

/**
 * The page's activity map (`useSessionProtection`, as SessionProtectionProvider
 * holds it) with the chat's frame handler writing into it, exactly as
 * ChatInterface wires them.
 */
function renderChat() {
  let listener: ((event: ServerEvent) => void) | null = null;
  const subscribe = (next: (event: ServerEvent) => void) => {
    listener = next;
    return () => { listener = null; };
  };
  const stored: NormalizedMessage[] = [];
  const sessionStore = {
    appendRealtime: (_sessionId: string, message: NormalizedMessage) => { stored.push(message); },
    getMessages: () => stored,
    updateStreaming: () => {},
    finalizeStreaming: () => {},
    settleStoppedTools: () => {},
  } as unknown as SessionStore;
  const refs = {
    streamTimersRef: { current: new Map() },
    accumulatedStreamsRef: { current: new Map() },
    lastSeqRef: { current: new Map<string, number>() },
    statusCheckSentAtRef: { current: new Map<string, number>() },
  };
  const noPermissions: never[] = [];

  const { result } = renderHook(() => {
    const protection = useSessionProtection();
    useChatRealtimeHandlers({
      isActive: true,
      subscribe,
      provider: 'claude',
      selectedSession: viewedSession,
      currentSessionId: SESSION_ID,
      setTokenBudget: () => {},
      pendingPermissionRequests: noPermissions,
      setPendingPermissionRequests: () => {},
      ...refs,
      onSessionProcessing: protection.markSessionProcessing,
      onSessionIdle: protection.markSessionIdle,
      onSessionBackground: protection.markSessionBackground,
      getSessionActivity: protection.getSessionActivity,
      requestLatestMessages: async () => {},
      sessionStore,
    });
    return protection;
  });

  /** What `useChatSessionState` derives `isProcessing` and `canAbortSession` from. */
  const composer = () => {
    const activity = result.current.processingSessions.get(SESSION_ID) ?? null;
    const isProcessing = activity !== null && !activity.background;
    return {
      isProcessing,
      canAbortSession: isProcessing && Boolean(activity?.canInterrupt),
      statusText: activity?.statusText ?? null,
    };
  };

  return {
    protection: () => result.current,
    dispatch: (event: ServerEvent) => listener?.(event),
    composer,
  };
}

test('a queued turn the poll reports before its prompt frame arrives can still be stopped', () => {
  // Turn 1 ended with a background agent running: the CLI is held open for it
  // and the session reads as background work. The dispatcher hands the queued
  // message to that process at once. The poll's answer can reach the page
  // before the new turn's prompt frame does (HTTP and the socket are separate
  // connections), and the poll lists a running turn without `canInterrupt`.
  const chat = renderChat();
  act(() => {
    chat.protection().markSessionBackground(SESSION_ID, [agentTask()]);
  });
  assert.equal(chat.composer().isProcessing, false, 'background work alone is not a response in flight');

  act(() => {
    chat.protection().syncProcessingSessions([
      { sessionId: SESSION_ID, startedAt: Date.now(), background: false, tasks: [agentTask()] },
    ]);
  });
  assert.deepEqual(
    { isProcessing: chat.composer().isProcessing, canAbortSession: chat.composer().canAbortSession },
    { isProcessing: true, canAbortSession: true },
    'a turn CloudCLI runs is interruptible; the background entry\'s "no Stop" must not carry over to it',
  );

  // The prompt frame lands next, then the following polls: Stop stays.
  act(() => {
    chat.dispatch(queuedTurnPrompt());
  });
  act(() => {
    chat.protection().syncProcessingSessions([{ sessionId: SESSION_ID, startedAt: Date.now() - 1_000, background: false }]);
  });
  assert.equal(chat.composer().canAbortSession, true);
});

test('a turn that starts after the poll listed the session as running in the Claude CLI can be stopped', () => {
  // The poll lists a session busy in a CLI process CloudCLI does not own with
  // `canInterrupt: false` — there is no run here to stop. Once CloudCLI's own
  // turn starts (the queued message, say), its frames say so, and every later
  // poll lists that run without `canInterrupt`.
  const chat = renderChat();
  act(() => {
    chat.protection().syncProcessingSessions([
      { sessionId: SESSION_ID, startedAt: Date.now() - 2_000, canInterrupt: false, statusText: 'Running in the Claude CLI' },
    ]);
  });
  assert.deepEqual(chat.composer(), { isProcessing: true, canAbortSession: false, statusText: 'Running in the Claude CLI' });

  act(() => {
    chat.dispatch(queuedTurnPrompt());
  });
  assert.deepEqual(
    chat.composer(),
    { isProcessing: true, canAbortSession: true, statusText: null },
    'the turn prompt is a run CloudCLI drives, which Stop can end',
  );

  act(() => {
    chat.protection().syncProcessingSessions([{ sessionId: SESSION_ID, startedAt: Date.now() - 1_000, background: false }]);
  });
  assert.equal(chat.composer().canAbortSession, true, 'a later poll of that run keeps Stop');
});

test('a poll listing CloudCLI\'s own run after the CLI one gives Stop back', () => {
  const chat = renderChat();
  act(() => {
    chat.protection().syncProcessingSessions([
      { sessionId: SESSION_ID, startedAt: Date.now() - 2_000, canInterrupt: false, statusText: 'Running in the Claude CLI' },
    ]);
  });
  act(() => {
    chat.protection().syncProcessingSessions([{ sessionId: SESSION_ID, startedAt: Date.now() - 500, background: false }]);
  });
  assert.deepEqual(chat.composer(), { isProcessing: true, canAbortSession: true, statusText: null });
});

test('a task notification read in the same tick as the queued turn\'s prompt does not end that turn', () => {
  // The held process relays its finished agent while the queued turn it was
  // handed starts. Both frames can be handled before React renders, so the
  // handler's read of the activity map still says "background work only";
  // reporting the remaining work then removed the new turn's entry, and the
  // composer showed no running turn at all, then a greyed Stop at the next
  // poll.
  const chat = renderChat();
  chat.dispatch(frame({ kind: 'tool_use', toolId: 'toolu_agent_1', toolName: 'Agent', toolInput: { description: 'Survey the repo', prompt: '…' } }));
  chat.dispatch(frame({ kind: 'tool_result', toolId: 'toolu_agent_1', content: '', toolUseResult: { status: 'async_launched', taskId: 'a1' } }));
  chat.dispatch(frame({ kind: 'task_status', event: 'started', taskId: 'a1', toolUseId: 'toolu_agent_1', taskType: 'local_agent', description: 'Survey the repo' }));
  act(() => {
    chat.protection().markSessionProcessing(SESSION_ID);
  });
  act(() => {
    chat.dispatch(frame({ kind: 'complete', success: true, runId: 'run-1' }));
  });
  assert.equal(chat.composer().isProcessing, false, 'turn 1 is over; its agent still runs');

  act(() => {
    chat.dispatch(queuedTurnPrompt());
    chat.dispatch(frame({ kind: 'task_status', event: 'notification', taskId: 'a1', toolUseId: 'toolu_agent_1', status: 'completed', summary: 'done' }));
  });
  assert.equal(chat.composer().isProcessing, true, 'the queued turn is running');
  assert.equal(chat.composer().canAbortSession, true);
});
