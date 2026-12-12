import assert from 'node:assert/strict';

import type { ComponentProps } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import SidebarContent from '@/modules/sidebar/SidebarContent';
import { ARCHIVED_SESSIONS_SELECTION_SCOPE } from '@/modules/sidebar/utils/sidebarSelectionScopes';
import type { ArchivedSessionListItem } from '@/shared/types';

vi.mock('@/modules/sidebar/SidebarHeader', () => ({ default: () => null }));
vi.mock('@/modules/sidebar/SidebarFooter', () => ({ default: () => null }));

// This fork hides the other agents' logos unless they are turned on; the
// disclosure test names rows by their logo, so it runs with them shown.
const otherAgents = vi.hoisted(() => ({ shown: true }));
vi.mock('@/shared/agentVisibility', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useShowOtherAgents: () => otherAgents.shown,
}));

type SidebarProps = ComponentProps<typeof SidebarContent>;

const t = ((key: string, options?: string | { project: string }) => {
  if (key === 'archived.collapseProject' && typeof options === 'object') return `Collapse ${options.project}`;
  if (key === 'archived.expandProject' && typeof options === 'object') return `Expand ${options.project}`;
  return typeof options === 'string' ? options : key;
}) as unknown as TFunction;

const noop = () => {};

beforeEach(() => {
  otherAgents.shown = true;
});

/** Archive-tab props with no-op handlers; each test overrides what it checks. */
const archiveProps = (overrides: Partial<SidebarProps> = {}): SidebarProps => ({
  isMobile: false,
  isLoading: false,
  projects: [],
  runningSessionsCount: 0,
  archivedProjects: [],
  archivedSessions: [],
  archivedSessionsCount: 0,
  isArchivedSessionsLoading: false,
  recentConversations: [],
  recentConversationsTotal: 0,
  recentConversationsHasMore: false,
  isRecentConversationsLoading: false,
  isLoadingMoreRecentConversations: false,
  recentConversationsError: false,
  searchFilter: '',
  onSearchFilterChange: noop,
  onClearSearchFilter: noop,
  searchMode: 'archived',
  onSearchModeChange: noop,
  conversationResults: null,
  isSearching: false,
  searchProgress: null,
  onRestoreArchivedProject: noop,
  onLoadMoreRecentConversations: noop,
  onRetryRecentConversations: noop,
  onArchivedSessionClick: noop,
  onRestoreArchivedSession: noop,
  onRestoreArchivedSessions: noop,
  onDeleteArchivedSession: noop,
  onConversationResultClick: noop,
  onRefresh: noop,
  isRefreshing: false,
  onCreateProject: noop,
  onCollapseSidebar: noop,
  updateAvailable: false,
  restartRequired: false,
  releaseInfo: null,
  latestVersion: null,
  onShowVersionModal: noop,
  onShowSettings: noop,
  projectListProps: { activeRename: null, currentTime: new Date() } as SidebarProps['projectListProps'],
  t,
  ...overrides,
});

test('archive disclosures hide only their own sessions and keep workspace restore accessible', () => {
  const onRestoreArchivedProject = vi.fn();
  const onRestoreArchivedSession = vi.fn();
  const props = archiveProps({
    archivedProjects: [
      {
        projectId: 'saved',
        displayName: 'Saved workspace',
        fullPath: '/tmp/saved',
        isArchived: true,
        sessions: [{ id: 'saved-session', summary: 'Workspace session' }],
      },
      {
        projectId: 'empty',
        displayName: 'Empty workspace',
        fullPath: '/tmp/empty',
        isArchived: true,
      },
    ],
    archivedSessions: [{
      sessionId: 'archived-session',
      provider: 'codex',
      projectId: null,
      projectPath: '/tmp/project with spaces',
      projectDisplayName: 'Open workspace',
      sessionTitle: 'Individually archived session',
      createdAt: null,
      updatedAt: null,
      lastActivity: null,
      isProjectArchived: false,
    }],
    archivedSessionsCount: 3,
    onRestoreArchivedProject,
    onRestoreArchivedSession,
  });
  const { rerender } = render(<SidebarContent {...props} />);

  const savedToggle = screen.getByRole('button', { name: 'Collapse Saved workspace', expanded: true });
  const openToggle = screen.getByRole('button', { name: 'Collapse Open workspace', expanded: true });
  const savedSessions = document.getElementById(savedToggle.getAttribute('aria-controls') ?? '');
  const openSessions = document.getElementById(openToggle.getAttribute('aria-controls') ?? '');
  assert.ok(savedSessions?.contains(screen.getByRole('button', { name: /^Claude Workspace session/ })));
  assert.ok(openSessions?.contains(screen.getByRole('button', { name: /^Codex Individually archived session/ })));
  assert.notEqual(savedSessions, openSessions);
  assert.equal(screen.queryByRole('button', { name: /^(Collapse|Expand) Empty workspace$/ }), null);

  fireEvent.click(savedToggle);
  assert.equal(screen.getByRole('button', { name: 'Expand Saved workspace', expanded: false }), savedToggle);
  assert.equal(screen.queryByRole('button', { name: /^Claude Workspace session/ }), null);
  assert.ok(screen.getByText('/tmp/saved'));
  fireEvent.click(screen.getByRole('button', { name: 'Restore workspace: Saved workspace' }));
  assert.deepEqual(onRestoreArchivedProject.mock.calls, [['saved']]);
  assert.ok(screen.getByRole('button', { name: /^Codex Individually archived session/ }));

  fireEvent.click(openToggle);
  assert.equal(screen.queryByRole('button', { name: /^Codex Individually archived session/ }), null);
  assert.equal(screen.queryByRole('button', { name: 'Restore session: Individually archived session' }), null);
  rerender(<SidebarContent {...props} archivedProjects={[]} searchFilter="open" />);
  rerender(<SidebarContent {...props} />);
  assert.ok(screen.getByRole('button', { name: 'Expand Saved workspace', expanded: false }));
  fireEvent.click(screen.getByRole('button', { name: 'Expand Open workspace', expanded: false }));
  fireEvent.click(screen.getByRole('button', { name: 'Restore session: Individually archived session' }));
  assert.deepEqual(onRestoreArchivedSession.mock.calls, [['archived-session']]);
  fireEvent.click(screen.getByRole('button', { name: 'Expand Saved workspace', expanded: false }));
  assert.ok(screen.getByRole('button', { name: /^Claude Workspace session/ }));
});

test('in Claude-only mode a Shift-click range skips the sessions of a folded archive project', () => {
  otherAgents.shown = false;
  const archived = (sessionId: string, project: string): ArchivedSessionListItem => ({
    sessionId,
    provider: 'claude',
    projectId: project,
    projectPath: `/tmp/${project}`,
    projectDisplayName: project,
    sessionTitle: `Session ${sessionId}`,
    createdAt: null,
    updatedAt: null,
    lastActivity: null,
    isProjectArchived: false,
  });
  const onSetSessionSelection = vi.fn();
  const props = archiveProps({
    archivedSessions: [archived('first', 'alpha'), archived('hidden', 'beta'), archived('last', 'gamma')],
    archivedSessionsCount: 3,
    projectListProps: {
      activeRename: null,
      currentTime: new Date(),
      sessionSelection: { projectId: ARCHIVED_SESSIONS_SELECTION_SCOPE, sessionIds: new Set<string>() },
      onSetSessionSelection,
      onToggleSessionSelected: noop,
      onCancelSessionSelection: noop,
    } as unknown as SidebarProps['projectListProps'],
  });
  render(<SidebarContent {...props} />);

  fireEvent.click(screen.getByRole('button', { name: 'Collapse beta', expanded: true }));
  fireEvent.click(screen.getByRole('checkbox', { name: /^Session first/ }), { ctrlKey: true });
  fireEvent.click(screen.getByRole('checkbox', { name: /^Session last/ }), { shiftKey: true });

  assert.deepEqual(
    onSetSessionSelection.mock.calls.map(([selection]) => [...selection.sessionIds]),
    [['first', 'last']],
    'the range runs over the rows on screen, not the folded project',
  );
});
