import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';

/**
 * A tab's code starts loading when the pointer reaches its button, a finger
 * lands on it or it takes focus, ahead of the click that opens it.
 */

const prefetchWorkspacePanel = vi.fn();

vi.mock('@/modules/project-workspace/utils/workspacePanelLoaders', () => ({
  prefetchWorkspacePanel: (tab: string) => prefetchWorkspacePanel(tab),
}));

vi.mock('@/modules/plugins', () => ({
  usePlugins: () => ({ plugins: [] }),
  PluginIcon: () => null,
}));

beforeEach(() => {
  prefetchWorkspacePanel.mockReset();
});

test('reaching for a tab starts its code loading before it is clicked', async () => {
  const { default: WorkspaceTabs } = await import('@/modules/project-workspace/WorkspaceTabs');
  const setActiveTab = vi.fn();
  render(
    <WorkspaceTabs activeTab="chat" setActiveTab={setActiveTab} shouldShowTasksTab={false} shouldShowBrowserTab={false} />,
  );

  fireEvent.pointerEnter(screen.getByRole('tab', { name: 'Shell' }));
  fireEvent.pointerDown(screen.getByRole('tab', { name: 'Git' }));
  fireEvent.focus(screen.getByRole('tab', { name: 'Files' }));

  assert.deepEqual(prefetchWorkspacePanel.mock.calls, [['shell'], ['git'], ['files']]);
  assert.equal(setActiveTab.mock.calls.length, 0);
});
