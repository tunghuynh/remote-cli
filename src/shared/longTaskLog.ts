/**
 * Keeps the last few times this page's main thread was blocked for a long
 * while, so a "the page froze" report comes with numbers: when, for how long,
 * and on which route.
 *
 * Read it from the browser console:
 *   JSON.parse(localStorage.getItem('remotecli.longTasks.v1'))
 * (in a Remote tab the same key lives on the Controller page under
 * `remote:<peerId>:local:remotecli.longTasks.v1`).
 *
 * A freeze that never ends cannot be recorded by the page it freezes; the open
 * guard covers that case. This covers the ones that end.
 */

export const LONG_TASK_LOG_KEY = 'remotecli.longTasks.v1';
export const LONG_TASK_MIN_MS = 1000;
const MAX_ENTRIES = 12;

export type LongTaskEntry = { at: number; ms: number; path: string };

export function recordLongTask(entry: LongTaskEntry, storage: Pick<Storage, 'getItem' | 'setItem'>): void {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(LONG_TASK_LOG_KEY) ?? '[]');
    const entries = Array.isArray(parsed) ? (parsed as LongTaskEntry[]) : [];
    entries.push(entry);
    storage.setItem(LONG_TASK_LOG_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
    // Storage unavailable or full: the log is a convenience.
  }
}

/** Starts recording; returns a stop function. A no-op where long-task timing does not exist. */
export function startLongTaskLog(win: Window = window): () => void {
  if (typeof PerformanceObserver === 'undefined') return () => {};
  let observer: PerformanceObserver;
  try {
    observer = new PerformanceObserver((list) => {
      for (const task of list.getEntries()) {
        if (task.duration < LONG_TASK_MIN_MS) continue;
        recordLongTask(
          { at: Date.now(), ms: Math.round(task.duration), path: win.location.pathname },
          win.localStorage,
        );
      }
    });
    observer.observe({ type: 'longtask', buffered: true });
  } catch {
    return () => {};
  }
  return () => observer.disconnect();
}
