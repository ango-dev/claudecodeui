import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession, SessionActivityMap } from '@/shared/types';

/**
 * Clearing the selection (new chat, project switch) resets the pane — unless
 * the viewed session is a brand-new one mid-response that the router has not
 * selected yet, when the selection is only lagging the router and the view
 * must survive. A session the router has already selected, or one whose turn
 * has ended with background work still running, is a real session the user
 * is leaving, and the pane must follow.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};
const otherProject: Project = {
  projectId: 'project-2',
  path: '/other',
  fullPath: '/other',
  displayName: 'Other',
  isStarred: false,
};
const session: ProjectSession = { id: 'session-a', summary: 'A', lastActivity: '2026-01-01T00:00:00.000Z', messageCount: 1 } as ProjectSession;

const store = {
  fetchFromServer: vi.fn(async () => ({ fetchedAt: 1, status: 'idle' as const, total: 0, hasMore: false, offset: 0 })),
  fetchMore: vi.fn(),
  appendRealtime: vi.fn(),
  refreshLatestFromServer: vi.fn(),
  setActiveSession: vi.fn(),
  isStale: vi.fn(() => false),
  updateStreaming: vi.fn(),
  finalizeStreaming: vi.fn(),
  getMessages: vi.fn(() => []),
  getSessionSlot: vi.fn(() => ({ fetchedAt: 1, status: 'idle' as const, total: 0, hasMore: false, offset: 0 })),
};

type Props = { selectedProject: Project | null; selectedSession: ProjectSession | null };

async function renderHookWith(processingSessions: SessionActivityMap, initialProps: Props) {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const resetStreamingState = vi.fn();
  const hook = renderHook(
    ({ selectedProject, selectedSession }: Props) =>
      useChatSessionState({
        isActive: true,
        selectedProject,
        selectedSession,
        ws: null,
        sendMessage: vi.fn(),
        resetStreamingState,
        statusCheckSentAtRef: { current: new Map() },
        lastSeqRef: { current: new Map() },
        sessionStore: store as never,
        processingSessions,
      }),
    { initialProps },
  );
  return { hook, resetStreamingState };
}

/** Opens session A, then leaves it for `next` (a project with no session selected). */
async function leaveSelectedSession(processingSessions: SessionActivityMap, next: Props) {
  const rendered = await renderHookWith(processingSessions, { selectedProject: project, selectedSession: session });
  assert.equal(rendered.hook.result.current.currentSessionId, 'session-a');
  rendered.resetStreamingState.mockClear();
  await act(async () => {
    rendered.hook.rerender(next);
  });
  return rendered;
}

const midResponse: SessionActivityMap = new Map([
  ['session-a', { statusText: null, canInterrupt: true, startedAt: 1 }],
]);

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test('leaving a session whose turn has ended, with its background work running, resets the pane', async () => {
  const { hook, resetStreamingState } = await leaveSelectedSession(new Map([
    ['session-a', { statusText: null, canInterrupt: false, startedAt: 1, background: true, tasks: [] }],
  ]), { selectedProject: project, selectedSession: null });

  assert.equal(hook.result.current.currentSessionId, null);
  assert.equal(resetStreamingState.mock.calls.length, 1);
});

test('a new session mid-response keeps its view while the router has not selected it yet', async () => {
  const { hook, resetStreamingState } = await renderHookWith(midResponse, { selectedProject: project, selectedSession: null });
  // The composer allocated the session and sent its first message.
  await act(async () => {
    hook.result.current.setCurrentSessionId('session-a');
  });
  resetStreamingState.mockClear();
  // Something else re-renders the pane before the router selects the session.
  await act(async () => {
    hook.rerender({ selectedProject: { ...project }, selectedSession: null });
  });

  assert.equal(hook.result.current.currentSessionId, 'session-a');
  assert.equal(resetStreamingState.mock.calls.length, 0);
});

test('opening another project while a selected session is mid-response leaves that session', async () => {
  // The reported bug: the reply kept streaming into the pane of the project
  // opened next, and that project's next message went into the running session.
  const { hook, resetStreamingState } = await leaveSelectedSession(midResponse, { selectedProject: otherProject, selectedSession: null });

  assert.equal(hook.result.current.currentSessionId, null);
  assert.equal(resetStreamingState.mock.calls.length, 1);
});
