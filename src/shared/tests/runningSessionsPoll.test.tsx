import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import React from 'react';
import { beforeEach, test, vi } from 'vitest';

/**
 * The running-sessions poll is what a refreshed page or a second tab learns a
 * session's background work from. Its task entries must reach the activity
 * map whole — including the `nested` flag that tells a task the session's own
 * turn launched from one its agents launched for themselves — or the pill
 * counts an agent's backgrounded command as a second task of the session's.
 */

const runningSessions = vi.fn();

vi.mock('@/shared/api', () => ({
  api: { runningSessions: () => runningSessions() },
}));

beforeEach(() => {
  vi.resetModules();
  runningSessions.mockReset();
});

test('the poll carries each task through whole, nested flag included', async () => {
  runningSessions.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        sessions: [{
          sessionId: 'held-session',
          provider: 'claude',
          startedAt: 1_700_000_000_000,
          lastSeq: 0,
          background: true,
          canInterrupt: false,
          tasks: [
            { taskId: 'w1', toolUseId: 'toolu_wf', taskType: 'local_workflow', description: 'one agent that waits', workflowName: 'probe', startedAt: 1_700_000_000_000 },
            { taskId: 'b1', toolUseId: 'toolu_inner', taskType: 'local_bash', description: 'Sleep for 60 seconds', startedAt: 1_700_000_001_000, nested: true },
          ],
        }],
      },
    }),
  });

  const { SessionProtectionProvider, useProcessingSessions } = await import('@/shared/context/SessionProtectionContext');
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);
  const { result } = renderHook(() => useProcessingSessions(), { wrapper });

  await waitFor(() => assert.ok(result.current.get('held-session')));
  const activity = result.current.get('held-session');
  assert.equal(activity?.background, true);
  assert.deepEqual(activity?.tasks?.map((task) => [task.taskId, task.nested ?? false]), [['w1', false], ['b1', true]]);
});

test('one task entry in a shape the client does not read hides only itself', async () => {
  // A newer server may list a task kind this client never learned; the
  // session's other work must still show.
  runningSessions.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        sessions: [{
          sessionId: 'held-session',
          provider: 'claude',
          startedAt: 1_700_000_000_000,
          lastSeq: 0,
          background: true,
          canInterrupt: false,
          tasks: [
            { taskId: 'w1', toolUseId: 'toolu_wf', taskType: 'local_workflow', description: 'one agent that waits', startedAt: 1_700_000_000_000 },
            { taskId: 'x1', toolUseId: 'toolu_x', taskType: 'remote_agent', description: 'Unreadable', startedAt: 'yesterday' },
          ],
        }],
      },
    }),
  });

  const { SessionProtectionProvider, useProcessingSessions } = await import('@/shared/context/SessionProtectionContext');
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);
  const { result } = renderHook(() => useProcessingSessions(), { wrapper });

  await waitFor(() => assert.ok(result.current.get('held-session')));
  assert.deepEqual(result.current.get('held-session')?.tasks?.map((task) => task.taskId), ['w1']);
});

test('a session the server keeps idle with unread subagent results shows as idle, and is only in the idle set', async () => {
  // A Codex app-server kept open after its subagents finished, because Codex
  // holds their results for the main agent's next turn: nothing runs, so no
  // spinner and no "Background work"; the composer reads the idle set to ask
  // before a send that would lose those results.
  runningSessions.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        sessions: [],
        idleSessions: [{ sessionId: 'idle-session', provider: 'codex', idleSince: 1_700_000_000_000, holds: 'unreadSubagentResults', processIds: [4242] }],
      },
    }),
  });

  const {
    SessionProtectionProvider,
    useBackgroundSessionIdSet,
    useBusySessionIdSet,
    useProcessingSessions,
  } = await import('@/shared/context/SessionProtectionContext');
  const { useIdleSessionIdSet } = await import('@/shared/context/IdleSessionsContext');
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);
  const { result } = renderHook(() => ({
    idle: useIdleSessionIdSet(),
    processing: useProcessingSessions(),
    busy: useBusySessionIdSet(),
    background: useBackgroundSessionIdSet(),
  }), { wrapper });

  await waitFor(() => assert.ok(result.current.idle.has('idle-session')));
  assert.equal(result.current.processing.get('idle-session'), undefined, 'not processing: the chat looks finished');
  assert.equal(result.current.busy.has('idle-session'), false);
  assert.equal(result.current.background.has('idle-session'), false, 'no "Background work"');
});

test('the idle set empties once the server no longer keeps the process, and is empty outside the provider', async () => {
  let idleSessions: unknown[] = [{ sessionId: 'idle-session' }];
  runningSessions.mockImplementation(async () => ({ ok: true, json: async () => ({ data: { sessions: [], idleSessions } }) }));

  const { SessionProtectionProvider } = await import('@/shared/context/SessionProtectionContext');
  const { useIdleSessionIdSet } = await import('@/shared/context/IdleSessionsContext');
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { result } = renderHook(() => useIdleSessionIdSet(), { wrapper });
    await waitFor(() => assert.ok(result.current.has('idle-session')));

    idleSessions = [];
    await vi.advanceTimersByTimeAsync(5_000);
    await waitFor(() => assert.equal(result.current.size, 0));
  } finally {
    vi.useRealTimers();
  }

  const outside = renderHook(() => useIdleSessionIdSet());
  assert.equal(outside.result.current.size, 0);
});
