import fs from 'node:fs';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (event: any) => void;

const SCOPE = 'https://app.example/';
const swSource = fs.readFileSync(path.resolve(__dirname, '../../../public/sw.js'), 'utf8');

type FakeNotification = { tag: string; data: unknown; close: ReturnType<typeof vi.fn> };

/** Runs public/sw.js against a minimal worker scope and returns its handlers and fakes. */
function loadServiceWorker(options: { withGetNotifications?: boolean } = {}) {
  const withGetNotifications = options.withGetNotifications ?? true;
  const handlers: Record<string, Handler> = {};
  const shown: FakeNotification[] = [];
  const cacheStore = new Map<string, string>();

  const registration: Record<string, unknown> = {
    scope: SCOPE,
    showNotification: vi.fn(async (_title: string, opts: { tag: string; data: unknown }) => {
      const index = shown.findIndex((item) => item.tag === opts.tag);
      const entry: FakeNotification = { tag: opts.tag, data: opts.data, close: vi.fn() };
      entry.close.mockImplementation(() => {
        const at = shown.indexOf(entry);
        if (at >= 0) shown.splice(at, 1);
      });
      if (index >= 0) shown.splice(index, 1);
      shown.push(entry);
    }),
  };
  if (withGetNotifications) {
    registration.getNotifications = vi.fn(async () => [...shown]);
  }

  const navigatorStub = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
  const clients = { matchAll: vi.fn(async () => [] as any[]), openWindow: vi.fn(async () => null) };
  const fakeCaches = {
    keys: async () => [],
    delete: async () => true,
    open: async () => ({
      addAll: async () => {},
      match: async (key: string) => (cacheStore.has(key) ? new Response(cacheStore.get(key)) : undefined),
      put: async (key: string, response: Response) => { cacheStore.set(key, await response.text()); },
    }),
  };

  const self = {
    addEventListener: (type: string, fn: Handler) => { handlers[type] = fn; },
    registration,
    navigator: navigatorStub,
    clients,
    location: { origin: 'https://app.example' },
    skipWaiting: () => {},
  };

  new Function('self', 'caches', 'fetch', 'setTimeout', 'clearTimeout', 'MessageChannel', swSource)(
    self, fakeCaches, vi.fn(), setTimeout, clearTimeout, MessageChannel,
  );

  const fire = async (type: string, event: Record<string, unknown>) => {
    const waits: Promise<unknown>[] = [];
    handlers[type]({ ...event, waitUntil: (promise: Promise<unknown>) => waits.push(promise) });
    await Promise.all(waits);
  };
  const push = (payload: unknown) => fire('push', { data: { json: () => payload, text: () => String(payload) } });

  return { handlers, shown, registration, navigatorStub, clients, cacheStore, fire, push };
}

describe('service worker push handling', () => {
  beforeEach(() => vi.useRealTimers());

  it('shows the new payload with its tag and sets the badge to the shown count', async () => {
    const sw = loadServiceWorker();
    await sw.push({ title: 'demo', body: 'Cần bạn duyệt', data: { code: 'permission.required', tag: 'abc123abc123:permission.required:ff', token: 'tok' } });

    expect(sw.registration.showNotification).toHaveBeenCalledWith('demo', expect.objectContaining({
      body: 'Cần bạn duyệt',
      tag: 'abc123abc123:permission.required:ff',
      data: expect.objectContaining({ token: 'tok' }),
    }));
    expect(sw.navigatorStub.setAppBadge).toHaveBeenLastCalledWith(1);
  });

  it('still shows the older fixed payload', async () => {
    const sw = loadServiceWorker();
    await sw.push({ title: 'RemoteCLI', body: 'Có kết quả mới', data: { url: '/' } });

    expect(sw.registration.showNotification).toHaveBeenCalledWith('RemoteCLI', expect.objectContaining({
      body: 'Có kết quả mới',
      tag: 'global:default',
    }));
  });

  it('counts a replaced notification once and distinct approvals separately', async () => {
    const sw = loadServiceWorker();
    await sw.push({ title: 'a', body: 'Đã xong', data: { tag: 'aaaaaaaaaaaa:run.stopped' } });
    await sw.push({ title: 'a', body: 'Đã xong', data: { tag: 'aaaaaaaaaaaa:run.stopped' } });
    expect(sw.navigatorStub.setAppBadge).toHaveBeenLastCalledWith(1);

    await sw.push({ title: 'a', body: 'Cần bạn duyệt', data: { tag: 'aaaaaaaaaaaa:permission.required:01' } });
    await sw.push({ title: 'a', body: 'Cần bạn duyệt', data: { tag: 'aaaaaaaaaaaa:permission.required:02' } });
    expect(sw.navigatorStub.setAppBadge).toHaveBeenLastCalledWith(3);
  });

  it('lowers the badge when a notification is swiped away and clears it at zero', async () => {
    const sw = loadServiceWorker();
    await sw.push({ title: 'a', body: 'x', data: { tag: 'aaaaaaaaaaaa:run.stopped' } });

    sw.shown.length = 0;
    await sw.fire('notificationclose', {});

    expect(sw.navigatorStub.clearAppBadge).toHaveBeenCalled();
  });

  it('dismisses only the notifications of the given session', async () => {
    const sw = loadServiceWorker();
    await sw.push({ title: 'a', body: 'x', data: { tag: 'aaaaaaaaaaaa:run.stopped' } });
    await sw.push({ title: 'b', body: 'y', data: { tag: 'bbbbbbbbbbbb:permission.required:01' } });

    await sw.fire('message', { data: { type: 'notification:dismiss', sessionKey: 'aaaaaaaaaaaa' } });

    expect(sw.shown.map((item) => item.tag)).toEqual(['bbbbbbbbbbbb:permission.required:01']);
    expect(sw.navigatorStub.setAppBadge).toHaveBeenLastCalledWith(1);

    await sw.fire('message', { data: { type: 'notification:dismiss', sessionKey: 'not-a-session-key' } });
    expect(sw.shown).toHaveLength(1);
  });

  it('falls back to a cached counter where getNotifications is missing', async () => {
    const sw = loadServiceWorker({ withGetNotifications: false });
    await sw.push({ title: 'a', body: 'x', data: { tag: 'aaaaaaaaaaaa:run.stopped' } });
    await sw.push({ title: 'a', body: 'x', data: { tag: 'bbbbbbbbbbbb:run.stopped' } });
    expect(sw.navigatorStub.setAppBadge).toHaveBeenLastCalledWith(2);

    await sw.fire('notificationclose', {});
    expect(sw.navigatorStub.setAppBadge).toHaveBeenLastCalledWith(1);
  });

  it('does not fail the push when the badge API rejects', async () => {
    const sw = loadServiceWorker();
    sw.navigatorStub.setAppBadge.mockRejectedValue(new Error('badges are off'));

    await expect(sw.push({ title: 'a', body: 'x', data: { tag: 'aaaaaaaaaaaa:run.stopped' } })).resolves.toBeUndefined();
    expect(sw.registration.showNotification).toHaveBeenCalled();
  });
});

describe('service worker notification click', () => {
  const clickEvent = (data: Record<string, unknown>) => ({ notification: { data, close: vi.fn() } });

  function pageThatAnswers(visibilityState: string, answers: boolean) {
    return {
      url: SCOPE,
      visibilityState,
      focus: vi.fn(async () => {}),
      postMessage: vi.fn((_message: unknown, ports: MessagePort[]) => {
        if (answers) ports[0].postMessage('ok');
      }),
    };
  }

  it('hands the token to the visible page and does not open another window', async () => {
    const sw = loadServiceWorker();
    const hidden = pageThatAnswers('hidden', true);
    const visible = pageThatAnswers('visible', true);
    sw.clients.matchAll.mockResolvedValue([hidden, visible]);

    await sw.fire('notificationclick', clickEvent({ token: 'tok_1' }));

    expect(visible.postMessage).toHaveBeenCalledWith({ type: 'notification:open', token: 'tok_1' }, expect.any(Array));
    expect(hidden.postMessage).not.toHaveBeenCalled();
    expect(sw.clients.openWindow).not.toHaveBeenCalled();
  });

  it('opens a window with the token when no page answers', async () => {
    vi.useFakeTimers();
    const sw = loadServiceWorker();
    const silent = pageThatAnswers('visible', false);
    sw.clients.matchAll.mockResolvedValue([silent]);

    const done = sw.fire('notificationclick', clickEvent({ token: 'tok 2/x' }));
    await vi.advanceTimersByTimeAsync(2000);
    await done;

    expect(sw.clients.openWindow).toHaveBeenCalledWith(`${SCOPE}?n=tok%202%2Fx`);
  });

  it('opens a window straight away when none exists, using the worker scope', async () => {
    const sw = loadServiceWorker();
    await sw.fire('notificationclick', clickEvent({ token: 'tok_3' }));
    expect(sw.clients.openWindow).toHaveBeenCalledWith(`${SCOPE}?n=tok_3`);
  });

  it('still honours a notification that carries a session id instead of a token', async () => {
    const sw = loadServiceWorker();
    const page = pageThatAnswers('visible', true);
    sw.clients.matchAll.mockResolvedValue([page]);

    await sw.fire('notificationclick', clickEvent({ sessionId: 's-1', provider: 'claude' }));

    expect(page.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'notification:navigate', sessionId: 's-1', provider: 'claude' }),
      expect.any(Array),
    );
  });

  it('ignores pages outside the worker scope', async () => {
    const sw = loadServiceWorker();
    sw.clients.matchAll.mockResolvedValue([{ ...pageThatAnswers('visible', true), url: 'https://other.example/' }]);

    await sw.fire('notificationclick', clickEvent({ token: 'tok_4' }));

    expect(sw.clients.openWindow).toHaveBeenCalled();
  });
});

describe('service worker edge cases', () => {
  const clickEvent = (data: Record<string, unknown>) => ({ notification: { data, close: vi.fn() } });
  const silentPage = () => ({
    url: SCOPE,
    visibilityState: 'visible',
    focus: vi.fn(async () => {}),
    postMessage: vi.fn(),
  });

  it('shows a notification even for an empty push', async () => {
    const sw = loadServiceWorker();
    await sw.fire('push', { data: null });

    expect(sw.registration.showNotification).toHaveBeenCalledWith('RemoteCLI', expect.objectContaining({
      body: 'Có thông báo mới',
      tag: 'global:default',
    }));
  });

  it('shows a notification for a push whose JSON is not an object', async () => {
    const sw = loadServiceWorker();
    await sw.fire('push', { data: { json: () => null, text: () => 'null' } });
    await sw.fire('push', { data: { json: () => 42, text: () => '42' } });
    await sw.fire('push', { data: { json: () => ({ title: 't', body: 'b', data: 'oops' }), text: () => '' } });

    expect(sw.registration.showNotification).toHaveBeenCalledTimes(3);
  });

  it('waits one shared deadline for unresponsive pages before opening a window', async () => {
    vi.useFakeTimers();
    const sw = loadServiceWorker();
    sw.clients.matchAll.mockResolvedValue([silentPage(), silentPage(), silentPage()]);

    const done = sw.fire('notificationclick', clickEvent({ token: 'tok_deadline' }));
    await vi.advanceTimersByTimeAsync(1100);
    await done;

    expect(sw.clients.openWindow).toHaveBeenCalledWith(`${SCOPE}?n=tok_deadline`);
  });

  it('hands the token over even when focus() never settles', async () => {
    const sw = loadServiceWorker();
    const page = {
      url: SCOPE,
      visibilityState: 'visible',
      focus: vi.fn(() => new Promise(() => {})),
      postMessage: vi.fn((_message: unknown, ports: MessagePort[]) => { ports[0].postMessage('ok'); }),
    };
    sw.clients.matchAll.mockResolvedValue([page]);

    await sw.fire('notificationclick', clickEvent({ token: 'tok_focus' }));

    expect(page.focus).toHaveBeenCalled();
    expect(page.postMessage).toHaveBeenCalledWith({ type: 'notification:open', token: 'tok_focus' }, expect.any(Array));
    expect(sw.clients.openWindow).not.toHaveBeenCalled();
  });

  it('does not fail the click when the browser refuses to open a window', async () => {
    const sw = loadServiceWorker();
    sw.clients.openWindow.mockRejectedValue(new Error('click window closed'));

    await expect(sw.fire('notificationclick', clickEvent({ token: 'tok_refused' }))).resolves.toBeUndefined();
  });

  it('encodes a legacy session id in the URL it opens', async () => {
    const sw = loadServiceWorker();
    await sw.fire('notificationclick', clickEvent({ sessionId: 'a b/c' }));

    expect(sw.clients.openWindow).toHaveBeenCalledWith(`${SCOPE}session/a%20b%2Fc`);
  });
});
