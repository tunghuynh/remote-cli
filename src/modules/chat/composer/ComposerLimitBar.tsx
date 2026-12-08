import { useState } from 'react';

import { buildUsageLimits, composerLimit, USAGE_TONE_FILL } from '@/modules/chat/modals/usageLimits';
import type { ProviderUsageSnapshot } from '@/shared/types';

/**
 * Rendered along the top edge of the chat input: a thin bar showing the five-hour rate-limit window
 * (or a window that has been reached). Grey track with a coloured fill (amber past 70%, red past 90% or once reached);
 * pressing it opens the token usage dialog with every window. Renders nothing without a report.
 */
export default function ComposerLimitBar({
  usage,
  onOpen,
}: {
  usage: ProviderUsageSnapshot | null;
  onOpen: () => void;
}) {
  // The countdown in the tooltip is as of when the bar appeared; a new report remounts nothing but changes the fill.
  const [shownAt] = useState(Date.now);
  const limit = usage ? composerLimit(buildUsageLimits(usage, shownAt)) : null;
  if (!limit) {
    return null;
  }

  const percent = Math.round((limit.fraction ?? (limit.tone === 'danger' ? 1 : 0)) * 100);
  const title = [limit.label, limit.fraction === undefined ? null : `${limit.percentText} used`, limit.detail]
    .filter(Boolean)
    .join(' · ');

  return (
    <button
      type="button"
      onClick={onOpen}
      title={title}
      aria-label={title}
      className="group absolute inset-x-0 -top-1 z-10 flex h-3 items-center focus-visible:outline-none"
    >
      <span className="block h-0.5 w-full overflow-hidden rounded-full bg-border/60 transition-all group-hover:h-1 group-focus-visible:h-1">
        <span
          className={`block h-full rounded-full transition-[width] ${USAGE_TONE_FILL[limit.tone]}`}
          style={{ width: `${percent}%` }}
        />
      </span>
    </button>
  );
}
