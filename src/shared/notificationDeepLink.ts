/**
 * Carries a tapped push notification's token from the moment it arrives to the
 * moment the user is signed in and the session can be opened.
 *
 * The token reaches the page two ways: as `?n=<token>` when the tap had to open a
 * new window, or as a service worker message when a window already existed. Both
 * can happen while the login or lock screen is showing, so the token is parked in
 * sessionStorage (this tab only) and consumed once the workspace is mounted.
 */

import { NOTIFICATION_TOKEN_EVENT } from '@/shared/constants';

const PENDING_TOKEN_KEY = 'remotecli.pendingNotificationToken';
const TOKEN_QUERY_PARAM = 'n';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
const SESSION_KEY_PATTERN = /^[0-9a-f]{12}$/;

function readStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** Used by the service worker message listener below and the address-bar capture: parks a token and announces it. */
export function storePendingNotificationToken(token: unknown): boolean {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    return false;
  }
  try {
    readStorage()?.setItem(PENDING_TOKEN_KEY, token);
  } catch {
    // Storage can be blocked; the event below still reaches a mounted workspace.
  }
  window.dispatchEvent(new CustomEvent(NOTIFICATION_TOKEN_EVENT, { detail: token }));
  return true;
}

/** Used by the project workspace (the token effect) to find a token waiting to be resolved. */
export function readPendingNotificationToken(): string | null {
  try {
    const token = readStorage()?.getItem(PENDING_TOKEN_KEY) ?? null;
    return token && TOKEN_PATTERN.test(token) ? token : null;
  } catch {
    return null;
  }
}

/** Used by the project workspace once the server has answered for a token, so it is not resolved twice. */
export function clearPendingNotificationToken(): void {
  try {
    readStorage()?.removeItem(PENDING_TOKEN_KEY);
  } catch {
    // Nothing to clear.
  }
}

/**
 * Used by the app entry before the first render.
 * Parks a `?n=` token from the address bar and removes it from the URL so a
 * reload or a copied link does not carry it. Returns whether a token was found.
 */
export function captureNotificationTokenFromLocation(): boolean {
  const url = new URL(window.location.href);
  const token = url.searchParams.get(TOKEN_QUERY_PARAM);
  if (token === null) {
    return false;
  }

  url.searchParams.delete(TOKEN_QUERY_PARAM);
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  return storePendingNotificationToken(token);
}

/**
 * Used by the app entry before the first render.
 * Listens for the service worker's tap message at the app root, before any auth
 * gate, and acknowledges it so the worker does not open a second window.
 */
export function listenForNotificationOpenMessages(): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return () => {};
  }

  const handleMessage = (event: MessageEvent) => {
    if (event.data?.type !== 'notification:open') {
      return;
    }
    const stored = storePendingNotificationToken(event.data.token);
    event.ports?.[0]?.postMessage(stored ? 'ok' : 'ignored');
  };
  navigator.serviceWorker.addEventListener('message', handleMessage);
  return () => navigator.serviceWorker.removeEventListener('message', handleMessage);
}

/** Used by the project workspace after a token resolved: tells the service worker to close the notifications of the session just opened. */
export async function dismissSessionNotifications(sessionKey: unknown): Promise<void> {
  if (typeof sessionKey !== 'string' || !SESSION_KEY_PATTERN.test(sessionKey)) {
    return;
  }
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  try {
    const registration = await navigator.serviceWorker.ready;
    registration.active?.postMessage({ type: 'notification:dismiss', sessionKey });
  } catch {
    // The worker is not ready; the notifications simply stay until swiped away.
  }
}
