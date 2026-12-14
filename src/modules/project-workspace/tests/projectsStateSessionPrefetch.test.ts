import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * Picking a session in the sidebar starts the request for its newest page
 * of messages right away, rather than once the click has rendered and the
 * chat gets to ask: but only when the chat will ask (it is the tab showing,
 * or the one the pick switches to), and not for the session already open.
 */

const projectsResponse = vi.fn();
const prefetchSessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  prefetchSessionMessages: (...args: unknown[]) => prefetchSessionMessages(...args),
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
  },
}));

const first: ProjectSession = { id: 'session-1', summary: 'First', __provider: 'claude' };
const second: ProjectSession = { id: 'session-2', summary: 'Second', __provider: 'claude' };
const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'repo',
  isStarred: false,
  sessions: [first, second],
  sessionMeta: { hasMore: false, total: 2 },
};

const renderProjectsState = async () => {
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const rendered = renderHook(() =>
    useProjectsState({
      sessionId: undefined,
      navigate: vi.fn(),
      subscribe: () => () => {},
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );
  await waitFor(() => assert.equal(rendered.result.current.projects.length, 1));
  return rendered.result;
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
  prefetchSessionMessages.mockReset();
});

afterEach(() => {
  vi.resetModules();
});

test('picking another session from the chat starts its newest page at the chat page size', async () => {
  const result = await renderProjectsState();
  act(() => {
    result.current.handleSessionSelect({ ...first, __projectId: 'project-1' });
  });
  assert.deepEqual(prefetchSessionMessages.mock.calls, [['session-1', { limit: 50, offset: 0 }]]);

  // The session already open is not asked for again.
  act(() => {
    result.current.handleSessionSelect({ ...first, __projectId: 'project-1' });
  });
  assert.equal(prefetchSessionMessages.mock.calls.length, 1);

  act(() => {
    result.current.handleSessionSelect({ ...second, __projectId: 'project-1' });
  });
  assert.deepEqual(prefetchSessionMessages.mock.calls[1], ['session-2', { limit: 50, offset: 0 }]);
});

test('nothing is started while a tab that keeps the chat hidden is showing', async () => {
  const result = await renderProjectsState();
  act(() => {
    result.current.setActiveTab('files');
  });
  act(() => {
    result.current.handleSessionSelect({ ...first, __projectId: 'project-1' });
  });
  assert.equal(prefetchSessionMessages.mock.calls.length, 0);
  assert.equal(result.current.activeTab, 'files');
});

test('a pick from the tasks tab, which switches to the chat, starts the page', async () => {
  const result = await renderProjectsState();
  act(() => {
    result.current.setActiveTab('tasks');
  });
  act(() => {
    result.current.handleSessionSelect({ ...first, __projectId: 'project-1' });
  });
  assert.equal(prefetchSessionMessages.mock.calls.length, 1);
  assert.equal(result.current.activeTab, 'chat');
});
