import { StickyNote } from 'lucide-react';

import { Tooltip } from '@/shared/ui/Tooltip';
import { cn } from '@/shared/utils';
import { SESSION_COLOR_FILL, hasSessionMeta, type SessionMeta } from '@/shared/session-meta';

const VISIBLE_TAGS = 2;

/** The colour dot, first tags and note marker of a conversation; renders nothing when it has none. */
export default function SessionMetaBadges({ meta, className }: { meta: SessionMeta; className?: string }) {
  if (!hasSessionMeta(meta)) {
    return null;
  }
  const shown = meta.tags.slice(0, VISIBLE_TAGS);
  const hidden = meta.tags.length - shown.length;

  return (
    <span className={cn('flex min-w-0 items-center gap-1', className)} data-testid="session-meta-badges">
      {meta.color && (
        <span
          role="img"
          aria-label={`Colour ${meta.color}`}
          className={cn('h-2 w-2 flex-shrink-0 rounded-full', SESSION_COLOR_FILL[meta.color])}
        />
      )}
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
