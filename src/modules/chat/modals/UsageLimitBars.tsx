import { buildUsageLimits, describeUsageAge, USAGE_TONE_FILL } from '@/modules/chat/modals/usageLimits';
import type { ProviderUsageSnapshot } from '@/shared/types';

/**
 * Rendered by the token usage dialog: one progress bar per rate-limit window the
 * account reported, with its percentage and time to reset, and how old the numbers are.
 */
export default function UsageLimitBars({ usage, nowMs }: { usage: ProviderUsageSnapshot; nowMs: number }) {
  const limits = buildUsageLimits(usage, nowMs);
  if (limits.length === 0) {
    return null;
  }

  return (
    <div className="rounded-3xl border border-border/70 bg-background/75 p-4">
      <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">Usage limits</p>
      <div className="mt-3 space-y-3.5">
        {limits.map((limit) => (
          <div key={limit.type}>
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="font-medium text-foreground">{limit.label}</span>
              <span className="font-mono font-semibold text-foreground">{limit.percentText}</span>
            </div>
            <div
              role="progressbar"
              aria-label={limit.label}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={limit.fraction === undefined ? undefined : Math.round(limit.fraction * 100)}
              className="mt-1.5 h-2 overflow-hidden rounded-full bg-muted"
            >
              <div
                className={`h-full rounded-full transition-[width] ${USAGE_TONE_FILL[limit.tone]}`}
                style={{ width: `${Math.round((limit.fraction ?? 0) * 100)}%` }}
              />
            </div>
            {limit.detail && <p className="mt-1 text-xs text-muted-foreground">{limit.detail}</p>}
          </div>
        ))}
      </div>
      <p className="mt-3 text-[11px] text-muted-foreground">Updated {describeUsageAge(usage, nowMs)}</p>
    </div>
  );
}
