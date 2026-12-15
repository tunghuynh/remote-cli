import { AlertTriangle, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { usePendingPermissions } from '@/modules/chat';
import type { Project, ProjectSession } from '@/shared/types';
import { cn } from '@/shared/utils';

type PaneFrameProps = {
  paneId: string;
  /** False in the single layout: no header, no border, nothing that changes the layout. */
  isSplit: boolean;
  /** Compact mode: no header (the chip bar stands in), and only the focused pane is shown. */
  isCompact: boolean;
  isFocused: boolean;
  project: Project | null;
  session: ProjectSession | null;
  /** The pane's session id, also while that session is still loading or was not found. */
  sessionId: string | null;
  isRunning: boolean;
  onFocus: () => void;
  onClose: () => void;
  children: ReactNode;
};

// A small fixed palette: the chip colour only has to tell projects apart at a glance.
const CHIP_COLORS = [
  'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  'bg-violet-500/15 text-violet-700 dark:text-violet-300',
  'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  'bg-teal-500/15 text-teal-700 dark:text-teal-300',
];

function projectChipColor(projectId: string): string {
  let hash = 0;
  for (let index = 0; index < projectId.length; index += 1) {
    hash = (hash * 31 + projectId.charCodeAt(index)) | 0;
  }
  return CHIP_COLORS[Math.abs(hash) % CHIP_COLORS.length]!;
}

function PaneHeader({
  project,
  session,
  sessionId,
  isRunning,
  onFocus,
  onClose,
}: Pick<PaneFrameProps, 'project' | 'session' | 'sessionId' | 'isRunning' | 'onFocus' | 'onClose'>) {
  const { t } = useTranslation();
  const pendingCount = usePendingPermissions(sessionId).length;
  const title = session
    ? session.summary || session.id
    : sessionId ?? (project ? t('splitPanes.newChat') : '');

  return (
    <div
      className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border/60 px-2 text-xs"
      onPointerDown={onFocus}
    >
      {project && (
        <span
          className={cn('max-w-[40%] shrink-0 truncate rounded px-1.5 py-0.5 font-medium', projectChipColor(project.projectId))}
          title={project.fullPath || project.path}
        >
          {project.displayName || project.projectId}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-foreground/80" title={title}>{title}</span>
      {isRunning && (
        <span
          role="img"
          aria-label={t('splitPanes.running')}
          title={t('splitPanes.running')}
          className="h-2 w-2 shrink-0 rounded-full bg-emerald-500"
        />
      )}
      {pendingCount > 0 && (
        <span
          role="img"
          aria-label={t('splitPanes.needsApproval')}
          title={t('splitPanes.needsApproval')}
          className="flex shrink-0 items-center text-amber-500"
        >
          <AlertTriangle className="h-3.5 w-3.5" />
        </span>
      )}
      <button
        type="button"
        onClick={onClose}
        onPointerDown={(event) => event.stopPropagation()}
        aria-label={t('splitPanes.closePane')}
        title={t('splitPanes.closePane')}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/**
 * Used by SplitChatArea for each pane. One cell of the split chat area. In the single layout it is a plain
 * full-height box, so the chat renders as it always did; the element tree is
 * the same in both cases, so switching layouts never remounts the chat.
 */
export default function PaneFrame({
  paneId,
  isSplit,
  isCompact,
  isFocused,
  project,
  session,
  sessionId,
  isRunning,
  onFocus,
  onClose,
  children,
}: PaneFrameProps) {
  return (
    <section
      data-pane-id={paneId}
      data-focused={isSplit ? String(isFocused) : undefined}
      className={cn(
        'flex h-full min-h-0 min-w-0 flex-col',
        isSplit && !isCompact && 'bg-background outline outline-1 -outline-offset-1',
        isSplit && !isCompact && (isFocused ? 'outline-primary/70' : 'outline-transparent'),
        // Hidden, never unmounted: a pane keeps its stream, draft and prompts while another is shown.
        isCompact && 'min-h-0 flex-1',
        isCompact && !isFocused && 'hidden',
      )}
    >
      {isSplit && !isCompact && (
        <PaneHeader
          project={project}
          session={session}
          sessionId={sessionId}
          isRunning={isRunning}
          onFocus={onFocus}
          onClose={onClose}
        />
      )}
      <div className="relative min-h-0 flex-1">{children}</div>
    </section>
  );
}
