import { useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { PANE_PRESETS, type PanePreset } from '@/modules/project-workspace/split/paneLayout';
import { usePaneLayout } from '@/modules/project-workspace/split/PaneLayoutContext';
import { cn } from '@/shared/utils';

const PRESET_GLYPHS: Record<PanePreset, string> = {
  single: '1',
  cols2: '2',
  cols3: '3',
  grid2x2: '2×2',
};

/**
 * Used by WorkspaceMain (in the workspace header) to pick how many chats are
 * on screen. A radio group with one tab stop; arrow keys only move focus
 * (no wrap) and Space or Enter picks, because picking a smaller layout closes
 * panes.
 */
export default function LayoutSwitcher() {
  const { t } = useTranslation();
  const { state, dispatch } = usePaneLayout();
  const buttonsRef = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const focusedIndex = buttonsRef.current.findIndex((button) => button === document.activeElement);
    const fromIndex = focusedIndex >= 0 ? focusedIndex : PANE_PRESETS.indexOf(state.preset);
    const nextIndex = Math.min(Math.max(fromIndex + step, 0), PANE_PRESETS.length - 1);
    buttonsRef.current[nextIndex]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={t('splitPanes.layoutLabel')}
      className="flex shrink-0 items-center rounded-md border border-border/60 p-0.5"
      onKeyDown={handleKeyDown}
    >
      {PANE_PRESETS.map((preset, index) => {
        const selected = state.preset === preset;
        const label = t(`splitPanes.presets.${preset}`);
        return (
          <button
            key={preset}
            ref={(element) => {
              buttonsRef.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            aria-label={label}
            title={label}
            onClick={() => dispatch({ type: 'setPreset', preset })}
            className={cn(
              'h-6 min-w-[1.75rem] rounded px-1.5 text-xs font-medium tabular-nums transition-colors',
              selected ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {PRESET_GLYPHS[preset]}
          </button>
        );
      })}
    </div>
  );
}
