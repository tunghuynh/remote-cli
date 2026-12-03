// Service Worker for RemoteCLI PWA
// Cache only manifest (needed for PWA install). HTML and JS are never pre-cached
// so a rebuild + refresh always picks up the latest assets.
// Bump when the caching rules change: `activate` deletes every other cache, which also
// purges entries poisoned by an older worker.
const CACHE_NAME = 'claude-ui-v4';
const urlsToCache = [
  '/manifest.json'
];

// An update replaces the build directory in place, so an asset the current page (or a
// newly opened Remote tab) asks for can answer 404 for a moment. Retry for ~2.5s instead
// of handing that failure to the page. Only a 200 is ever cached; retries bypass the HTTP
// cache so a previously cached 404 cannot win.
const ASSET_RETRY_DELAYS_MS = [300, 700, 1500];
const fetchAsset = (request) => {
  const attempt = (index, bypassHttpCache) => {
    const init = bypassHttpCache ? { cache: 'no-store' } : undefined;
    return fetch(request, init).then(response => {
      // An older server answers a missing asset with the SPA HTML at 200. Treat that as
      // a failure too: caching it as JS would raise a MIME error on every later load.
      const htmlFallback = response.status === 200 && /text\/html/i.test(response.headers.get('content-type') || '');
      const retryable = response.status === 404 || response.status >= 500 || htmlFallback;
      if (!retryable || index >= ASSET_RETRY_DELAYS_MS.length) return response;
      return new Promise(resolve => setTimeout(resolve, ASSET_RETRY_DELAYS_MS[index]))
        .then(() => attempt(index + 1, true));
    });
  };
  return attempt(0, false);
};

// Install event
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(urlsToCache))
  );
  self.skipWaiting();
});

// Fetch event — network-first for everything except hashed assets
self.addEventListener('fetch', event => {
  const url = event.request.url;

  // Never intercept API requests or WebSocket upgrades
  if (url.includes('/api/') || url.includes('/ws')) {
    return;
  }

  // Navigation requests (HTML) — always go to network, no caching. `no-store`
  // also bypasses the HTTP cache, so a normal reload picks up a new build instead
  // of a cached document that points at the previous bundle.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request, { cache: 'no-store' }).catch(() => caches.match('/manifest.json').then(() =>
        new Response('<h1>Offline</h1><p>Please check your connection.</p>', {
          headers: { 'Content-Type': 'text/html' }
        })
      ))
    );
    return;
  }

  // Hashed assets (JS/CSS in /assets/) — cache-first since filenames change per build.
  // Only a 200 is cached; a transient 404/5xx is retried by fetchAsset above.
  if (url.includes('/assets/')) {
    event.respondWith(
      caches.match(event.request).then(cached => {
        if (cached) return cached;
        return fetchAsset(event.request).then(response => {
          const htmlFallback = /text\/html/i.test(response.headers.get('content-type') || '');
          if (response.status === 200 && !htmlFallback) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
          }
          return response;
        });
      })
    );
    return;
  }

  // Everything else — network-first. When the network fails and nothing is cached, answer with a
  // proper network error: `respondWith(undefined)` raises "Failed to convert value to 'Response'".
  event.respondWith(
    fetch(event.request).catch(() =>
      caches.match(event.request).then(cached => cached || Response.error())
    )
  );
});

// Activate event — purge old caches
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(cacheNames =>
      Promise.all(
        cacheNames
          .filter(name => name !== CACHE_NAME)
          .map(name => caches.delete(name))
      )
    )
  );
  self.clients.claim();
});

// ---- Badge --------------------------------------------------------------------
// The badge is the number of notifications still shown on this device, so a swipe
// away or a tap lowers it with no bookkeeping. Where getNotifications() is missing
// the count falls back to a counter kept in the cache (it can drift: a push that
// replaces a notification by tag still counts once more).
const BADGE_COUNTER_URL = '/__badge-count';
const SESSION_KEY_PATTERN = /^[0-9a-f]{12}$/;

const readBadgeCounter = async () => {
  try {
    const cache = await caches.open(CACHE_NAME);
    const stored = await cache.match(BADGE_COUNTER_URL);
    return stored ? Number(await stored.text()) || 0 : 0;
  } catch {
    return 0;
  }
};

const writeBadgeCounter = async count => {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(BADGE_COUNTER_URL, new Response(String(count)));
  } catch {
    // The badge is a convenience; never fail a push over it.
  }
};

const countBadge = async delta => {
  if (typeof self.registration.getNotifications === 'function') {
    try {
      return (await self.registration.getNotifications()).length;
    } catch {
      // fall through to the counter
    }
  }
  const next = Math.max(0, (await readBadgeCounter()) + delta);
  await writeBadgeCounter(next);
  return next;
};

// Best effort and the only place the badge is set. 'delta' is the change the caller
// just made, used only by the counter fallback.
const updateBadge = async delta => {
  try {
    const count = await countBadge(delta);
    if (count > 0) {
      await self.navigator.setAppBadge?.(count);
    } else {
      await self.navigator.clearAppBadge?.();
    }
  } catch {
    // Unsupported, or the user turned badges off for this app.
  }
};

// ---- Push ---------------------------------------------------------------------
// Handles both payload shapes: the current one (title/body plus data.code/tag/token)
// and the older fixed one, so an older server and this worker keep working together.
self.addEventListener('push', event => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      try {
        payload = { body: event.data.text() };
      } catch {
        payload = {};
      }
    }
  }
  if (!payload || typeof payload !== 'object') {
    payload = { body: String(payload) };
  }

  const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
  const options = {
    body: payload.body || 'Có thông báo mới',
    icon: '/logo-256.png',
    badge: '/logo-128.png',
    data,
    tag: data.tag || (data.sessionId ? data.sessionId + ':' + (data.code || 'default') : 'global:' + (data.code || 'default')),
    renotify: true
  };

  // Every push must show a notification: Safari revokes the permission otherwise.
  event.waitUntil(
    self.registration.showNotification(payload.title || 'RemoteCLI', options).then(() => updateBadge(1))
  );
});

// ---- Click --------------------------------------------------------------------
// Resolves true once the page confirms it received the message. A page that never
// answers (a Remote tab, a frozen tab) must not swallow the tap.
const CLICK_ACK_DEADLINE_MS = 1000;

const postWithAck = (client, message, timeoutMs) => new Promise(resolve => {
  const channel = new MessageChannel();
  const timer = setTimeout(() => resolve(false), timeoutMs);
  channel.port1.onmessage = () => {
    clearTimeout(timer);
    resolve(true);
  };
  try {
    client.postMessage(message, [channel.port2]);
  } catch {
    clearTimeout(timer);
    resolve(false);
  }
});

const handleNotificationClick = async notification => {
  const data = notification.data || {};
  const scope = self.registration.scope;
  const token = typeof data.token === 'string' && data.token ? data.token : null;
  const legacySessionId = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : null;

  const message = token
    ? { type: 'notification:open', token }
    : {
        type: 'notification:navigate',
        sessionId: legacySessionId,
        provider: data.provider || null,
        urlPath: legacySessionId ? '/session/' + encodeURIComponent(legacySessionId) : '/'
      };
  const openUrl = token
    ? scope + '?n=' + encodeURIComponent(token)
    : legacySessionId
      ? new URL('session/' + encodeURIComponent(legacySessionId), scope).href
      : scope;

  const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const candidates = clientList
    .filter(client => client.url.startsWith(scope))
    .sort((a, b) => Number(b.visibilityState === 'visible') - Number(a.visibilityState === 'visible'));

  // Browsers allow openWindow only for a short time after the tap (Firefox about a
  // second), so every candidate shares one deadline instead of one timeout each.
  // focus() comes first: a suspended Home Screen app only receives the message once
  // it is in front. A page that does not answer (a Remote tab) is simply passed over
  // and the next focus() moves the user on.
  const deadline = Date.now() + CLICK_ACK_DEADLINE_MS;
  for (const client of candidates) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    // Started, not awaited: where a window cannot take focus the promise can stay pending forever,
    // and waiting for it would stop the token from ever reaching the page.
    try {
      Promise.resolve(client.focus()).catch(() => {});
    } catch {
      // Not allowed for this client; the message may still arrive.
    }
    if (await postWithAck(client, message, Math.max(1, deadline - Date.now()))) return;
  }
  try {
    await self.clients.openWindow(openUrl);
  } catch {
    // The click window has closed; there is nothing more to do for this tap.
  }
};

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(
    handleNotificationClick(event.notification).finally(() => updateBadge(-1))
  );
});

// A swipe away closes the notification without a click.
self.addEventListener('notificationclose', event => {
  event.waitUntil(updateBadge(-1));
});

// The page asks to dismiss the notifications of the session it just opened. Others stay.
self.addEventListener('message', event => {
  const message = event.data;
  if (!message || message.type !== 'notification:dismiss') return;
  if (typeof message.sessionKey !== 'string' || !SESSION_KEY_PATTERN.test(message.sessionKey)) return;
  if (typeof self.registration.getNotifications !== 'function') return;

  event.waitUntil((async () => {
    const shown = await self.registration.getNotifications();
    shown
      .filter(notification => (notification.tag || '').startsWith(message.sessionKey + ':'))
      .forEach(notification => notification.close());
    await updateBadge(0);
  })());
});
