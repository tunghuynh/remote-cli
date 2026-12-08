import { StickyNote } from 'lucide-react';

import { Tooltip } from '@/shared/ui/Tooltip';
import { cn } from '@/shared/utils';
import { SESSION_COLOR_FILL, type SessionColor, type SessionMeta } from '@/shared/session-meta';

const VISIBLE_TAGS = 2;

/**
 * A conversation's colour as a short bar along the inside of its row's left edge. Inset from the edge so the
 * status dot (attention, background work, recent), which sits on the edge itself, stays visible beside it.
 * The row must be positioned (`relative`).
 */
export function SessionColorStripe({ color }: { color: SessionColor | null }) {
  if (!color) {
    return null;
  }
  return (
    <span
      aria-hidden="true"
      data-testid="session-color-stripe"
      className={cn('pointer-events-none absolute bottom-1.5 left-[5px] top-1.5 w-0.5 rounded-full', SESSION_COLOR_FILL[color])}
    />
  );
}

/** The first tags and note marker of a conversation; renders nothing when it has neither. The colour is the row stripe. */
export default function SessionMetaBadges({ meta, className }: { meta: SessionMeta; className?: string }) {
  if (meta.tags.length === 0 && !meta.note) {
    return null;
  }
  const shown = meta.tags.slice(0, VISIBLE_TAGS);
  const hidden = meta.tags.length - shown.length;

  return (
    <span className={cn('flex min-w-0 items-center gap-1', className)} data-testid="session-meta-badges">
      {shown.map((tag) => (
        <span key={tag} className="max-w-[72px] truncate rounded bg-muted px-1 text-[10px] leading-4 text-muted-foreground">
          {tag}
        </span>
      ))}
      {hidden > 0 && <span className="text-[10px] text-muted-foreground">+{hidden}</span>}
      {meta.note && (
        <Tooltip content={meta.note} position="top">
          <StickyNote aria-label="Has a note" className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
        </Tooltip>
      )}
    </span>
  );
}
