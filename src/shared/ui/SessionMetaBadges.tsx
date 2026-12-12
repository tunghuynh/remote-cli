import { StickyNote } from 'lucide-react';

import { Tooltip } from '@/shared/ui/Tooltip';
import { cn } from '@/shared/utils';
import type { SessionMeta } from '@/shared/session-meta';

const VISIBLE_TAGS = 2;

/** The first tags and note marker of a conversation; renders nothing when it has neither. The colour is the row's left border. */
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
