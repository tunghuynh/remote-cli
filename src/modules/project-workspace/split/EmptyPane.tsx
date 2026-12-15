import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { Project } from '@/shared/types';

type EmptyPaneProps = {
  projects: readonly Project[];
  /** The project picked first: the one the workspace has selected. */
  defaultProjectId: string | null;
  onStartNewChat: (projectId: string) => void;
  onClose: () => void;
};

/** Used by SplitChatArea for a pane with no project: start a new chat in a chosen project, or close the pane. */
export default function EmptyPane({ projects, defaultProjectId, onStartNewChat, onClose }: EmptyPaneProps) {
  const { t } = useTranslation();
  const fallbackProjectId = projects.some((project) => project.projectId === defaultProjectId)
    ? defaultProjectId
    : projects[0]?.projectId ?? null;
  // The user's pick in the project list; null until they change it, so a later default still applies.
  const [pickedProjectId, setPickedProjectId] = useState<string | null>(null);
  // A pick whose project went away falls back like no pick.
  const projectId = projects.some((project) => project.projectId === pickedProjectId) ? pickedProjectId : fallbackProjectId;

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center text-sm text-muted-foreground">
      <span>{t('splitPanes.emptyPane')}</span>
      {projects.length > 0 && (
        <div className="flex max-w-full flex-wrap items-center justify-center gap-2">
          <span>{t('splitPanes.newChatIn')}</span>
          <select
            aria-label={t('splitPanes.chooseProject')}
            value={projectId ?? ''}
            onChange={(event) => setPickedProjectId(event.target.value)}
            className="max-w-[14rem] truncate rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
          >
            {projects.map((project) => (
              <option key={project.projectId} value={project.projectId}>
                {project.displayName || project.projectId}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!projectId}
            onClick={() => projectId && onStartNewChat(projectId)}
            className="rounded bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {t('splitPanes.startNewChat')}
          </button>
        </div>
      )}
      <button type="button" onClick={onClose} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">
        {t('splitPanes.closePane')}
      </button>
    </div>
  );
}
