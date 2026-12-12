import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import type { Project, SidebarSearchMode } from '@/shared/types';

vi.mock('@/modules/project-creation-wizard', () => ({
  WorkspacePathField: ({ value, onChange, onAdvanceToConfirm }: { value: string; onChange: (path: string) => void; onAdvanceToConfirm: () => void }) => (
    <input aria-label="folder path" value={value} onChange={(event) => onChange(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') onAdvanceToConfirm(); }} />
  ),
  createProjectRequest: vi.fn(),
}));
vi.mock('@/modules/agent-profiles', () => ({ PendingSettingsBadge: () => null }));

const { default: SidebarHeader } = await import('@/modules/sidebar/SidebarHeader');

const t = ((key: string, fallback?: string | Record<string, unknown>) => (typeof fallback === 'string' ? fallback : key)) as unknown as TFunction;
const noop = () => undefined;

const project = (folder: string, extra: Partial<Project> = {}): Project => ({
  projectId: `id-${folder}`,
  displayName: folder,
  fullPath: `/work/${folder}`,
  path: `/work/${folder}`,
  ...extra,
});
const PROJECTS = [project('zeta'), project('alpha'), project('mid', { isStarred: true })];

type HeaderOverrides = Partial<{
  searchFilter: string;
  searchMode: SidebarSearchMode;
  projectFilter: string | null;
  runningSessionsCount: number;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  onSearchModeChange: (mode: SidebarSearchMode) => void;
  onProjectFilterChange: (id: string | null) => void;
  onNewSession: (project: Project) => void;
  onStartInFolder: (path: string) => Promise<void>;
}>;

const renderHeader = (overrides: HeaderOverrides = {}) => render(
  <SidebarHeader
    isLoading={false}
    projects={PROJECTS}
    runningSessionsCount={overrides.runningSessionsCount ?? 0}
    searchFilter={overrides.searchFilter ?? ''}
    onSearchFilterChange={overrides.onSearchFilterChange ?? noop}
    onClearSearchFilter={overrides.onClearSearchFilter ?? noop}
    searchMode={overrides.searchMode ?? 'conversations'}
    onSearchModeChange={overrides.onSearchModeChange ?? noop}
    projectFilter={overrides.projectFilter ?? null}
    onProjectFilterChange={overrides.onProjectFilterChange ?? noop}
    onRefresh={noop}
    isRefreshing={false}
    onShowSettings={noop}
    onNewSession={overrides.onNewSession ?? noop}
    onStartInFolder={overrides.onStartInFolder ?? (async () => undefined)}
    onCollapseSidebar={noop}
    t={t}
  />,
);

afterEach(cleanup);

describe('the conversation-first header', () => {
  it('has no tab strip: no Projects, Conversations or Archive tab', () => {
    renderHeader();
    for (const name of ['Projects', 'Conversations', 'Archive', 'Archive only']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('shows the search as an icon beside the project dropdown, and the full box only after the icon is pressed', () => {
    renderHeader();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(screen.getByRole('textbox')).toBeTruthy();
    // The icon is gone while the box is open; the dropdown stays.
    expect(screen.queryByRole('button', { name: 'Search' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Filter conversations by project' })).toBeTruthy();
  });

  it('keeps the box open while it holds text, and Escape clears it and folds back to the icon', () => {
    const onClear = vi.fn();
    renderHeader({ searchFilter: 'needle', onClearSearchFilter: onClear });
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Search' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('sends typed text to the search filter', () => {
    const onChange = vi.fn();
    renderHeader({ onSearchFilterChange: onChange });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'abc' } });
    expect(onChange).toHaveBeenLastCalledWith('abc');
  });

  it('lists "All projects" first, then starred projects, then the rest by folder name, each with its path under it', () => {
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'Filter conversations by project' }));
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem');
    expect(items.map((item) => item.querySelector('span > span')?.textContent)).toEqual(['All projects', 'mid', 'alpha', 'zeta']);
    expect(items[1].textContent).toContain('/work/mid');
    expect(items[3].textContent).toContain('/work/zeta');
  });

  it('chooses a project, or all of them again', () => {
    const onChange = vi.fn();
    renderHeader({ onProjectFilterChange: onChange });
    fireEvent.click(screen.getByRole('button', { name: 'Filter conversations by project' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /alpha/ }));
    expect(onChange).toHaveBeenLastCalledWith('id-alpha');

    fireEvent.click(screen.getByRole('button', { name: 'Filter conversations by project' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /All projects/ }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('names the chosen project (its folder) on the dropdown button', () => {
    renderHeader({ projectFilter: 'id-zeta' });
    expect(screen.getByRole('button', { name: 'Filter conversations by project' }).textContent).toContain('zeta');
  });

  it('hides the project dropdown in the monitor view, where the list is a tree of projects already', () => {
    renderHeader({ searchMode: 'running' });
    expect(screen.queryByRole('button', { name: 'Filter conversations by project' })).toBeNull();
  });

  it('puts the monitor icon in the icon row and toggles between the monitor and the conversations', () => {
    const onMode = vi.fn();
    renderHeader({ onSearchModeChange: onMode, runningSessionsCount: 3 });
    const monitor = screen.getByRole('button', { name: 'Running sessions' });
    expect(monitor.getAttribute('aria-pressed')).toBe('false');
    expect(monitor.textContent).toBe('3');
    fireEvent.click(monitor);
    expect(onMode).toHaveBeenLastCalledWith('running');

    cleanup();
    renderHeader({ onSearchModeChange: onMode, searchMode: 'running' });
    const active = screen.getByRole('button', { name: 'Running sessions' });
    expect(active.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(active);
    expect(onMode).toHaveBeenLastCalledWith('conversations');
  });
});

describe('the [+] new conversation menu', () => {
  const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));

  it('offers a folder first, then each project with its path', () => {
    renderHeader();
    openMenu();
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem');
    expect(items[0].textContent).toContain('Open a folder');
    expect(items.slice(1).map((item) => item.querySelector('span > span')?.textContent)).toEqual(['mid', 'alpha', 'zeta']);
    expect(items[2].textContent).toContain('/work/alpha');
  });

  it('starts a conversation in the project that was picked', () => {
    const onNewSession = vi.fn();
    renderHeader({ onNewSession });
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /alpha/ }));
    expect(onNewSession).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'id-alpha' }));
  });

  it('asks for a folder, starts the conversation there and closes', async () => {
    const onStartInFolder = vi.fn(async () => undefined);
    renderHeader({ onStartInFolder });
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /Open a folder/ }));
    fireEvent.change(screen.getByLabelText('folder path'), { target: { value: '  /srv/new-app ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start conversation' }));
    await waitFor(() => expect(onStartInFolder).toHaveBeenCalledWith('/srv/new-app'));
    await waitFor(() => expect(screen.queryByLabelText('folder path')).toBeNull());
  });

  it('keeps the dialog open and says why when the folder cannot be opened, and wants a path first', async () => {
    const onStartInFolder = vi.fn(async () => { throw new Error('Invalid project path'); });
    renderHeader({ onStartInFolder });
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /Open a folder/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start conversation' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Enter the path');
    expect(onStartInFolder).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('folder path'), { target: { value: '/nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start conversation' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Invalid project path'));
    expect(screen.getByLabelText('folder path')).toBeTruthy();
  });
});
