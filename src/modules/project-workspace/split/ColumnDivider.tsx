import { useCallback, useRef, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { moveColumnBoundary } from '@/modules/project-workspace/split/paneLayout';

type ColumnDividerProps = {
  /** The divider sits between column `index` and column `index + 1`. */
  index: number;
  colSizes: readonly number[];
  containerRef: RefObject<HTMLElement | null>;
  /** Live sizes while dragging (not saved). */
  onDraft: (colSizes: number[]) => void;
  /** Final sizes on release or key press (saved). */
  onCommit: (colSizes: number[]) => void;
  /** Double-click: equal columns. */
  onReset: () => void;
};

const KEY_STEP = 0.02;

/** Used by SplitChatArea: the drag handle between two split columns (arrow keys move it, double-click, Enter or Home equalize). */
export default function ColumnDivider({
  index,
  colSizes,
  containerRef,
  onDraft,
  onCommit,
  onReset,
}: ColumnDividerProps) {
  const { t } = useTranslation();
  const draftRef = useRef<number[] | null>(null);
  const position = colSizes.slice(0, index + 1).reduce((sum, size) => sum + size, 0);

  const sizesAt = useCallback((clientX: number): number[] | null => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    return moveColumnBoundary(colSizes, index, (clientX - rect.left) / rect.width);
  }, [colSizes, containerRef, index]);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    draftRef.current = null;
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture?.(event.pointerId)) return;
    const next = sizesAt(event.clientX);
    if (!next) return;
    draftRef.current = next;
    onDraft(next);
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (draftRef.current) onCommit(draftRef.current);
    draftRef.current = null;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === 'Home') {
      event.preventDefault();
      onReset();
      return;
    }
    const step = event.key === 'ArrowLeft' ? -KEY_STEP : event.key === 'ArrowRight' ? KEY_STEP : 0;
    if (!step) return;
    event.preventDefault();
    onCommit(moveColumnBoundary(colSizes, index, position + step));
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('splitPanes.resizeColumns')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(position * 100)}
      tabIndex={0}
      className="absolute inset-y-0 z-10 w-2 -translate-x-1/2 cursor-col-resize touch-none outline-none hover:bg-primary/30 focus-visible:bg-primary/40"
      style={{ left: `${position * 100}%` }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
    />
  );
}
