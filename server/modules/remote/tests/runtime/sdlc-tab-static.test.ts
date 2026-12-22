/**
 * `/sdlc-tab/`: the sdlc bundle served as static files for the sandboxed tab frame (document policy, CORS for the
 * origin `null`, 404 for everything that is not a file or not a frame load, off without a bundle).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import express from 'express';

import { buildSdlcTabCsp, createSdlcTabHandler, SDLC_TAB_SANDBOX } from '../../runtime/sdlc-tab-static.js';
import { send, serve } from '../support/http-test-client.js';

const withBundle = async (run: (port: number, dir: string) => Promise<void>, options: { bundle?: boolean } = {}): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-tab-'));
  if (options.bundle !== false) {
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><script type="module" crossorigin src="/sdlc-tab/assets/app.js"></script>');
    fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log(1)');
    fs.writeFileSync(path.join(dir, 'sw.js'), '// sw');
    fs.writeFileSync(path.join(dir, '.secret'), 'x');
  }
  const app = express();
  app.use('/sdlc-tab', createSdlcTabHandler(() => (options.bundle === false ? undefined : dir)));
  app.use((_req, res) => res.status(404).type('text/html').send('spa'));
  const server = await serve(app);
  try {
    await run(server.port, dir);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const frame = { 'sec-fetch-dest': 'iframe' };
const PEER = 'b7a4a4a2-1111-4222-8333-444455556666';

describe('/sdlc-tab/ document', () => {
  it('serves index.html to a frame with the document policy, never framable by another site, never with allow-same-origin', async () => {
    await withBundle(async (port) => {
      for (const route of ['/sdlc-tab/', '/sdlc-tab/index.html']) {
        const res = await send(port, { path: `${route}?target=${PEER}`, headers: { ...frame, host: 'ctl.example.com' } });
        assert.equal(res.status, 200, route);
        assert.match(String(res.headers['content-type']), /text\/html/);
        const csp = String(res.headers['content-security-policy']);
        assert.equal(csp, buildSdlcTabCsp(['ws://ctl.example.com', 'wss://ctl.example.com']));
        assert.match(csp, /default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'/);
        assert.match(csp, /connect-src 'self' ws:\/\/ctl\.example\.com wss:\/\/ctl\.example\.com;/);
        assert.match(csp, /frame-ancestors 'self'/);
        assert.match(csp, /base-uri 'none'; form-action 'none'/);
        assert.ok(csp.endsWith(`sandbox ${SDLC_TAB_SANDBOX}`));
        assert.ok(!csp.includes('allow-same-origin'));
        assert.ok(!/connect-src[^;]*\*/.test(csp), 'connect-src never uses a wildcard');
        assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN');
        assert.equal(res.headers['referrer-policy'], 'no-referrer');
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.match(String(res.headers.vary), /Sec-Fetch-Dest/);
      }
    });
  });

  it('is 404 outside a frame load, or without a well-formed target (the page is only a tab)', async () => {
    await withBundle(async (port) => {
      assert.equal((await send(port, { path: `/sdlc-tab/?target=${PEER}` })).status, 404);
      assert.equal((await send(port, { path: `/sdlc-tab/?target=${PEER}`, headers: { 'sec-fetch-dest': 'document' } })).status, 404);
      assert.equal((await send(port, { path: '/sdlc-tab/', headers: frame })).status, 404);
      assert.equal((await send(port, { path: '/sdlc-tab/?target=../x', headers: frame })).status, 404);
      assert.equal((await send(port, { path: `/sdlc-tab/?target=${'a'.repeat(65)}`, headers: frame })).status, 404);
    });
  });
});

describe('/sdlc-tab/ static files', () => {
  it('answers a module script read from the opaque origin with Allow-Origin null, no credentials, and varies on Origin and Sec-Fetch-Dest', async () => {
    await withBundle(async (port) => {
      const res = await send(port, { path: '/sdlc-tab/assets/app.js', headers: { origin: 'null', 'sec-fetch-dest': 'script' } });
      assert.equal(res.status, 200);
      assert.equal(res.body.toString(), 'console.log(1)');
      assert.equal(res.headers['access-control-allow-origin'], 'null');
      assert.equal(res.headers['access-control-allow-credentials'], undefined);
      assert.match(String(res.headers.vary), /Origin/);
      assert.match(String(res.headers.vary), /Sec-Fetch-Dest/);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');

      const same = await send(port, { path: '/sdlc-tab/assets/app.js' });
      assert.equal(same.status, 200);
      assert.equal(same.headers['access-control-allow-origin'], undefined, 'no CORS answer for a load that sent no Origin');
      assert.match(String(same.headers.vary), /Origin/, 'a cached same-origin copy is not reused for the opaque one');
    });
  });

  it('serves HEAD, refuses other methods with 405, and never serves a dotfile, a missing path or a traversal', async () => {
    await withBundle(async (port) => {
      assert.equal((await send(port, { method: 'HEAD', path: '/sdlc-tab/assets/app.js' })).status, 200);
      const post = await send(port, { method: 'POST', path: '/sdlc-tab/assets/app.js', body: 'x' });
      assert.equal(post.status, 405);
      for (const route of ['/sdlc-tab/.secret', '/sdlc-tab/nope', '/sdlc-tab/assets/', '/sdlc-tab/deep/route', '/sdlc-tab/%2e%2e/%2e%2e/etc/passwd', '/sdlc-tab/..%2fx']) {
        const res = await send(port, { path: route });
        assert.equal(res.status, 404, route);
        assert.ok(!/spa/.test(res.body.toString()), `${route}: no single-page-app fallback`);
      }
    });
  });

  it('is off without a bundle (404 everywhere, status says unavailable)', async () => {
    await withBundle(async (port) => {
      assert.equal((await send(port, { path: `/sdlc-tab/?target=${PEER}`, headers: frame })).status, 404);
      assert.equal((await send(port, { path: '/sdlc-tab/assets/app.js' })).status, 404);
      assert.deepEqual((await send(port, { path: '/sdlc-tab/__status' })).json(), { available: false });
    }, { bundle: false });
  });

  it('reports itself available with a bundle', async () => {
    await withBundle(async (port) => {
      assert.deepEqual((await send(port, { path: '/sdlc-tab/__status' })).json(), { available: true });
    });
  });
});
