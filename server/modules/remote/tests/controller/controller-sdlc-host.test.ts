/**
 * The Controller's proxy for an sdlc Host (`hostKind: 'sdlc'`): CORS for the sandboxed tab (`Origin: null`),
 * its own token error codes and status answer, no RemoteCLI route table, a Host 403 passing through, and
 * sockets that keep their one-time ticket. A RemoteCLI Host next to it keeps every answer it had.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { send } from '../support/http-test-client.js';
import { waitUntil, withHarness } from '../support/proxy-harness.js';
import { closed, withGatewayHarness } from '../support/ws-gateway-harness.js';

const TICKET = 'a1B2c3D4e5F6g7H8i9J0';

describe('sdlc Host: HTTP', () => {
  it('answers a preflight for the origin null without a token, with the documented allow lists and no credentials', async () => {
    await withHarness({ hostKind: 'sdlc' }, async (h) => {
      const res = await send(h.port, {
        method: 'OPTIONS',
        path: `/r/${h.peerId}/api/health`,
        headers: { origin: 'null', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
      });
      assert.equal(res.status, 204);
      assert.equal(res.headers['access-control-allow-origin'], 'null');
      assert.equal(res.headers['access-control-allow-methods'], 'GET, POST, PUT, PATCH, DELETE');
      assert.equal(res.headers['access-control-allow-headers'], 'authorization, content-type, accept, accept-language, if-none-match, if-modified-since, range, x-request-id');
      assert.equal(res.headers['access-control-max-age'], '600');
      assert.equal(res.headers['access-control-allow-credentials'], undefined);
      assert.match(String(res.headers.vary), /Origin/);
      assert.equal(h.link.streams.length, 0);
    });
  });

  it('accepts the origin of its own page, refuses a foreign origin', async () => {
    await withHarness({ hostKind: 'sdlc' }, async (h) => {
      const own = await send(h.port, { method: 'OPTIONS', path: `/r/${h.peerId}/api/health`, headers: { origin: `http://127.0.0.1:${h.port}` } });
      assert.equal(own.status, 204);
      assert.equal(own.headers['access-control-allow-origin'], `http://127.0.0.1:${h.port}`);
      const foreign = await send(h.port, { path: `/r/${h.peerId}/api/health`, headers: { ...h.auth(), origin: 'https://evil.example' } });
      assert.equal(foreign.status, 403);
      assert.equal(foreign.headers['access-control-allow-origin'], undefined);
    });
  });

  it('answers token errors with tab-token-invalid / tab-token-expired and a bare error body', async () => {
    await withHarness({ hostKind: 'sdlc' }, async (h) => {
      for (const headers of [{}, h.auth('garbage'), h.auth(h.otherPeerToken), h.auth(h.mainJwt)]) {
        const res = await send(h.port, { path: `/r/${h.peerId}/api/health`, headers: { ...headers, origin: 'null' } });
        assert.equal(res.status, 401);
        assert.equal(res.headers['access-control-allow-origin'], 'null', 'the tab must be able to read the 401 to renew its token');
        const body = res.json<{ success?: boolean; error: { code: string } }>();
        assert.equal(body.error.code, 'tab-token-invalid');
        assert.equal(body.success, undefined);
      }
      const inQuery = await send(h.port, { path: `/r/${h.peerId}/api/health?token=${h.tabToken}`, headers: { origin: 'null' } });
      assert.equal(inQuery.status, 401);
    });
  });

  it('reports an expired token as tab-token-expired', async () => {
    await withHarness({ hostKind: 'sdlc' }, async (h) => {
      h.clock.advance(60 * 60_000);
      const realNow = Date.now;
      Date.now = () => realNow() + 60 * 60_000;
      try {
        const res = await send(h.port, { path: `/r/${h.peerId}/api/health`, headers: { ...h.auth(), origin: 'null' } });
        assert.equal(res.status, 401);
        assert.equal(res.json<{ error: { code: string } }>().error.code, 'tab-token-expired');
      } finally {
        Date.now = realNow;
      }
    });
  });

  it('answers /api/auth/status itself in the sdlc shape', async () => {
    await withHarness({ hostKind: 'sdlc' }, async (h) => {
      const res = await send(h.port, { path: `/r/${h.peerId}/api/auth/status`, headers: { ...h.auth(), origin: 'null' } });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json(), { role: 'controller', needsSetup: false, authenticated: true });
      assert.equal(h.link.streams.length, 0);
    });
  });

  it('forwards any /api path without the RemoteCLI route table; only the token-free canonical target and allowed headers travel', async () => {
    await withHarness({ hostKind: 'sdlc', productionPolicy: true }, async (h) => {
      const pending = send(h.port, {
        method: 'POST',
        path: `/r/${h.peerId}/api/ws/ticket?x=1&token=${h.tabToken}`,
        headers: { ...h.auth(), origin: 'null', 'content-type': 'application/json', cookie: 'a=b' },
        body: '{}',
      });
      const stream = await h.nextStream();
      const meta = stream.open.kind === 'http' ? stream.open.meta : null;
      assert.ok(meta);
      assert.equal(meta.method, 'POST');
      assert.equal(meta.path, '/api/ws/ticket?x=1');
      assert.deepEqual(Object.keys(meta.headers).sort(), ['content-length', 'content-type']);
      assert.ok(!JSON.stringify(meta).includes(h.tabToken));
      stream.respond({ status: 200, headers: { 'content-type': 'application/json' } });
      stream.body('{"ticket":"t"}', true);
      const res = await pending;
      assert.equal(res.status, 200);
      assert.equal(res.headers['access-control-allow-origin'], 'null');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
    });
  });

  it('refuses a path outside /api, a traversal and a method outside the list, before any stream', async () => {
    await withHarness({ hostKind: 'sdlc' }, async (h) => {
      for (const [method, path] of [['GET', '/health'], ['GET', '/api/%2e%2e/x'], ['GET', '/..'], ['TRACE', '/api/x'], ['GET', '/x/api']]) {
        const res = await send(h.port, { method, path: `/r/${h.peerId}${path}`, headers: { ...h.auth(), origin: 'null' } });
        assert.equal(res.status, 403, `${method} ${path}`);
      }
      assert.equal(h.link.streams.length, 0);
    });
  });

  it('passes a Host 403 through but turns a Host 401 into 502 REMOTE_UPSTREAM_AUTH', async () => {
    await withHarness({ hostKind: 'sdlc' }, async (h) => {
      const forbidden = send(h.port, { path: `/r/${h.peerId}/api/shell/ticket`, headers: { ...h.auth(), origin: 'null' } });
      (await h.nextStream(0)).respond({ status: 403, headers: { 'content-type': 'application/json' } });
      (await h.nextStream(0)).body('{"error":"terminal-disabled"}', true);
      const res403 = await forbidden;
      assert.equal(res403.status, 403);

      const unauthorized = send(h.port, { path: `/r/${h.peerId}/api/x`, headers: { ...h.auth(), origin: 'null' } });
      (await h.nextStream(1)).respond({ status: 401, headers: {} });
      const res401 = await unauthorized;
      assert.equal(res401.status, 502);
      assert.equal(res401.json<{ error: { code: string } }>().error.code, 'REMOTE_UPSTREAM_AUTH');
      assert.equal(res401.json<{ success?: boolean }>().success, undefined);
    });
  });

  it('returns REMOTE_LINK_DOWN as 503 while the link is down', async () => {
    await withHarness({ hostKind: 'sdlc', online: false }, async (h) => {
      const res = await send(h.port, { path: `/r/${h.peerId}/api/health`, headers: { ...h.auth(), origin: 'null' } });
      assert.equal(res.status, 503);
      assert.equal(res.json<{ error: { code: string } }>().error.code, 'REMOTE_LINK_DOWN');
    });
  });

  it('leaves a RemoteCLI Host as it was: no CORS, AUTH_TOKEN_* codes, route table, auth status shape', async () => {
    await withHarness({}, async (h) => {
      const bad = await send(h.port, { path: `/r/${h.peerId}/api/projects` });
      assert.equal(bad.json<{ success: boolean; error: { code: string } }>().error.code, 'AUTH_TOKEN_INVALID');
      assert.equal(bad.headers['access-control-allow-origin'], undefined);
      const status = await send(h.port, { path: `/r/${h.peerId}/api/auth/status`, headers: h.auth() });
      assert.deepEqual(status.json(), { needsSetup: false, isAuthenticated: true });
      const denied = await send(h.port, { path: `/r/${h.peerId}/api/ws/ticket`, headers: h.auth() });
      assert.equal(denied.status, 403, 'the RemoteCLI route table still refuses what it never listed');
    });
  });
});

describe('sdlc Host: WebSocket', () => {
  it('keeps the one-time ticket on /ws and the ticket plus size on /shell, and nothing else', async () => {
    await withGatewayHarness({ hostKind: 'sdlc', shellMinIntervalMs: 0 }, async (h) => {
      const chat = await h.openTab({ query: `?ticket=${TICKET}&token=abc&x=1` });
      const chatStream = await h.nextStream(0);
      assert.deepEqual(chatStream.open.kind === 'ws' ? chatStream.open.meta : null, { path: `/ws?ticket=${TICKET}` });
      assert.ok(!JSON.stringify(chatStream.open).includes(h.tabToken));
      chat.close();

      const shell = await h.openTab({ channel: 'shell', query: `?ticket=${TICKET}&cols=120&rows=30&evil=1` });
      const shellStream = await h.nextStream(1);
      assert.deepEqual(shellStream.open.kind === 'ws' ? shellStream.open.meta : null, { path: `/shell?ticket=${TICKET}&cols=120&rows=30` });
      shell.close();
    });
  });

  it('refuses an upgrade without a valid ticket or with a bad terminal size', async () => {
    await withGatewayHarness({ hostKind: 'sdlc', shellMinIntervalMs: 0 }, async (h) => {
      for (const [channel, query] of [['ws', ''], ['ws', '?ticket=short'], ['shell', `?ticket=${TICKET}&cols=abc`], ['shell', `?ticket=${TICKET}&rows=0`]] as const) {
        await assert.rejects(h.openTab({ channel, query }), /refused:403/, `${channel}${query}`);
      }
      assert.equal(h.link.streams.length, 0);
    });
  });

  it('relays messages untouched (the Host filters its own) and passes the Host close code 4403 back', async () => {
    await withGatewayHarness({ hostKind: 'sdlc' }, async (h) => {
      const socket = await h.openTab({ query: `?ticket=${TICKET}` });
      const stream = await h.nextStream();
      const message = '{"kind":"chat.send","text":"hi"}';
      const received: string[] = [];
      socket.on('message', (data) => received.push(String(data)));
      socket.send(message);
      await waitUntil(() => stream.sent.length === 1, 'the message to reach the stream');
      assert.equal(stream.sent[0].payload.toString(), message);
      stream.message('{"kind":"x"}');
      await waitUntil(() => received.length === 1, 'the Host message to reach the tab');
      stream.end({ cause: 'peer-ws-close', code: 4403, reason: 'terminal-disabled' });
      const close = await closed(socket);
      assert.equal(close.code, 4403);
    });
  });

  it('a RemoteCLI Host still opens /ws without a query and drops one', async () => {
    await withGatewayHarness({}, async (h) => {
      const socket = await h.openTab({ query: `?ticket=${TICKET}` });
      const stream = await h.nextStream();
      assert.deepEqual(stream.open.kind === 'ws' ? stream.open.meta : null, { path: '/ws' });
      socket.close();
    });
  });
});
