// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NOTIFICATION_TOKEN_EVENT } from '@/shared/constants';
import {
  captureNotificationTokenFromLocation,
  clearPendingNotificationToken,
  dismissSessionNotifications,
  listenForNotificationOpenMessages,
  readPendingNotificationToken,
  storePendingNotificationToken,
} from '@/shared/notificationDeepLink';

describe('notification deep link token', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('parks a valid token, announces it and refuses malformed ones', () => {
    const heard: string[] = [];
    const listener = (event: Event) => heard.push((event as CustomEvent<string>).detail);
    window.addEventListener(NOTIFICATION_TOKEN_EVENT, listener);

    expect(storePendingNotificationToken('abc_DEF-123')).toBe(true);
    expect(readPendingNotificationToken()).toBe('abc_DEF-123');
    expect(heard).toEqual(['abc_DEF-123']);

    for (const bad of ['', 'has space', '../etc', 'a'.repeat(513), null, undefined, 7]) {
      expect(storePendingNotificationToken(bad)).toBe(false);
    }
    expect(readPendingNotificationToken()).toBe('abc_DEF-123');

    clearPendingNotificationToken();
    expect(readPendingNotificationToken()).toBeNull();
    window.removeEventListener(NOTIFICATION_TOKEN_EVENT, listener);
  });

  it('takes ?n= out of the address bar and keeps the rest of the URL', () => {
    window.history.replaceState(null, '', '/session/abc?x=1&n=tok_123#frag');

    expect(captureNotificationTokenFromLocation()).toBe(true);

    expect(readPendingNotificationToken()).toBe('tok_123');
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/session/abc?x=1#frag');
  });

  it('does nothing without a token in the address bar', () => {
    window.history.replaceState(null, '', '/session/abc?x=1');
    expect(captureNotificationTokenFromLocation()).toBe(false);
    expect(readPendingNotificationToken()).toBeNull();
    expect(window.location.search).toBe('?x=1');
  });

  it('still drops a malformed ?n= from the URL without parking it', () => {
    window.history.replaceState(null, '', '/?n=not%20valid');
    expect(captureNotificationTokenFromLocation()).toBe(false);
    expect(readPendingNotificationToken()).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('parks the token from a service worker message and acknowledges it', () => {
    let handler: ((event: MessageEvent) => void) | undefined;
    const serviceWorker = {
      addEventListener: vi.fn((_type: string, fn: (event: MessageEvent) => void) => { handler = fn; }),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal('navigator', { serviceWorker });
    const stop = listenForNotificationOpenMessages();

    const ack = vi.fn();
    handler?.({ data: { type: 'notification:open', token: 'tok_9' }, ports: [{ postMessage: ack }] } as unknown as MessageEvent);
    expect(readPendingNotificationToken()).toBe('tok_9');
    expect(ack).toHaveBeenCalledWith('ok');

    const ignoredAck = vi.fn();
    handler?.({ data: { type: 'something-else' }, ports: [{ postMessage: ignoredAck }] } as unknown as MessageEvent);
    expect(ignoredAck).not.toHaveBeenCalled();

    stop();
    expect(serviceWorker.removeEventListener).toHaveBeenCalled();
  });

  it('asks the worker to dismiss only for a well formed session key', async () => {
    const postMessage = vi.fn();
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ active: { postMessage } }) } });

    await dismissSessionNotifications('not-a-key');
    await dismissSessionNotifications(undefined);
    expect(postMessage).not.toHaveBeenCalled();

    await dismissSessionNotifications('0123456789ab');
    expect(postMessage).toHaveBeenCalledWith({ type: 'notification:dismiss', sessionKey: '0123456789ab' });
  });
});
