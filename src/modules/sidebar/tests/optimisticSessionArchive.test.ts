import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import type { Project } from '@/shared/types';

/**
 * Archiving (or deleting) a session takes its row out of the sidebar at
 * once, not a round trip later when the server answers; a request the
 * server refuses reloads the lists, which puts the row back, and says why.
 */

const deleteSessionResponse = vi.fn();
const alertDialog = vi.fn(async () => undefined);

vi.mock('@/shared/api', () => ({
  api: {
    deleteSession: (...args: unknown[]) => deleteSessionResponse(...args),
    archivedProjects: () => Promise.resolve({ ok: true, json: async () => ({ data: { projects: [] } }) }),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
  },
}));

vi.mock('@/shared/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/ui')>()),
  alertDialog: (...args: unknown[]) => alertDialog(...(args as [])),
}));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');

const t = ((key: string) => key) as unknown as TFunction;

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'repo',
  isStarred: false,
  sessions: [{ id: 'session-1', summary: 'One', __provider: 'claude' }],
  sessionMeta: { hasMore: false, total: 1 },
};

const renderController = () => {
  const onSessionDelete = vi.fn();
  const onRefresh = vi.fn();
  const onProjectSelect = vi.fn();
  const onSessionSelect = vi.fn();
  const setCurrentProject = vi.fn();
  const setSidebarVisible = vi.fn();
  // Props keep their identity across renders, as the sidebar's do.
  const projects = [project];
  const noSessions = new Set<string>();
  const rendered = renderHook(() => useSidebarController({
    projects,
    selectedProject: null,
    selectedSession: null,
    activeSessions: noSessions,
    backgroundSessionIds: noSessions,
    isLoading: false,
    isMobile: false,
    t,
    onRefresh,
    onProjectSelect,
    onSessionSelect,
    onSessionDelete,
    setCurrentProject,
    setSidebarVisible,
    sidebarVisible: true,
  } as Parameters<typeof useSidebarController>[0]));
  return { ...rendered, onSessionDelete, onRefresh };
};

beforeEach(() => {
  deleteSessionResponse.mockReset();
  alertDialog.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

test('the row leaves before the server answers', async () => {
  let answer: (value: unknown) => void = () => undefined;
  deleteSessionResponse.mockReturnValue(new Promise((resolve) => {
    answer = resolve;
  }));
  const { result, onSessionDelete, onRefresh } = renderController();

  act(() => {
    result.current.archiveSession('session-1');
  });
  assert.deepEqual(onSessionDelete.mock.calls, [['session-1']]);
  assert.deepEqual(deleteSessionResponse.mock.calls, [['session-1', false]]);

  await act(async () => {
    answer({ ok: true });
  });
  assert.equal(onRefresh.mock.calls.length, 0);
  assert.equal(alertDialog.mock.calls.length, 0);
});

test('a refused archive reloads the lists to put the row back, and says so', async () => {
  deleteSessionResponse.mockResolvedValue({ ok: false, status: 500, text: async () => 'nope' });
  const { result, onSessionDelete, onRefresh } = renderController();

  await act(async () => {
    result.current.archiveSession('session-1');
  });
  assert.equal(onSessionDelete.mock.calls.length, 1);
  assert.equal(onRefresh.mock.calls.length, 1);
  assert.equal(alertDialog.mock.calls.length, 1);
});
