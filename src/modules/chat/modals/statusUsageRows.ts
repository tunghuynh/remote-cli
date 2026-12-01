import type { ProviderUsageSnapshot, ProviderUsageWindow } from '@/shared/types';

const WINDOW_LABELS: Record<string, string> = {
  five_hour: '5-hour limit',
  seven_day: 'Weekly limit',
  seven_day_opus: 'Weekly (Opus)',
  seven_day_sonnet: 'Weekly (Sonnet)',
  overage: 'Overage',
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

export type StatusUsageRow = {
  label: string;
  value: string;
  tone: 'neutral' | 'warning' | 'danger';
};

const describeWindow = (window: ProviderUsageWindow, nowMs: number): StatusUsageRow => {
  const parts: string[] = [];
  if (window.utilization !== undefined) {
    parts.push(`${Math.round(window.utilization * 100)}% used`);
  }
  if (window.status === 'rejected') {
    parts.push('limit reached');
  }
  const resetsIn = window.resetsAt !== undefined ? formatResetsIn(window.resetsAt, nowMs) : null;
  if (resetsIn) {
    parts.push(`resets in ${resetsIn}`);
  }
  return {
    label: WINDOW_LABELS[window.type] ?? window.type.replace(/_/g, ' '),
    value: parts.join(' · ') || 'No data',
    tone: window.status === 'rejected' ? 'danger' : window.status === 'allowed_warning' ? 'warning' : 'neutral',
  };
};

/** One row per window the provider reported, plus when it was last reported. Empty when nothing was reported yet. */
export function buildUsageRows(usage: ProviderUsageSnapshot | undefined, nowMs: number): StatusUsageRow[] {
  if (!usage || usage.windows.length === 0) {
    return [];
  }
  const ageMinutes = Math.max(0, Math.round((nowMs - usage.observedAt) / 60_000));
  return [
    ...usage.windows.map((window) => describeWindow(window, nowMs)),
    { label: 'Usage as of', value: ageMinutes < 1 ? 'just now' : `${ageMinutes}m ago`, tone: 'neutral' as const },
  ];
}
