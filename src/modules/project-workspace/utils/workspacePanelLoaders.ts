import type { AppTab } from '@/shared/types';

/**
 * The code of the workspace tabs other than Chat, which WorkspaceMain loads on
 * first open (React.lazy) rather than with the app shell. Kept here so the
 * tab bar can start a tab's load as the user reaches for it.
 */

export const loadFileTree = () => import('@/modules/file-tree');
export const loadStandaloneShell = () => import('@/modules/standalone-shell');
export const loadGitPanel = () => import('@/modules/git-panel');

/**
 * Fetched by WorkspaceMain once the workspace has settled. The shell is left
 * out: its terminal is the largest chunk by far and running it is a long task
 * on a phone, so it is only fetched when its tab is reached for.
 */
export const IDLE_PREFETCHED_PANELS = [loadFileTree, loadGitPanel];

const LOADER_BY_TAB: Partial<Record<AppTab, () => Promise<unknown>>> = {
  files: loadFileTree,
  shell: loadStandaloneShell,
  git: loadGitPanel,
};

/**
 * Used by WorkspaceTabs when the pointer reaches a tab or it takes focus:
 * starts that tab's code loading, so a click a moment later finds it loaded or
 * on its way. A failed load is left for the tab's own load to retry and report.
 */
export function prefetchWorkspacePanel(tab: AppTab): void {
  LOADER_BY_TAB[tab]?.().catch(() => undefined);
}
