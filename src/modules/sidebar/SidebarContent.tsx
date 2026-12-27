import { useId, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { Activity, Archive, CheckSquare, ChevronRight, Folder, MessageSquare, Pin, RotateCcw, Search, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import { LLMProviderLogo, ScrollArea } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { ArchivedProjectListItem, ArchivedSessionListItem, ConversationSearchResults, LLMProvider, Project, RecentConversationListItem, ReleaseInfo, SearchProgress, SessionRowActions, SidebarProjectListProps, SidebarSearchMode } from '@/shared/types';
import { formatCompactAge, getAllSessions } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import SidebarFooter from '@/modules/sidebar/SidebarFooter';
import SidebarHeader from '@/modules/sidebar/SidebarHeader';
import SidebarProjectList from '@/modules/sidebar/SidebarProjectList';
import SidebarNewConversation from '@/modules/sidebar/SidebarNewConversation';
import SidebarRecentConversations from '@/modules/sidebar/SidebarRecentConversations';
import SidebarBulkActions from '@/modules/sidebar/SidebarBulkActions';
import { useSidebarBulkSelection } from '@/modules/sidebar/hooks/useSidebarBulkSelection';
import { ARCHIVED_SESSIONS_SELECTION_SCOPE } from '@/modules/sidebar/utils/sidebarSelectionScopes';
import { dragSelectRowProps } from '@/modules/sidebar/hooks/useSidebarDragSelect';
import SidebarPinnedSessions from '@/modules/sidebar/SidebarPinnedSessions';
import SessionOptions from '@/modules/sidebar/SessionOptions';
import { useSessionPins } from '@/modules/sidebar/hooks/useSessionPins';

function HighlightedSnippet({ snippet, highlights }: { snippet: string; highlights: { start: number; end: number }[] }) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const h of highlights) {
    if (h.start > cursor) {
      parts.push(snippet.slice(cursor, h.start));
    }
    parts.push(
      <mark key={h.start} className="rounded-sm bg-yellow-200 px-0.5 text-foreground dark:bg-yellow-800">
        {snippet.slice(h.start, h.end)}
      </mark>
    );
    cursor = h.end;
  }
  if (cursor < snippet.length) {
    parts.push(snippet.slice(cursor));
  }
  return (
    <span className="min-w-0 flex-1 break-words text-xs leading-relaxed text-muted-foreground">
      {parts}
    </span>
  );
}

type SearchResultOptionsProps = {
  sessionId: string;
  sessionName: string;
  provider: string;
  openAt: { x: number; y: number } | null;
  showOnTouch: boolean;
  sessionActions: SessionRowActions;
  className: string;
  t: TFunction;
};

/**
 * A conversation search result's "⋯" menu: the session row's own SessionOptions
 * with only Pin/Unpin and copying the session id. Renaming, forking, bulk
 * selection, archiving and deleting stay on the session's row in the Projects
 * and Conversations lists, which own that state; a result list built from a
 * query is the wrong place to edit the session itself.
 */
function SearchResultOptions({ sessionId, sessionName, provider, openAt, showOnTouch, sessionActions, className, t }: SearchResultOptionsProps) {
  return (
    <SessionOptions
      className={className}
      sessionId={sessionId}
      sessionName={sessionName}
      // Search results carry the provider id as a plain string from the server.
      provider={provider as LLMProvider}
      // No project, no rename; nothing else here edits the row, so the rename
      // callbacks are never reached.
      projectId={null}
      isProcessing={false}
      isEditing={false}
      renameDraft=""
      onRenameDraftChange={sessionActions.onRenameDraftChange}
      onStartEditingSession={sessionActions.onStartEditingSession}
      onCancelEditingSession={sessionActions.onCancelEditingSession}
      onSaveEditingSession={sessionActions.onSaveEditingSession}
      onArchiveSession={sessionActions.onArchiveSession}
      onDeleteSession={sessionActions.onDeleteSession}
      canDelete={false}
      openAt={openAt}
      showOnTouch={showOnTouch}
      t={t}
    />
  );
}

/** The Projects row's pin glyph, beside a search result's title once that session is pinned. */
function PinnedGlyph({ t }: { t: TFunction }) {
  return (
    <Pin
      role="img"
      aria-label={t('pinned.label', 'Pinned')}
      className="h-3 w-3 flex-shrink-0 rotate-45 text-muted-foreground/70"
    />
  );
}

type ArchivedSessionGroup = {
  key: string;
  projectId: string | null;
  projectDisplayName: string;
  projectPath: string | null;
  isProjectArchived: boolean;
  sessions: ArchivedSessionListItem[];
  latestActivity: string | null;
};

/**
 * Groups archived sessions by project metadata so the archive view preserves
 * the same mental model as the active sidebar: projects first, then sessions.
 */
function groupArchivedSessionsByProject(sessions: ArchivedSessionListItem[]): ArchivedSessionGroup[] {
  const groups = new Map<string, ArchivedSessionGroup>();

  for (const session of sessions) {
    const key = session.projectId ?? session.projectPath ?? `session:${session.sessionId}`;
    const existingGroup = groups.get(key);

    if (existingGroup) {
      existingGroup.sessions.push(session);
      if (!existingGroup.latestActivity || (session.lastActivity && session.lastActivity > existingGroup.latestActivity)) {
        existingGroup.latestActivity = session.lastActivity;
      }
      continue;
    }

    groups.set(key, {
      key,
      projectId: session.projectId,
      projectDisplayName: session.projectDisplayName,
      projectPath: session.projectPath,
      isProjectArchived: session.isProjectArchived,
      sessions: [session],
      latestActivity: session.lastActivity,
    });
  }

  return [...groups.values()].sort((groupA, groupB) => {
    const a = groupA.latestActivity ?? '';
    const b = groupB.latestActivity ?? '';
    return b.localeCompare(a);
  });
}

type SidebarContentProps = {
  isMobile: boolean;
  isLoading: boolean;
  projects: Project[];
  /** The same projects in the order the Projects tab lists them: starred first, then the chosen sort. */
  sortedProjects: Project[];
  runningSessionsCount: number;
  archivedProjects: ArchivedProjectListItem[];
  archivedSessions: ArchivedSessionListItem[];
  archivedSessionsCount: number;
  isArchivedSessionsLoading: boolean;
  recentConversations: RecentConversationListItem[];
  recentConversationsTotal: number;
  recentConversationsHasMore: boolean;
  isRecentConversationsLoading: boolean;
  isLoadingMoreRecentConversations: boolean;
  recentConversationsError: boolean;
  /** The recent conversations have been answered at least once, with a list or an error. */
  hasRecentConversationsSettled: boolean;
  searchFilter: string;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  searchMode: SidebarSearchMode;
  onSearchModeChange: (mode: SidebarSearchMode) => void;
  conversationResults: ConversationSearchResults | null;
  isSearching: boolean;
  searchProgress: SearchProgress | null;
  onRestoreArchivedProject: (projectId: string) => void;
  onLoadMoreRecentConversations: () => void;
  onRetryRecentConversations: () => void;
  onArchivedSessionClick: (session: ArchivedSessionListItem) => void;
  onRestoreArchivedSession: (sessionId: string) => void;
  /** The Archive tab's bulk Restore. */
  onRestoreArchivedSessions: (sessionIds: string[]) => void;
  onDeleteArchivedSession: (session: ArchivedSessionListItem) => void;
  // Conversation result clicks pass back the DB projectId (or null when the
  // server couldn't resolve it). Consumers must handle the null case.
  onConversationResultClick: (projectId: string | null, sessionId: string, provider: string, messageTimestamp?: string | null, messageSnippet?: string | null) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  onCreateProject: () => void;
  onCollapseSidebar: () => void;
  updateAvailable: boolean;
  restartRequired: boolean;
  releaseInfo: ReleaseInfo | null;
  latestVersion: string | null;
  onShowVersionModal: () => void;
  onShowSettings: () => void;
  projectListProps: SidebarProjectListProps;
  t: TFunction;
};

/** Rendered by Sidebar as the expanded panel body: header, project list, conversation/archive search results, recent conversations and footer. */
export default function SidebarContent({
  isMobile,
  isLoading,
  projects,
  sortedProjects,
  runningSessionsCount,
  archivedProjects,
  archivedSessions,
  archivedSessionsCount,
  isArchivedSessionsLoading,
  recentConversations,
  recentConversationsTotal,
  recentConversationsHasMore,
  isRecentConversationsLoading,
  isLoadingMoreRecentConversations,
  recentConversationsError,
  hasRecentConversationsSettled,
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  searchMode,
  onSearchModeChange,
  conversationResults,
  isSearching,
  searchProgress,
  onRestoreArchivedProject,
  onLoadMoreRecentConversations,
  onRetryRecentConversations,
  onArchivedSessionClick,
  onRestoreArchivedSession,
  onRestoreArchivedSessions,
  onDeleteArchivedSession,
  onConversationResultClick,
  onRefresh,
  isRefreshing,
  onCreateProject,
  onCollapseSidebar,
  updateAvailable,
  restartRequired,
  releaseInfo,
  latestVersion,
  onShowVersionModal,
  onShowSettings,
  projectListProps,
  t,
}: SidebarContentProps) {
  // Archive projects the user folded shut, kept while the archive is filtered or
  // reloaded so a project's disclosure choice survives a search.
  const [collapsedArchiveProjects, setCollapsedArchiveProjects] = useState(() => new Set<string>());
  // Prefix for the ids that tie each archive disclosure to the sessions it hides.
  const archiveId = useId();
  const showConversationSearch = searchMode === 'conversations' && searchFilter.trim().length >= 2;
  // Marks pinned search results; absent outside the Sidebar's pin provider.
  const pins = useSessionPins();
  // The search result last right-clicked (keyed by its section, since a session
  // can match by title and by contents) and where: its "⋯" menu opens there.
  const [searchResultMenu, setSearchResultMenu] = useState<{ key: string; point: { x: number; y: number } } | null>(null);
  const openSearchResultMenu = (key: string) => (event: MouseEvent) => {
    event.preventDefault();
    setSearchResultMenu({ key, point: { x: event.clientX, y: event.clientY } });
  };
  const searchResultMenuAt = (key: string) => (searchResultMenu?.key === key ? searchResultMenu.point : null);
  // Search results mark the open session like the session rows do; on a touch
  // screen that is also the one result whose "⋯" button shows.
  const selectedSessionId = projectListProps.selectedSession?.id ? String(projectListProps.selectedSession.id) : null;
  const hasSearchResults = Boolean(
    conversationResults
    && (conversationResults.titleResults.length > 0 || conversationResults.results.length > 0),
  );
  const groupedArchivedSessions = groupArchivedSessionsByProject(archivedSessions);
  const visibleArchivedItemsCount = archivedProjects.length + archivedSessions.length;

  // Bulk selection of archived sessions, in the order they are shown. Archived
  // workspaces are restored as a whole, so their sessions are not selectable.
  const { sessionSelection, onCancelSessionSelection } = projectListProps;
  const archivedSelection = useSidebarBulkSelection({
    scopeId: ARCHIVED_SESSIONS_SELECTION_SCOPE,
    selectableIds: groupedArchivedSessions.flatMap((group) => group.sessions.map((session) => session.sessionId)),
    // A folded archive project hides its sessions, so a Shift-click range or a
    // finger drag never ticks a session the user cannot see.
    rangeIds: groupedArchivedSessions
      .filter((group) => !collapsedArchiveProjects.has(group.key))
      .flatMap((group) => group.sessions.map((session) => session.sessionId)),
    selectedIds: searchMode === 'archived' && sessionSelection?.projectId === ARCHIVED_SESSIONS_SELECTION_SCOPE
      ? sessionSelection.sessionIds
      : null,
    openSessionId: null,
    onSetSelection: projectListProps.onSetSessionSelection,
    onToggleSelected: projectListProps.onToggleSessionSelected,
    onCancelSelection: onCancelSessionSelection,
  });
  const isSelectingArchived = archivedSelection.isSelecting;
  const archivedSelectedIds = archivedSelection.effectiveSelectedIds;
  const isRenamingOnMobile = isMobile && projectListProps.activeRename !== null;

  const archiveSessionsId = (projectKey: string) => `${archiveId}-${encodeURIComponent(projectKey)}`;

  /**
   * An archive card's project name and session count. With sessions under it,
   * the name is the disclosure that folds them, as a project row in the
   * Projects tab is: a chevron before the name and the whole line clickable.
   * It keeps the card's right edge for Restore, so long names keep their room.
   */
  const renderArchiveProjectHeading = (projectKey: string, projectName: string, sessionCount: number) => {
    if (sessionCount === 0) {
      return (
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="truncate text-[13px] font-medium text-foreground">{projectName}</h3>
        </div>
      );
    }

    const isExpanded = !collapsedArchiveProjects.has(projectKey);
    const label = isExpanded
      ? t('archived.collapseProject', { project: projectName })
      : t('archived.expandProject', { project: projectName });
    return (
      <h3 className="text-[13px] font-medium text-foreground">
        <button
          type="button"
          className="-mx-1 flex w-[calc(100%+0.5rem)] min-w-0 items-center gap-1 rounded-md px-1 text-left hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-expanded={isExpanded}
          aria-controls={archiveSessionsId(projectKey)}
          aria-label={label}
          title={label}
          onClick={() => {
            setCollapsedArchiveProjects((previous) => {
              const next = new Set(previous);
              if (next.has(projectKey)) {
                next.delete(projectKey);
              } else {
                next.add(projectKey);
              }
              return next;
            });
          }}
        >
          <ChevronRight
            className={cn('h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-transform duration-150', isExpanded && 'rotate-90')}
            aria-hidden
          />
          <span className="min-w-0 truncate">{projectName}</span>
          <span className="flex-shrink-0 rounded-md bg-muted/60 px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
            {sessionCount}
          </span>
        </button>
      </h3>
    );
  };

  return (
    <div
      className="flex h-full flex-col bg-sidebar w-full select-none"
      style={{}}
    >
      <SidebarHeader
        isMobile={isMobile}
        isLoading={isLoading}
        projectsCount={projects.length}
        runningSessionsCount={runningSessionsCount}
        archivedSessionsCount={archivedSessionsCount}
        isArchivedSessionsLoading={isArchivedSessionsLoading}
        searchFilter={searchFilter}
        onSearchFilterChange={onSearchFilterChange}
        onClearSearchFilter={onClearSearchFilter}
        searchMode={searchMode}
        onSearchModeChange={onSearchModeChange}
        onRefresh={onRefresh}
        isRefreshing={isRefreshing}
        onCreateProject={onCreateProject}
        onCollapseSidebar={onCollapseSidebar}
        t={t}
      />

      <ScrollArea className="flex-1 overflow-y-auto overscroll-contain px-1.5 py-2">
        {searchMode === 'conversations' && !searchFilter.trim() && (
          <SidebarNewConversation
            projects={sortedProjects}
            selectedProject={projectListProps.selectedProject}
            recentConversations={recentConversations}
            hasLoadedRecentConversations={hasRecentConversationsSettled}
            onNewSession={projectListProps.onNewSession}
            onShowAllProjects={() => onSearchModeChange('projects')}
            t={t}
          />
        )}
        {/* Only the pin error notice; it stays during a conversation search, where results can be pinned. */}
        {(searchMode === 'projects' || searchMode === 'conversations') && <SidebarPinnedSessions t={t} />}
        {showConversationSearch ? (
          isSearching && !conversationResults ? (
            <div className="px-4 text-center py-8">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-lg bg-muted mb-3">
                <div className="h-6 w-6 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" />
              </div>
              <p className="text-sm text-muted-foreground">{t('search.searching')}</p>
              {searchProgress && (
                <p className="mt-1 text-xs text-muted-foreground/60">
                  {t('search.projectsScanned', { count: searchProgress.scannedProjects })}/{searchProgress.totalProjects}
                </p>
              )}
            </div>
          ) : !isSearching && conversationResults && !hasSearchResults ? (
            <div className="px-4 text-center py-8">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-lg bg-muted mb-3">
                <Search className="h-6 w-6 text-muted-foreground" />
              </div>
              <h3 className="text-base font-medium text-foreground mb-1">{t('search.noResults')}</h3>
              <p className="text-sm text-muted-foreground">{t('search.tryDifferentQuery')}</p>
            </div>
          ) : conversationResults && (hasSearchResults || isSearching) ? (
            <div className="space-y-4 px-2" aria-live="polite">
              {conversationResults.titleResults.length > 0 && (
                <section className="space-y-1" aria-labelledby="session-title-results-heading">
                  <div className="flex items-center justify-between px-1 py-0.5">
                    <h3
                      id="session-title-results-heading"
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      {t('search.sessionTitles', 'Session')}
                    </h3>
                    <span className="text-[10px] tabular-nums text-muted-foreground/70">
                      {conversationResults.titleResults.length}
                    </span>
                  </div>

                  {conversationResults.titleResults.map((session) => {
                    const age = formatCompactAge(session.lastActivity, projectListProps.currentTime);
                    const menuKey = `title:${session.sessionId}`;
                    const isOpenSession = selectedSessionId === session.sessionId;

                    return (
                      <div key={`${session.provider}-${session.sessionId}`} className="group relative">
                        <button
                          type="button"
                          className={cn(
                            'flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-2 pr-11 text-left transition-colors',
                            isOpenSession ? 'bg-accent' : 'hover:bg-accent/60',
                          )}
                          onClick={() => onConversationResultClick(
                            session.projectId,
                            session.sessionId,
                            session.provider,
                          )}
                          onContextMenu={openSearchResultMenu(menuKey)}
                        >
                          <span className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md bg-muted/60">
                            <LLMProviderLogo provider={session.provider} className="h-3.5 w-3.5" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate text-[13px] font-normal leading-4 text-foreground">
                                {session.sessionTitle}
                              </span>
                              {pins?.pinnedIds.has(session.sessionId) && <PinnedGlyph t={t} />}
                            </span>
                            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[10px] leading-3 text-muted-foreground">
                              <span className="truncate">{session.projectDisplayName}</span>
                              {age && (
                                <>
                                  <span className="flex-shrink-0 text-muted-foreground/40">·</span>
                                  <time className="flex-shrink-0 tabular-nums" dateTime={session.lastActivity ?? undefined}>
                                    {age}
                                  </time>
                                </>
                              )}
                            </span>
                          </span>
                        </button>
                        <SearchResultOptions
                          className="absolute inset-y-0 right-2"
                          sessionId={session.sessionId}
                          sessionName={session.sessionTitle}
                          provider={session.provider}
                          openAt={searchResultMenuAt(menuKey)}
                          showOnTouch={isOpenSession}
                          sessionActions={projectListProps}
                          t={t}
                        />
                      </div>
                    );
                  })}
                </section>
              )}

              {(conversationResults.results.length > 0 || isSearching) && (
                <section className="space-y-3" aria-labelledby="conversation-content-results-heading">
                  <div className="flex items-center justify-between px-1 py-0.5">
                    <h3
                      id="conversation-content-results-heading"
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      {t('search.conversationContents', 'Session contents')}
                    </h3>
                    <span className="text-[10px] tabular-nums text-muted-foreground/70">
                      {t('search.matches', { count: conversationResults.totalMatches })}
                    </span>
                  </div>

                  {isSearching && searchProgress && (
                    <div className="space-y-1.5 px-1">
                      <div className="flex items-center justify-end gap-1.5">
                        <div className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-muted-foreground/40 border-t-primary" />
                        <p className="text-[10px] text-muted-foreground/60">
                          {searchProgress.scannedProjects}/{searchProgress.totalProjects}
                        </p>
                      </div>
                      <div className="h-0.5 overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-primary/60 transition-all duration-300"
                          style={{
                            width: `${searchProgress.totalProjects > 0
                              ? Math.round((searchProgress.scannedProjects / searchProgress.totalProjects) * 100)
                              : 0}%`,
                          }}
                        />
                      </div>
                    </div>
                  )}

                  {conversationResults.results.map((projectResult) => (
                    <div key={projectResult.projectName} className="space-y-1">
                      <div className="flex items-center gap-1.5 px-1 py-1">
                        <Folder className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
                        <span className="truncate text-xs font-normal text-foreground">
                          {projectResult.projectDisplayName}
                        </span>
                      </div>
                      {projectResult.sessions.map((session) => {
                        const provider = session.provider || session.matches[0]?.provider || 'claude';
                        const menuKey = `contents:${projectResult.projectId ?? projectResult.projectName}:${session.sessionId}`;
                        const isOpenSession = selectedSessionId === session.sessionId;

                        return (
                          <div key={`${projectResult.projectId ?? projectResult.projectName}-${session.sessionId}`} className="group relative">
                            <button
                              type="button"
                              className={cn(
                                'w-full rounded-md px-2 py-2 text-left transition-colors',
                                isOpenSession ? 'bg-accent' : 'hover:bg-accent/50',
                              )}
                              onClick={() => onConversationResultClick(
                                // Pass the DB projectId (preferred) so the parent can
                                // cross-reference with the loaded projects list.
                                projectResult.projectId,
                                session.sessionId,
                                provider,
                                session.matches[0]?.timestamp,
                                session.matches[0]?.snippet
                              )}
                              onContextMenu={openSearchResultMenu(menuKey)}
                            >
                              {/* Right padding keeps the title clear of the "⋯" button beside it. */}
                              <div className="mb-1 flex min-h-5 items-center gap-1.5 pr-8">
                                <MessageSquare className="h-3 w-3 flex-shrink-0 text-primary" />
                                <span className="truncate text-xs font-normal text-foreground">
                                  {session.sessionSummary}
                                </span>
                                {pins?.pinnedIds.has(session.sessionId) && <PinnedGlyph t={t} />}
                                {session.provider && session.provider !== 'claude' && (
                                  <span className="flex-shrink-0 rounded bg-muted px-1 py-0.5 text-[9px] uppercase text-muted-foreground">
                                    {session.provider}
                                  </span>
                                )}
                              </div>
                              <div className="space-y-1 pl-4">
                                {session.matches.map((match, idx) => (
                                  <div key={idx} className="flex items-start gap-1">
                                    <span className="mt-0.5 flex-shrink-0 text-[10px] font-normal uppercase text-muted-foreground/60">
                                      {match.role === 'user' ? 'U' : 'A'}
                                    </span>
                                    <HighlightedSnippet
                                      snippet={match.snippet}
                                      highlights={match.highlights}
                                    />
                                  </div>
                                ))}
                              </div>
                            </button>
                            {/* Level with the title line, not centred on the snippets. */}
                            <SearchResultOptions
                              className="absolute right-2 top-1"
                              sessionId={session.sessionId}
                              sessionName={session.sessionSummary}
                              provider={provider}
                              openAt={searchResultMenuAt(menuKey)}
                              showOnTouch={isOpenSession}
                              sessionActions={projectListProps}
                              t={t}
                            />
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </section>
              )}
            </div>
          ) : null
        ) : searchMode === 'conversations' ? (
          <SidebarRecentConversations
            groupPinned={!searchFilter.trim()}
            conversations={recentConversations}
            total={recentConversationsTotal}
            hasMore={recentConversationsHasMore}
            isLoading={isRecentConversationsLoading}
            isLoadingMore={isLoadingMoreRecentConversations}
            hasError={recentConversationsError}
            selectedSession={projectListProps.selectedSession}
            currentTime={projectListProps.currentTime}
            sessionActions={projectListProps}
            bulkSelection={projectListProps}
            onConversationSelect={onConversationResultClick}
            onLoadMore={onLoadMoreRecentConversations}
            onRetry={onRetryRecentConversations}
            t={t}
          />
        ) : searchMode === 'running' ? (
          projectListProps.filteredProjects.length === 0 ? (
            <div className="px-4 text-center py-8">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-lg border border-border/70 bg-muted/50 mb-3">
                <Activity className="h-6 w-6 text-muted-foreground" />
              </div>
              <h3 className="text-base font-medium text-foreground mb-1">
                {t('running.emptyTitle', 'No sessions running')}
              </h3>
              <p className="text-sm text-muted-foreground">
                {runningSessionsCount > 0
                  ? t('running.noMatchingSessions', 'No running sessions match this search.')
                  : t('running.emptyDescription', 'Active work will appear here while a provider is processing.')}
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="mx-2 flex items-center justify-between rounded-lg border border-border/60 bg-card/50 px-3 py-2 shadow-sm">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="flex h-6 w-6 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                    <Activity className="h-3.5 w-3.5" />
                  </span>
                  <span className="truncate text-xs font-normal text-foreground">
                    {t('running.title', 'Running now')}
                  </span>
                </div>
                <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-normal text-emerald-700 dark:text-emerald-300">
                  {runningSessionsCount}
                </span>
              </div>
              {/* View only: running sessions open and their ids copy, but
                  nothing here renames, deletes, pins or starts a session. It
                  lists only what runs, so pins on older pages stay out. */}
              <SidebarProjectList {...projectListProps} readOnly includeOffPagePins={false} />
            </div>
          )
        ) : searchMode === 'archived' ? (
          isArchivedSessionsLoading ? (
            <div className="space-y-2 px-2 py-1" aria-live="polite" aria-busy="true">
              <div className="flex items-center gap-2 px-1 py-2">
                <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-muted/70">
                  <div className="h-3.5 w-3.5 animate-spin rounded-full border-[1.5px] border-muted-foreground/40 border-t-muted-foreground" />
                </div>
                <div>
                  <h3 className="text-xs font-medium text-foreground">
                    {t('archived.loadingTitle', 'Loading archive...')}
                  </h3>
                  <p className="text-[11px] text-muted-foreground">
                    {t('archived.loadingDescription', 'Fetching hidden workspaces and sessions you can restore later.')}
                  </p>
                </div>
              </div>
              {[0, 1].map((skeleton) => (
                <div key={skeleton} className="animate-pulse rounded-xl border border-border/50 bg-card/40 p-3">
                  <div className="flex items-center gap-2.5">
                    <div className="h-8 w-8 rounded-lg bg-muted" />
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="h-3 w-2/3 rounded bg-muted" />
                      <div className="h-2.5 w-5/6 rounded bg-muted/70" />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : archivedProjects.length === 0 && groupedArchivedSessions.length === 0 ? (
            <div className="px-3 py-8 text-center">
              <div className="mx-auto max-w-[240px] rounded-2xl border border-dashed border-border/80 bg-muted/20 px-5 py-7">
                <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-border/70 bg-background shadow-sm">
                  <Archive className="h-[18px] w-[18px] text-muted-foreground" />
                </div>
                <h3 className="text-sm font-medium text-foreground">
                  {archivedSessionsCount > 0
                    ? t('archived.noMatchingSessions', 'No matching archived items')
                    : t('archived.emptyTitle', 'No archived items')}
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                  {archivedSessionsCount > 0
                    ? t('archived.tryDifferentSearch', 'Try a different search term.')
                    : t('archived.emptyDescription', 'Archived workspaces and sessions will appear here when you hide them from the active list.')}
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5 px-2 pb-3">
              <div className="flex items-center justify-between px-1 pb-0.5 pt-0.5">
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground">
                    <Archive className="h-3.5 w-3.5" />
                  </span>
                  <div>
                    <h2 className="text-xs font-medium leading-none text-foreground">
                      {t('archived.title', 'Archive')}
                    </h2>
                    <p className="mt-1 text-[10px] leading-none text-muted-foreground">
                      {t('archived.restoreHint', 'Restore items whenever you need them')}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  {groupedArchivedSessions.length > 0 && !isSelectingArchived && (
                    <button
                      type="button"
                      className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                      onClick={archivedSelection.startSelecting}
                    >
                      <CheckSquare className="h-3 w-3" />
                      {t('archived.select', 'Select')}
                    </button>
                  )}
                  <span
                    className="rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-[10px] tabular-nums text-muted-foreground"
                    title={visibleArchivedItemsCount !== archivedSessionsCount
                      ? `${visibleArchivedItemsCount} of ${archivedSessionsCount}`
                      : undefined}
                  >
                    {visibleArchivedItemsCount !== archivedSessionsCount
                      ? `${visibleArchivedItemsCount}/${archivedSessionsCount}`
                      : archivedSessionsCount}
                  </span>
                </div>
              </div>
              {/* Started from the Select button (or Ctrl/Cmd/Shift-click), so
                  the toolbar shows on every screen rather than a right-click menu. */}
              {isSelectingArchived && (
                <SidebarBulkActions
                  isTouchScreen
                  selectedCount={archivedSelectedIds.length}
                  actions={[
                    {
                      key: 'restore',
                      label: t('archived.restoreSelected', { count: archivedSelectedIds.length, defaultValue: 'Restore {{count}}' }),
                      menuLabel: `Restore ${archivedSelectedIds.length}`,
                      icon: RotateCcw,
                      onSelect: () => onRestoreArchivedSessions(archivedSelectedIds),
                    },
                    {
                      key: 'delete',
                      label: t('sessions.deleteSelected', { count: archivedSelectedIds.length }),
                      menuLabel: `Delete ${archivedSelectedIds.length}`,
                      icon: Trash2,
                      isDanger: true,
                      onSelect: () => projectListProps.onDeleteSelectedSessions(archivedSelectedIds, { isArchived: true }),
                    },
                  ]}
                  selectAllLabel={archivedSelection.allSelected ? t('sessions.clearSelection') : t('sessions.selectAll')}
                  selectAllDisabled={groupedArchivedSessions.length === 0}
                  onToggleSelectAll={archivedSelection.toggleSelectAll}
                  onCancel={onCancelSessionSelection}
                  bulkMenuAt={null}
                  t={t}
                />
              )}
              {archivedProjects.map((project) => {
                const projectSessions = getAllSessions(project);

                return (
                  <section
                    key={project.projectId}
                    className="group/archive overflow-hidden rounded-xl border border-border/70 bg-card/45 shadow-[0_1px_0_hsl(var(--border)/0.2)] transition-colors hover:border-border"
                  >
                    <div className="flex items-center gap-2.5 px-2.5 py-2.5">
                      <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/45 text-muted-foreground">
                        <Folder className="h-4 w-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        {renderArchiveProjectHeading(project.projectId, project.displayName, projectSessions.length)}
                        <p className="mt-0.5 truncate text-[11px] text-muted-foreground/70" title={project.fullPath}>
                          {project.fullPath}
                        </p>
                      </div>
                      <button
                        className="flex h-7 flex-shrink-0 items-center gap-1.5 rounded-lg border border-emerald-600/15 bg-emerald-500/10 px-2 text-[10px] font-medium text-emerald-700 transition-all hover:border-emerald-600/25 hover:bg-emerald-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 dark:text-emerald-300"
                        onClick={() => onRestoreArchivedProject(project.projectId)}
                        title={t('archived.restoreProject', 'Restore workspace')}
                        aria-label={`${t('archived.restoreProject', 'Restore workspace')}: ${project.displayName}`}
                      >
                        <RotateCcw className="h-3 w-3" />
                        {t('archived.restoreAction', 'Restore')}
                      </button>
                    </div>
                    {projectSessions.length > 0 && (
                      <div
                        id={archiveSessionsId(project.projectId)}
                        hidden={collapsedArchiveProjects.has(project.projectId)}
                        className="border-t border-border/45 bg-muted/[0.08]"
                      >
                        {projectSessions.map((session) => (
                          <button
                            key={String(session.id)}
                            className="flex w-full items-center gap-2.5 border-b border-border/35 px-2.5 py-2 text-left transition-colors last:border-b-0 hover:bg-accent/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            onClick={() => onArchivedSessionClick({
                              sessionId: String(session.id),
                              provider: session.__provider,
                              projectId: project.projectId,
                              projectPath: project.fullPath,
                              projectDisplayName: project.displayName,
                              sessionTitle:
                                (typeof session.summary === 'string' && session.summary.trim().length > 0
                                  ? session.summary
                                  : typeof session.name === 'string' && session.name.trim().length > 0
                                    ? session.name
                                    : String(session.id)),
                              createdAt: typeof session.created_at === 'string' ? session.created_at : null,
                              updatedAt: typeof session.updated_at === 'string' ? session.updated_at : null,
                              lastActivity:
                                typeof session.lastActivity === 'string'
                                  ? session.lastActivity
                                  : typeof session.updated_at === 'string'
                                    ? session.updated_at
                                    : typeof session.created_at === 'string'
                                      ? session.created_at
                                      : null,
                              isProjectArchived: true,
                            })}
                          >
                            <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-background/70">
                              <LLMProviderLogo provider={session.__provider} className="h-3.5 w-3.5" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-xs text-foreground">
                                {(typeof session.summary === 'string' && session.summary.trim().length > 0
                                  ? session.summary
                                  : typeof session.name === 'string' && session.name.trim().length > 0
                                    ? session.name
                                    : String(session.id))}
                              </p>
                              <div className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground/70">
                                <span className="uppercase tracking-wide">{session.__provider}</span>
                                <span aria-hidden>·</span>
                                <span className="tabular-nums">
                                  {formatCompactAge(
                                    typeof session.lastActivity === 'string'
                                      ? session.lastActivity
                                      : typeof session.updated_at === 'string'
                                        ? session.updated_at
                                        : typeof session.created_at === 'string'
                                          ? session.created_at
                                          : null,
                                    projectListProps.currentTime,
                                  )}
                                </span>
                              </div>
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </section>
                );
              })}
              {groupedArchivedSessions.map((group) => (
                <section
                  key={group.key}
                  className="group/archive overflow-hidden rounded-xl border border-border/70 bg-card/45 shadow-[0_1px_0_hsl(var(--border)/0.2)] transition-colors hover:border-border"
                >
                  <div className="flex items-center gap-2.5 px-2.5 py-2.5">
                    <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/45 text-muted-foreground">
                      <Folder className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      {renderArchiveProjectHeading(group.key, group.projectDisplayName, group.sessions.length)}
                      {group.projectPath && (
                        <p className="mt-0.5 truncate text-[11px] text-muted-foreground/70" title={group.projectPath}>
                          {group.projectPath}
                        </p>
                      )}
                    </div>
                  </div>
                  <div
                    id={archiveSessionsId(group.key)}
                    hidden={collapsedArchiveProjects.has(group.key)}
                    className="border-t border-border/45 bg-muted/[0.08]"
                  >
                    {group.sessions.map((session) => {
                      const isChecked = archivedSelection.checkedIds.has(session.sessionId);
                      return (
                      <div
                        key={session.sessionId}
                        className={cn(
                          'group/session flex items-center gap-1 border-b border-border/35 px-2.5 py-2 last:border-b-0',
                          isChecked ? 'bg-accent' : 'hover:bg-accent/35',
                        )}
                      >
                        <button
                          className="flex min-w-0 flex-1 items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          {...(isSelectingArchived ? dragSelectRowProps(ARCHIVED_SESSIONS_SELECTION_SCOPE, session.sessionId) : {})}
                          role={isSelectingArchived ? 'checkbox' : undefined}
                          aria-checked={isSelectingArchived ? isChecked : undefined}
                          onClick={(event) => {
                            // Ctrl/Cmd-click toggles, Shift-click selects a range,
                            // and while selecting a plain click ticks the row.
                            if (event.shiftKey || event.metaKey || event.ctrlKey) {
                              archivedSelection.handleModifierSelect(session.sessionId, event.shiftKey ? 'range' : 'toggle');
                              return;
                            }
                            if (isSelectingArchived) {
                              archivedSelection.handleModifierSelect(session.sessionId, 'toggle');
                              return;
                            }
                            onArchivedSessionClick(session);
                          }}
                        >
                          <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-background/70">
                            <LLMProviderLogo provider={session.provider} className="h-3.5 w-3.5" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs text-foreground">
                              {session.sessionTitle}
                            </p>
                            <div className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground/70">
                              <span className="uppercase tracking-wide">{session.provider}</span>
                              {session.lastActivity && (
                                <>
                                  <span aria-hidden>·</span>
                                  <span className="tabular-nums">
                                    {formatCompactAge(session.lastActivity, projectListProps.currentTime)}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </button>
                        {!isSelectingArchived && (
                        <div className="flex flex-shrink-0 items-center gap-0.5">
                          <button
                            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-emerald-500/10 hover:text-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 dark:hover:text-emerald-300"
                            onClick={() => onRestoreArchivedSession(session.sessionId)}
                            title={t('archived.restore', 'Restore session')}
                            aria-label={`${t('archived.restore', 'Restore session')}: ${session.sessionTitle}`}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </button>
                          <button
                            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground/60 transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/40"
                            onClick={() => onDeleteArchivedSession(session)}
                            title={t('archived.deletePermanently', 'Delete permanently')}
                            aria-label={`${t('archived.deletePermanently', 'Delete permanently')}: ${session.sessionTitle}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        )}
                      </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )
        ) : (
          <SidebarProjectList {...projectListProps} includeOffPagePins />
        )}
      </ScrollArea>

      {!isRenamingOnMobile && (
        <SidebarFooter
          updateAvailable={updateAvailable}
          restartRequired={restartRequired}
          releaseInfo={releaseInfo}
          latestVersion={latestVersion}
          onShowVersionModal={onShowVersionModal}
          onShowSettings={onShowSettings}
          t={t}
        />
      )}
    </div>
  );
}
