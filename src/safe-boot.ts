import { OPEN_GUARD_STORAGE_KEY } from '@/shared/openGuard';
import { PANE_LAYOUT_STORAGE_KEY } from '@/modules/project-workspace/split/paneLayoutStorage';
import { forgetRemoteTabLocalKeys } from '@/shared/transport/controller-tab-storage';
import { clearSelectedRemoteTab } from '@/shared/transport/navigation-storage';

/** Add `?reset=1` to the address to start with nothing remembered about what was open. */
export const RESET_QUERY_PARAM = 'reset';

/**
 * The way out of a page that freezes on load. It runs before the app mounts,
 * so it works even when what the app remembered is exactly what freezes it:
 * the saved split layout and open-guard record (this page's and every Remote
 * tab's) and the selected Host tab are dropped, and `/session/:id` goes to `/`.
 * Nothing else is touched. Returns true when a reset was applied.
 */
export function applyResetRequest(win: Window = window): boolean {
  const url = new URL(win.location.href);
  if (!url.searchParams.has(RESET_QUERY_PARAM)) return false;

  try {
    win.localStorage.removeItem(PANE_LAYOUT_STORAGE_KEY);
    win.localStorage.removeItem(OPEN_GUARD_STORAGE_KEY);
  } catch {
    // Storage unavailable: there is nothing remembered to drop.
  }
  forgetRemoteTabLocalKeys([PANE_LAYOUT_STORAGE_KEY, OPEN_GUARD_STORAGE_KEY]);
  clearSelectedRemoteTab();

  url.searchParams.delete(RESET_QUERY_PARAM);
  const path = url.pathname.replace(/\/session\/[^/]+\/?$/, '/');
  win.history.replaceState(win.history.state, '', `${path}${url.search}${url.hash}`);
  return true;
}
