import type { LLMProvider, ProviderUsageSnapshot, ProviderUsageWindow } from '@/shared/types.js';

type AnyRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is AnyRecord => typeof value === 'object' && value !== null && !Array.isArray(value);

const WINDOW_STATUSES = new Set(['allowed', 'allowed_warning', 'rejected']);

const toWindow = (type: string, raw: unknown): ProviderUsageWindow | null => {
  if (!isRecord(raw)) {
    return null;
  }
  const utilization = typeof raw.utilization === 'number' && Number.isFinite(raw.utilization)
    ? Math.min(Math.max(raw.utilization, 0), 1)
    : undefined;
  const status = typeof raw.status === 'string' && WINDOW_STATUSES.has(raw.status)
    ? (raw.status as ProviderUsageWindow['status'])
    : 'allowed';
  const resetsAt = typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) ? raw.resetsAt : undefined;
  if (utilization === undefined && resetsAt === undefined && status === 'allowed') {
    return null;
  }
  return { type, utilization, resetsAt, status };
};

/**
 * Reads the windows out of a Claude `rate_limit_event`'s info. The CLI reports every window it
 * knows in `unifiedWindows` (five_hour, seven_day, ...); an older CLI only fills the top-level
 * fields for the window that changed. Utilization is a 0-1 fraction.
 */
export function readClaudeRateLimitWindows(info: unknown): ProviderUsageWindow[] {
  if (!isRecord(info)) {
    return [];
  }
  const windows: ProviderUsageWindow[] = [];
  if (isRecord(info.unifiedWindows)) {
    for (const [type, raw] of Object.entries(info.unifiedWindows)) {
      const window = toWindow(type, raw);
      if (window) {
        windows.push(window);
      }
    }
  }
  if (windows.length === 0 && typeof info.rateLimitType === 'string') {
    const window = toWindow(info.rateLimitType, info);
    if (window) {
      windows.push(window);
    }
  }
  return windows;
}

/**
 * The last rate-limit windows a provider reported while a session ran in a project folder.
 * Kept in memory per provider and folder: the account behind a folder can differ (wrapper),
 * and a window only changes when its provider says so, so the newest report per window wins.
 */
export class ProviderUsageService {
  private readonly snapshots = new Map<string, ProviderUsageSnapshot>();

  constructor(private readonly now: () => number = Date.now) {}

  record(provider: LLMProvider, cwd: string | undefined, windows: ProviderUsageWindow[]): void {
    if (!cwd || windows.length === 0) {
      return;
    }
    const key = `${provider}:${cwd}`;
    const merged = new Map((this.snapshots.get(key)?.windows ?? []).map((window) => [window.type, window]));
    for (const window of windows) {
      merged.set(window.type, window);
    }
    this.snapshots.set(key, { observedAt: this.now(), windows: [...merged.values()] });
  }

  get(provider: LLMProvider, cwd: string | undefined): ProviderUsageSnapshot | undefined {
    return cwd ? this.snapshots.get(`${provider}:${cwd}`) : undefined;
  }
}

export const providerUsageService = new ProviderUsageService();
