import { useState } from 'react';
import { Check, Folder, Pencil, Star, Trash2, X } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Input } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { Project } from '@/shared/types';
import { projectPathOf, sortProjectsForMenu } from '@/modules/sidebar/utils/projectMenuItems';

type WorkspacesPanelProps = {
  projects: Project[];
  isProjectStarred: (projectId: string) => boolean;
  deletingProjects: ReadonlySet<string>;
  onToggleStar: (projectId: string) => void;
  onRename: (projectId: string, name: string) => void;
  /** Opens the "archive or delete" confirmation for the project. */
  onRemove: (project: Project) => void;
  t: TFunction;
};

/** The folders conversations run in: rename, star (starred ones lead the project menus), archive or delete. Shown in Settings. */
export default function WorkspacesPanel({ projects, isProjectStarred, deletingProjects, onToggleStar, onRename, onRemove, t }: WorkspacesPanelProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  const startEditing = (project: Project) => {
    setEditingId(project.projectId);
    setDraft(project.displayName);
  };
  const save = (project: Project) => {
    const next = draft.trim();
    setEditingId(null);
    if (next !== project.displayName) onRename(project.projectId, next);
  };

  if (projects.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('workspaces.empty', 'No workspaces yet. Start a conversation in a folder and it appears here.')}</p>;
  }

  return (
    <ul className="space-y-2" aria-label={t('workspaces.title', 'Workspaces')}>
      {sortProjectsForMenu(projects, (project) => isProjectStarred(project.projectId)).map((project) => {
        const starred = isProjectStarred(project.projectId);
        const isEditing = editingId === project.projectId;
        const isDeleting = deletingProjects.has(project.projectId);
        return (
          <li key={project.projectId} className={cn('flex items-center gap-2.5 rounded-xl border border-border/70 bg-card/45 px-2.5 py-2.5', isDeleting && 'opacity-50')}>
            <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/45 text-muted-foreground">
              <Folder className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              {isEditing ? (
                <Input
                  autoFocus
                  value={draft}
                  aria-label={t('workspaces.renameLabel', 'Workspace name')}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') save(project);
                    if (event.key === 'Escape') setEditingId(null);
                  }}
                  className="h-8 text-sm"
                />
              ) : (
                <h3 className="truncate text-[13px] font-medium text-foreground">{project.displayName}</h3>
              )}
              <p className="mt-0.5 truncate text-[11px] text-muted-foreground/70" title={projectPathOf(project)}>{projectPathOf(project)}</p>
            </div>
            <div className="flex flex-shrink-0 items-center gap-0.5">
              {isEditing ? (
                <>
                  <button type="button" className="flex h-7 w-7 items-center justify-center rounded-lg text-emerald-600 hover:bg-emerald-500/10" onClick={() => save(project)} title={t('actions.save', 'Save')} aria-label={t('actions.save', 'Save')}>
                    <Check className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent" onClick={() => setEditingId(null)} title={t('actions.cancel')} aria-label={t('actions.cancel')}>
                    <X className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    aria-pressed={starred}
                    className={cn('flex h-7 w-7 items-center justify-center rounded-lg hover:bg-accent', starred ? 'text-yellow-500' : 'text-muted-foreground')}
                    onClick={() => onToggleStar(project.projectId)}
                    title={starred ? t('tooltips.removeFromFavorites') : t('tooltips.addToFavorites')}
                    aria-label={starred ? t('tooltips.removeFromFavorites') : t('tooltips.addToFavorites')}
                  >
                    <Star className={cn('h-3.5 w-3.5', starred && 'fill-current')} />
                  </button>
                  <button type="button" className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent" onClick={() => startEditing(project)} title={t('tooltips.renameProject')} aria-label={`${t('tooltips.renameProject')}: ${project.displayName}`}>
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" disabled={isDeleting} className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground/70 hover:bg-destructive/10 hover:text-destructive" onClick={() => onRemove(project)} title={t('tooltips.deleteProject')} aria-label={`${t('tooltips.deleteProject')}: ${project.displayName}`}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
