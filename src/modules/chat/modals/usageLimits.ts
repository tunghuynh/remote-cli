import type { ProviderUsageSnapshot, ProviderUsageWindow } from '@/shared/types';

const WINDOW_LABELS: Record<string, string> = {
  five_hour: '5-hour limit',
  seven_day: 'Weekly limit',
  seven_day_opus: 'Weekly (Opus)',
  seven_day_sonnet: 'Weekly (Sonnet)',
  overage: 'Overage',
};

/** Order of the bars: the short window first, then the weekly ones, anything else after. */
const WINDOW_ORDER = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'overage'];

const WARNING_FRACTION = 0.7;
const DANGER_FRACTION = 0.9;

export type UsageTone = 'normal' | 'warning' | 'danger';

/** Tailwind fill colour of a bar per tone. */
export const USAGE_TONE_FILL: Record<UsageTone, string> = {
  normal: 'bg-primary',
  warning: 'bg-amber-500',
  danger: 'bg-red-500',
};

export type UsageLimit = {
  type: string;
  label: string;
  /** 0-1, how full the bar is; undefined when the provider gave no percentage. */
  fraction?: number;
  percentText: string;
  /** "resets in 2h 10m", "limit reached", or empty. */
  detail: string;
  tone: UsageTone;
  /** The provider refused requests on this window. */
  reached: boolean;
};

/** "2h 10m", "35m", "3d 4h": how long until a window resets, or null once the time has passed. */
export function formatResetsIn(resetsAtSeconds: number, nowMs: number): string | null {
  const minutes = Math.floor((resetsAtSeconds * 1000 - nowMs) / 60_000);
  if (minutes < 0) {
    return null;
  }
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) {
    return `${days}d ${hours}h`;
  }
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/** The bar's colour: the provider's own verdict wins, otherwise how full the window is. */
export function toneOf(window: Pick<ProviderUsageWindow, 'status' | 'utilization'>): UsageTone {
  if (window.status === 'rejected' || (window.utilization ?? 0) >= DANGER_FRACTION) {
    return 'danger';
  }
  if (window.status === 'allowed_warning' || (window.utilization ?? 0) >= WARNING_FRACTION) {
    return 'warning';
  }
  return 'normal';
}

const orderOf = (type: string) => {
  const index = WINDOW_ORDER.indexOf(type);
  return index === -1 ? WINDOW_ORDER.length : index;
};

const describeWindow = (window: ProviderUsageWindow, nowMs: number): UsageLimit => {
  const resetsIn = window.resetsAt !== undefined ? formatResetsIn(window.resetsAt, nowMs) : null;
  const detail = [window.status === 'rejected' ? 'limit reached' : null, resetsIn ? `resets in ${resetsIn}` : null]
    .filter(Boolean)
    .join(' · ');
  return {
    type: window.type,
    label: WINDOW_LABELS[window.type] ?? window.type.replace(/_/g, ' '),
    fraction: window.utilization,
    percentText: window.utilization === undefined ? '–' : `${Math.round(window.utilization * 100)}%`,
    detail,
    tone: toneOf(window),
    reached: window.status === 'rejected',
  };
};

/** One entry per window the provider reported, ordered for display. Empty when nothing was reported yet. */
export function buildUsageLimits(usage: ProviderUsageSnapshot | null | undefined, nowMs: number): UsageLimit[] {
  if (!usage) {
    return [];
  }
  return [...usage.windows]
    .sort((a, b) => orderOf(a.type) - orderOf(b.type))
    .map((window) => describeWindow(window, nowMs));
}

/** The window closest to its limit (a reached limit counts as full), or null when there is none. */
export function mostConstrainedLimit(limits: UsageLimit[]): UsageLimit | null {
  let best: UsageLimit | null = null;
  let bestScore = -1;
  for (const limit of limits) {
    const score = limit.tone === 'danger' && limit.fraction === undefined ? 1 : limit.fraction ?? 0;
    if (score > bestScore) {
      best = limit;
      bestScore = score;
    }
  }
  return best;
}

/**
 * The window the chat input's bar follows: the five-hour window, the one that stops a working day,
 * unless another window has already been reached (then that one is what blocks the next message).
 * Falls back to the fullest window when the provider reported no five-hour window.
 */
export function composerLimit(limits: UsageLimit[]): UsageLimit | null {
  return limits.find((limit) => limit.reached)
    ?? limits.find((limit) => limit.type === 'five_hour')
    ?? mostConstrainedLimit(limits);
}

/** "just now" / "5m ago": how stale the snapshot is. */
export function describeUsageAge(usage: ProviderUsageSnapshot, nowMs: number): string {
  const minutes = Math.max(0, Math.round((nowMs - usage.observedAt) / 60_000));
  return minutes < 1 ? 'just now' : `${minutes}m ago`;
}
