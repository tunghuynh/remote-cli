import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Button, Input } from '@/shared/ui';
import type { Project } from '@/shared/types';
import SidebarProjectFilter from '@/modules/sidebar/SidebarProjectFilter';

const MOD_KEY =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

type SidebarSearchBarProps = {
  searchFilter: string;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  placeholder: string;
  /** Show the project dropdown (the conversation list); the monitor's tree has no project filter. */
  showProjectFilter: boolean;
  projects: Project[];
  projectFilter: string | null;
  onProjectFilterChange: (projectId: string | null) => void;
  t: TFunction;
};

/**
 * A search icon and the project dropdown side by side. The icon opens the full-width search box; Esc, or clearing the
 * text and leaving the box, folds it back into the icon. Text that is still in the box keeps it open.
 */
export default function SidebarSearchBar({
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  placeholder,
  showProjectFilter,
  projects,
  projectFilter,
  onProjectFilterChange,
  t,
}: SidebarSearchBarProps) {
  const [opened, setOpened] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const expanded = opened || searchFilter.length > 0;

  useEffect(() => {
    if (opened) inputRef.current?.focus();
  }, [opened]);

  const close = () => {
    onClearSearchFilter();
    setOpened(false);
  };

  return (
    <div className="space-y-2">
      {expanded && (
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/50 md:h-3.5 md:w-3.5" />
          <Input
            ref={inputRef}
            type="text"
            placeholder={placeholder}
            value={searchFilter}
            onChange={(event) => onSearchFilterChange(event.target.value)}
            onBlur={() => { if (!searchFilter) setOpened(false); }}
            onKeyDown={(event) => { if (event.key === 'Escape') close(); }}
            className="nav-search-input h-10 rounded-xl border-0 pl-10 pr-14 text-sm transition-all duration-200 placeholder:text-muted-foreground/40 focus-visible:ring-0 focus-visible:ring-offset-0 md:h-9 md:pl-9"
          />
          {searchFilter ? (
            <button
              type="button"
              onClick={close}
              aria-label={t('tooltips.clearSearch')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 hover:bg-accent"
            >
              <X className="h-3.5 w-3.5 text-muted-foreground" />
            </button>
          ) : (
            <kbd
              aria-hidden
              title={t('tooltips.openCommandPalette')}
              className="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 items-center gap-0.5 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground md:inline-flex"
            >
              {MOD_KEY}
              <span>K</span>
            </kbd>
          )}
        </div>
      )}

      <div className="flex items-center gap-1.5">
        {!expanded && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 w-8 flex-shrink-0 rounded-lg bg-muted/50 p-0 text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => setOpened(true)}
            title={t('search.open', 'Search')}
            aria-label={t('search.open', 'Search')}
          >
            <Search className="h-3.5 w-3.5" />
          </Button>
        )}
        {showProjectFilter && (
          <SidebarProjectFilter projects={projects} value={projectFilter} onChange={onProjectFilterChange} t={t} />
        )}
      </div>
    </div>
  );
}
