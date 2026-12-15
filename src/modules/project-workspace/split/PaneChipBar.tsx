import { AlertTriangle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { usePendingPermissions } from '@/modules/chat';
import { cn } from '@/shared/utils';

/** One pane as the compact chip bar shows it. */
type PaneChip = {
  paneId: string;
  title: string;
  sessionId: string | null;
  isRunning: boolean;
  isFocused: boolean;
};

type PaneChipBarProps = {
  chips: readonly PaneChip[];
  onSelect: (paneId: string) => void;
  /** Compact mode has no pane headers: each chip carries the pane's close button. */
  onClose: (paneId: string) => void;
};

function Chip({ chip, index, onSelect, onClose }: { chip: PaneChip; index: number } & Omit<PaneChipBarProps, 'chips'>) {
  const { t } = useTranslation();
  // Read per chip, so a hidden pane's waiting prompt still shows.
  const pendingCount = usePendingPermissions(chip.sessionId).length;
  return (
    <div
      className={cn(
        'flex max-w-[13rem] shrink-0 items-center rounded-full border text-xs',
        chip.isFocused ? 'border-primary/60 bg-primary/10 text-foreground' : 'border-border text-muted-foreground',
      )}
    >
      <button
        type="button"
        aria-current={chip.isFocused ? 'true' : undefined}
        onClick={() => onSelect(chip.paneId)}
        className="flex min-w-0 items-center gap-1.5 py-1 pl-2.5 pr-1"
      >
        <span className="font-semibold tabular-nums">{index + 1}</span>
        <span className="min-w-0 truncate">{chip.title}</span>
        {chip.isRunning && (
          <span role="img" aria-label={t('splitPanes.running')} className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
        )}
        {pendingCount > 0 && (
          <span role="img" aria-label={t('splitPanes.needsApproval')} className="flex shrink-0 text-amber-500">
            <AlertTriangle className="h-3 w-3" />
          </span>
        )}
      </button>
      <button
        type="button"
        onClick={() => onClose(chip.paneId)}
        aria-label={`${t('splitPanes.closePane')} ${index + 1}`}
        className="mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full hover:bg-muted"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}

/** Used by SplitChatArea in compact mode: one chip per pane; a tap shows that pane, its × closes it. */
export default function PaneChipBar({ chips, onSelect, onClose }: PaneChipBarProps) {
  const { t } = useTranslation();
  return (
    <div
      role="group"
      aria-label={t('splitPanes.paneSwitcher')}
      className="scrollbar-hide flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border/60 px-2 py-1.5"
    >
      {chips.map((chip, index) => (
        <Chip key={chip.paneId} chip={chip} index={index} onSelect={onSelect} onClose={onClose} />
      ))}
    </div>
  );
}
