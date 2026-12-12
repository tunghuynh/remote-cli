import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import ArchivePanel from '@/modules/sidebar/ArchivePanel';
import WorkspacesPanel from '@/modules/sidebar/WorkspacesPanel';
import type { ArchivedProjectListItem, ArchivedSessionListItem, Project } from '@/shared/types';

const t = ((key: string, fallback?: string | Record<string, unknown>) => (typeof fallback === 'string' ? fallback : key)) as unknown as TFunction;

afterEach(cleanup);

const project = (folder: string, extra: Partial<Project> = {}): Project => ({
  projectId: `id-${folder}`,
  displayName: folder,
  fullPath: `/work/${folder}`,
  ...extra,
});

describe('Workspaces settings panel', () => {
  const setup = (overrides: Partial<Parameters<typeof WorkspacesPanel>[0]> = {}) => {
    const handlers = { onToggleStar: vi.fn(), onRename: vi.fn(), onRemove: vi.fn() };
    render(
      <WorkspacesPanel
        projects={[project('zeta'), project('alpha'), project('mid')]}
        isProjectStarred={(id) => id === 'id-mid'}
        deletingProjects={new Set()}
        t={t}
        {...handlers}
        {...overrides}
      />,
    );
    return handlers;
  };

  it('lists every workspace with its path, starred ones first', () => {
    setup();
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('h3')?.textContent)).toEqual(['mid', 'alpha', 'zeta']);
    expect(rows[1].textContent).toContain('/work/alpha');
  });

  it('stars, renames and removes through the sidebar handlers', () => {
    const { onToggleStar, onRename, onRemove } = setup();
    const row = screen.getAllByRole('listitem')[1];

    fireEvent.click(within(row).getByRole('button', { name: 'tooltips.addToFavorites' }));
    expect(onToggleStar).toHaveBeenCalledWith('id-alpha');

    fireEvent.click(within(row).getByRole('button', { name: /tooltips.renameProject/ }));
    const input = within(row).getByRole('textbox');
    fireEvent.change(input, { target: { value: 'renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRename).toHaveBeenCalledWith('id-alpha', 'renamed');

    fireEvent.click(within(screen.getAllByRole('listitem')[1]).getByRole('button', { name: /tooltips.deleteProject/ }));
    expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'id-alpha' }));
  });

  it('does not rename when the name is left as it was or Escape is pressed', () => {
    const { onRename } = setup();
    const row = screen.getAllByRole('listitem')[1];
    fireEvent.click(within(row).getByRole('button', { name: /tooltips.renameProject/ }));
    fireEvent.keyDown(within(row).getByRole('textbox'), { key: 'Enter' });
    expect(onRename).not.toHaveBeenCalled();

    fireEvent.click(within(screen.getAllByRole('listitem')[1]).getByRole('button', { name: /tooltips.renameProject/ }));
    fireEvent.change(within(screen.getAllByRole('listitem')[1]).getByRole('textbox'), { target: { value: 'x' } });
    fireEvent.keyDown(within(screen.getAllByRole('listitem')[1]).getByRole('textbox'), { key: 'Escape' });
    expect(onRename).not.toHaveBeenCalled();
  });

  it('says so when there is no workspace', () => {
    setup({ projects: [] });
    expect(screen.getByText(/No workspaces yet/)).toBeTruthy();
  });
});

describe('Archive settings panel', () => {
  const archivedProject = { ...project('old'), isArchived: true as const, sessions: [] } as ArchivedProjectListItem;
  const archivedSession: ArchivedSessionListItem = {
    sessionId: 's1',
    provider: 'claude',
    projectId: 'id-live',
    projectPath: '/work/live',
    projectDisplayName: 'live',
    sessionTitle: 'Old chat',
    createdAt: null,
    updatedAt: null,
    lastActivity: '2026-12-01T00:00:00.000Z',
    isProjectArchived: false,
  };

  const setup = (overrides: Partial<Parameters<typeof ArchivePanel>[0]> = {}) => {
    const handlers = {
      onReload: vi.fn(),
      onRestoreArchivedProject: vi.fn(),
      onArchivedSessionClick: vi.fn(),
      onRestoreArchivedSession: vi.fn(),
      onDeleteArchivedSession: vi.fn(),
    };
    render(<ArchivePanel archivedProjects={[archivedProject]} archivedSessions={[archivedSession]} isLoading={false} t={t} {...handlers} {...overrides} />);
    return handlers;
  };

  it('reloads the archive when it opens', () => {
    const { onReload } = setup();
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('restores a workspace, and restores, opens or permanently deletes a session', () => {
    const handlers = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Restore workspace: old' }));
    expect(handlers.onRestoreArchivedProject).toHaveBeenCalledWith('id-old');

    fireEvent.click(screen.getByRole('button', { name: 'Restore session: Old chat' }));
    expect(handlers.onRestoreArchivedSession).toHaveBeenCalledWith('s1');

    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently: Old chat' }));
    expect(handlers.onDeleteArchivedSession).toHaveBeenCalledWith(archivedSession);

    fireEvent.click(screen.getByText('Old chat'));
    expect(handlers.onArchivedSessionClick).toHaveBeenCalledWith(archivedSession);
  });

  it('shows an empty state, and a loading state while the archive loads', () => {
    setup({ archivedProjects: [], archivedSessions: [] });
    expect(screen.getByText('No archived items')).toBeTruthy();
    cleanup();
    setup({ isLoading: true });
    expect(screen.getByText('Loading archive...')).toBeTruthy();
  });
});
