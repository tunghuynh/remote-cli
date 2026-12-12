import { type ReactNode } from 'react';
import { Activity, Folder, Search } from 'lucide-react';
import type { TFunction } from 'i18next';

import { RunningTerminalProjects, RunningTreeScope } from '@/modules/agent-monitor';
import { LLMProviderLogo, ScrollArea } from '@/shared/ui';
import type { ConversationSearchResults, Project, RecentConversationListItem, ReleaseInfo, SearchProgress, SidebarProjectListProps, SidebarSearchMode } from '@/shared/types';
import { formatCompactAge } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import SidebarFooter from '@/modules/sidebar/SidebarFooter';
import SidebarHeader from '@/modules/sidebar/SidebarHeader';
import SidebarProjectList from '@/modules/sidebar/SidebarProjectList';
import SidebarRecentConversations from '@/modules/sidebar/SidebarRecentConversations';
import { SidebarProviderFilter } from '@/modules/sidebar/SidebarProviderFilter';
import SidebarTagFilter from '@/modules/sidebar/SidebarTagFilter';
import type { ConversationProviderFilter } from '@/modules/sidebar/utils/providerFilter';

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

type SidebarContentProps = {
  isMobile: boolean;
  isLoading: boolean;
  projects: Project[];
  runningSessionsCount: number;
  recentConversations: RecentConversationListItem[];
  recentConversationsHasMore: boolean;
  isRecentConversationsLoading: boolean;
  isLoadingMoreRecentConversations: boolean;
  recentConversationsError: boolean;
  searchFilter: string;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  searchMode: SidebarSearchMode;
  onSearchModeChange: (mode: SidebarSearchMode) => void;
  providerFilter?: ConversationProviderFilter;
  onProviderFilterChange?: (value: ConversationProviderFilter) => void;
  conversationTags?: string[];
  tagFilter?: string | null;
  onTagFilterChange?: (tag: string | null) => void;
  conversationResults: ConversationSearchResults | null;
  isSearching: boolean;
  searchProgress: SearchProgress | null;
  onLoadMoreRecentConversations: () => void;
  onRetryRecentConversations: () => void;
  // Conversation result clicks pass back the DB projectId (or null when the
  // server couldn't resolve it). Consumers must handle the null case.
  onConversationResultClick: (projectId: string | null, sessionId: string, provider: string, messageTimestamp?: string | null, messageSnippet?: string | null) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  /** The project the conversation list is limited to; null = all projects. */
  projectFilter: string | null;
  onProjectFilterChange: (projectId: string | null) => void;
  onStartInFolder: (path: string) => Promise<void>;
  onCollapseSidebar: () => void;
  updateAvailable: boolean;
  restartRequired: boolean;
  restartSupported?: boolean;
  releaseInfo: ReleaseInfo | null;
  latestVersion: string | null;
  currentVersion: string;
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
  runningSessionsCount,
  recentConversations,
  recentConversationsHasMore,
  isRecentConversationsLoading,
  isLoadingMoreRecentConversations,
  recentConversationsError,
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  searchMode,
  onSearchModeChange,
  providerFilter = 'all',
  onProviderFilterChange = () => {},
  conversationTags = [],
  tagFilter = null,
  onTagFilterChange = () => {},
  conversationResults,
  isSearching,
  searchProgress,
  onLoadMoreRecentConversations,
  onRetryRecentConversations,
  onConversationResultClick,
  onRefresh,
  isRefreshing,
  projectFilter,
  onProjectFilterChange,
  onStartInFolder,
  onCollapseSidebar,
  updateAvailable,
  restartRequired,
  restartSupported,
  releaseInfo,
  latestVersion,
  currentVersion,
  onShowVersionModal,
  onShowSettings,
  projectListProps,
  t,
}: SidebarContentProps) {
  const showConversationSearch = searchMode === 'conversations' && searchFilter.trim().length >= 2;
  const hasSearchResults = Boolean(
    conversationResults
    && (conversationResults.titleResults.length > 0 || conversationResults.results.length > 0),
  );
  const isRenamingOnMobile = isMobile && projectListProps.activeRename !== null;

  return (
    <div
      className="flex h-full flex-col bg-background/80 backdrop-blur-sm md:w-full md:select-none"
      style={{}}
    >
      <SidebarHeader
        isLoading={isLoading}
        projects={projects}
        runningSessionsCount={runningSessionsCount}
        searchFilter={searchFilter}
        onSearchFilterChange={onSearchFilterChange}
        onClearSearchFilter={onClearSearchFilter}
        searchMode={searchMode}
        onSearchModeChange={onSearchModeChange}
        projectFilter={projectFilter}
        onProjectFilterChange={onProjectFilterChange}
        onRefresh={onRefresh}
        isRefreshing={isRefreshing}
        onShowSettings={onShowSettings}
        onNewSession={projectListProps.onNewSession}
        onStartInFolder={onStartInFolder}
        onCollapseSidebar={onCollapseSidebar}
        t={t}
      />

      {searchMode === 'conversations' && (
        <>
          <SidebarProviderFilter value={providerFilter} onChange={onProviderFilterChange} t={t} />
          <SidebarTagFilter tags={conversationTags} value={tagFilter} onChange={onTagFilterChange} />
        </>
      )}
      <ScrollArea className="flex-1 overflow-y-auto overscroll-contain md:px-1.5 md:py-2">
        {showConversationSearch ? (
          isSearching && !conversationResults ? (
            <div className="px-4 py-12 text-center md:py-8">
              <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-muted md:mb-3">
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
            <div className="px-4 py-12 text-center md:py-8">
              <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-muted md:mb-3">
                <Search className="h-6 w-6 text-muted-foreground" />
              </div>
              <h3 className="mb-2 text-base font-medium text-foreground md:mb-1">{t('search.noResults')}</h3>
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

                    return (
                      <button
                        key={`${session.provider}-${session.sessionId}`}
                        type="button"
                        className="group flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent/60"
                        onClick={() => onConversationResultClick(
                          session.projectId,
                          session.sessionId,
                          session.provider,
                        )}
                      >
                        <span className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md bg-muted/60">
                          <LLMProviderLogo provider={session.provider} className="h-3.5 w-3.5" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-normal leading-4 text-foreground">
                            {session.sessionTitle}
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
                      {t('search.conversationContents', 'Conversation contents')}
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
                      {projectResult.sessions.map((session) => (
                        <button
                          key={`${projectResult.projectId ?? projectResult.projectName}-${session.sessionId}`}
                          className="w-full rounded-md px-2 py-2 text-left transition-colors hover:bg-accent/50"
                          onClick={() => onConversationResultClick(
                            // Pass the DB projectId (preferred) so the parent can
                            // cross-reference with the loaded projects list.
                            projectResult.projectId,
                            session.sessionId,
                            session.provider || session.matches[0]?.provider || 'claude',
                            session.matches[0]?.timestamp,
                            session.matches[0]?.snippet
                          )}
                        >
                          <div className="mb-1 flex items-center gap-1.5">
                            <LLMProviderLogo provider={session.provider || session.matches[0]?.provider || 'claude'} className="h-3 w-3 flex-shrink-0" />
                            <span className="truncate text-xs font-normal text-foreground">
                              {session.sessionSummary}
                            </span>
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
                      ))}
                    </div>
                  ))}
                </section>
              )}
            </div>
          ) : null
        ) : searchMode === 'conversations' ? (
          <SidebarRecentConversations
            conversations={recentConversations}
            hasMore={recentConversationsHasMore}
            isLoading={isRecentConversationsLoading}
            isLoadingMore={isLoadingMoreRecentConversations}
            hasError={recentConversationsError}
            selectedSession={projectListProps.selectedSession}
            currentTime={projectListProps.currentTime}
            sessionActions={projectListProps}
            onConversationSelect={onConversationResultClick}
            onLoadMore={onLoadMoreRecentConversations}
            onRetry={onRetryRecentConversations}
            t={t}
          />
        ) : (
          // Project -> Session -> Main agent -> (sub-agents, process groups): the list below is the usual project list, and the
          // scope gives its session rows the monitor's tree and adds the terminal sessions (Claude started outside the app).
          <RunningTreeScope
            displayedProjects={projectListProps.filteredProjects}
            allProjects={projectListProps.projects}
            search={searchFilter}
          >
            {(tree) => (projectListProps.filteredProjects.length === 0 && tree.terminalCount === 0 ? (
              <div className="px-4 py-12 text-center md:py-8">
                <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg border border-border/70 bg-muted/50 md:mb-3">
                  <Activity className="h-6 w-6 text-muted-foreground" />
                </div>
                <h3 className="mb-2 text-base font-medium text-foreground md:mb-1">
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
                    {runningSessionsCount + tree.terminalCount}
                  </span>
                </div>
                {projectListProps.filteredProjects.length > 0 && <SidebarProjectList {...projectListProps} showAllProjects />}
                <RunningTerminalProjects />
              </div>
            ))}
          </RunningTreeScope>
        )}
      </ScrollArea>

      {!isRenamingOnMobile && (
        <SidebarFooter
          updateAvailable={updateAvailable}
          restartRequired={restartRequired}
          restartSupported={restartSupported}
          releaseInfo={releaseInfo}
          latestVersion={latestVersion}
          currentVersion={currentVersion}
          onShowVersionModal={onShowVersionModal}
          t={t}
        />
      )}
    </div>
  );
}
