/**
 * Remembers which conversations are being opened, so a page that froze while
 * opening one does not open it again on the next load.
 *
 * The app restores the last layout and the `/session/:id` URL on every load. If
 * opening a conversation locks the page, reloading would restore it and lock
 * the page again, forever. So an open is "armed" (written to storage) when a
 * conversation is selected and "settled" (removed) once its transcript has
 * rendered and the page has stayed responsive. An id still armed on the next
 * load was never settled: it is skipped once, and the user is told.
 *
 * Storage is `localStorage`, which a Remote tab shims in memory and mirrors to
 * its Controller page, so the same record survives a reload there too.
 */

export const OPEN_GUARD_STORAGE_KEY = 'remotecli.openGuard.v1';

/** An armed id older than this is a stale leftover (a closed tab), not a freeze. */
export const OPEN_GUARD_MAX_AGE_MS = 10 * 60 * 1000;

const MAX_IDS = 16;

type GuardRecord = Record<string, number>;

type GuardStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const defaultStorage = (): GuardStorage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

function read(storage: GuardStorage): GuardRecord {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(OPEN_GUARD_STORAGE_KEY) ?? 'null');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record: GuardRecord = {};
    for (const [id, at] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof at === 'number' && Number.isFinite(at)) record[id] = at;
    }
    return record;
  } catch {
    return {};
  }
}

function write(storage: GuardStorage, record: GuardRecord): void {
  try {
    const ids = Object.keys(record);
    if (ids.length === 0) {
      storage.removeItem(OPEN_GUARD_STORAGE_KEY);
      return;
    }
    // Keep the newest ids if something armed without ever settling.
    const kept = ids.sort((a, b) => (record[b] as number) - (record[a] as number)).slice(0, MAX_IDS);
    const next: GuardRecord = {};
    for (const id of kept) next[id] = record[id] as number;
    storage.setItem(OPEN_GUARD_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable (private mode, quota): the guard just does not protect.
  }
}

/** Marks a conversation as "being opened". Call as soon as it is selected. */
export function armOpenGuard(sessionId: string, now = Date.now(), storage = defaultStorage()): void {
  if (!storage || !sessionId) return;
  const record = read(storage);
  record[sessionId] = now;
  write(storage, record);
}

/** Marks it as opened. Safe to call for an id that was never armed. */
export function settleOpenGuard(sessionId: string, storage = defaultStorage()): void {
  if (!storage || !sessionId) return;
  const record = read(storage);
  if (!(sessionId in record)) return;
  delete record[sessionId];
  write(storage, record);
}

/**
 * Returns the conversations whose last open never settled, and forgets them,
 * so each one is skipped exactly once. Entries past `OPEN_GUARD_MAX_AGE_MS`
 * are dropped without being reported.
 */
export function takeUnsettledOpens(now = Date.now(), storage = defaultStorage()): string[] {
  if (!storage) return [];
  const record = read(storage);
  const unsettled = Object.keys(record).filter((id) => now - (record[id] as number) <= OPEN_GUARD_MAX_AGE_MS);
  if (Object.keys(record).length > 0) {
    try {
      storage.removeItem(OPEN_GUARD_STORAGE_KEY);
    } catch {
      // Nothing more to do.
    }
  }
  return unsettled;
}

let bootSkipped: Set<string> | null = null;

/**
 * The conversations skipped for this page load. Computed once on first call,
 * because reading consumes the record and several components ask.
 */
export function getBootSkippedSessions(): ReadonlySet<string> {
  if (!bootSkipped) bootSkipped = new Set(takeUnsettledOpens());
  return bootSkipped;
}

/** The user chose to open a skipped conversation after all. */
export function releaseSkippedSession(sessionId: string): void {
  getBootSkippedSessions();
  bootSkipped?.delete(sessionId);
}

/** Test seam: forget the per-load result. */
export function resetBootSkippedSessionsForTests(): void {
  bootSkipped = null;
}
