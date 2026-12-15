import { Activity, PanelLeftClose, RefreshCw, Settings } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Button } from '@/shared/ui';
import { BRAND_WORDMARK_FONT_FAMILY } from '@/shared/constants';
import { IS_PLATFORM, cn } from '@/shared/utils';
import type { Project, SidebarSearchMode } from '@/shared/types';
import RemoteCliLogo from '@/shared/ui/RemoteCliLogo';
import { PendingSettingsBadge } from '@/modules/agent-profiles';
import NewConversationMenu from '@/modules/sidebar/NewConversationMenu';
import SidebarSearchBar from '@/modules/sidebar/SidebarSearchBar';

type SidebarHeaderProps = {
  isLoading: boolean;
  projects: Project[];
  runningSessionsCount: number;
  searchFilter: string;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  searchMode: SidebarSearchMode;
  onSearchModeChange: (mode: SidebarSearchMode) => void;
  /** The project the conversation list is limited to; null = all projects. */
  projectFilter: string | null;
  onProjectFilterChange: (projectId: string | null) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  onShowSettings: () => void;
  onNewSession: (project: Project) => void;
  onStartInFolder: (path: string) => Promise<void>;
  onCollapseSidebar: () => void;
  t: TFunction;
};

/** Module-level, not a nested render function, so the wordmark is not remounted on every SidebarHeader render. */
function LogoBlock({ t }: { t: TFunction }) {
  const logo = (
    <div className="flex min-w-0 items-center gap-2.5">
      <div className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg bg-primary/90 shadow-sm">
        <RemoteCliLogo className="h-[18px] w-[18px] text-primary-foreground" />
      </div>
      <h1
        className="truncate text-sm font-bold tracking-tight text-foreground"
        style={{ fontFamily: BRAND_WORDMARK_FONT_FAMILY }}
      >
        {t('app.title')}
      </h1>
    </div>
  );
  return IS_PLATFORM ? (
    <a
      href="https://remotecli.ai/dashboard"
      className="flex min-w-0 items-center gap-2.5 transition-opacity hover:opacity-80"
      title={t('tooltips.viewEnvironments')}
    >
      {logo}
    </a>
  ) : logo;
}

/** One look for the icon buttons: a tinted square on a phone, a bare ghost icon on desktop. */
const ICON_BUTTON = 'relative h-8 w-8 rounded-lg bg-muted/50 p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground md:h-7 md:w-7 md:bg-transparent';

/**
 * Rendered by SidebarContent at the top of the panel: the logo and the icon row (monitor, refresh, settings, new
 * conversation, hide), then the search icon beside the project dropdown. Phone and desktop share this one layout.
 */
export default function SidebarHeader({
  isLoading,
  projects,
  runningSessionsCount,
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  searchMode,
  onSearchModeChange,
  projectFilter,
  onProjectFilterChange,
  onRefresh,
  isRefreshing,
  onShowSettings,
  onNewSession,
  onStartInFolder,
  onCollapseSidebar,
  t,
}: SidebarHeaderProps) {
  const isRunning = searchMode === 'running';
  const runningLabel = t('search.runningTooltip', 'Running sessions');
  const runningBadgeText = runningSessionsCount > 99 ? '99+' : String(runningSessionsCount);
  const searchPlaceholder = isRunning
    ? t('search.runningPlaceholder', 'Search running sessions...')
    : t('search.conversationsPlaceholder');

  return (
    <div className="flex-shrink-0">
      <div className="px-3 pb-2 pt-2">
        <div className="flex items-center justify-between gap-2">
          <LogoBlock t={t} />

          <div className="flex flex-shrink-0 items-center gap-1.5 md:gap-0.5">
            <Button
              variant="ghost"
              size="sm"
              className={cn(ICON_BUTTON, isRunning && 'bg-accent text-foreground')}
              onClick={() => onSearchModeChange(isRunning ? 'conversations' : 'running')}
              aria-pressed={isRunning}
              title={runningLabel}
              aria-label={runningLabel}
            >
              <Activity className={cn('h-4 w-4 md:h-3.5 md:w-3.5', runningSessionsCount > 0 && 'text-emerald-500')} />
              {runningSessionsCount > 0 && (
                <span className="absolute -right-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-emerald-500 px-0.5 text-[8px] font-semibold leading-none text-white shadow-sm ring-1 ring-background">
                  {runningBadgeText}
                </span>
              )}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className={ICON_BUTTON}
              onClick={onRefresh}
              disabled={isRefreshing}
              title={t('tooltips.refresh')}
              aria-label={t('tooltips.refresh')}
            >
              <RefreshCw className={cn('h-4 w-4 md:h-3.5 md:w-3.5', isRefreshing && 'animate-spin')} />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className={ICON_BUTTON}
              onClick={onShowSettings}
              title={t('actions.settings')}
              aria-label={t('actions.settings')}
            >
              <Settings className="h-4 w-4 md:h-3.5 md:w-3.5" />
              <PendingSettingsBadge />
            </Button>
            <NewConversationMenu
              projects={projects}
              onNewSession={onNewSession}
              onStartInFolder={onStartInFolder}
              className={cn(ICON_BUTTON, 'bg-primary/90 text-primary-foreground hover:bg-primary md:bg-transparent md:text-muted-foreground md:hover:bg-accent/80 md:hover:text-foreground [&_svg]:size-4 md:[&_svg]:size-3.5')}
              t={t}
            />
            <Button
              variant="ghost"
              size="sm"
              className={cn(ICON_BUTTON, 'hidden md:inline-flex')}
              onClick={onCollapseSidebar}
              title={t('tooltips.hideSidebar')}
              aria-label={t('tooltips.hideSidebar')}
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {!isLoading && (
          <div className="mt-2.5">
            <SidebarSearchBar
              searchFilter={searchFilter}
              onSearchFilterChange={onSearchFilterChange}
              onClearSearchFilter={onClearSearchFilter}
              placeholder={searchPlaceholder}
              showProjectFilter={!isRunning}
              projects={projects}
              projectFilter={projectFilter}
              onProjectFilterChange={onProjectFilterChange}
              t={t}
            />
          </div>
        )}
      </div>

      <div className="nav-divider" />
    </div>
  );
}
