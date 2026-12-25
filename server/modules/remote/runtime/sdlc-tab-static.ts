/**
 * The sdlc tab bundle (`/sdlc-tab/`): the built sdlc web app, served by this Controller as static files and shown only
 * inside the sandboxed iframe of a paired sdlc Host. The bundle comes from the sdlc repository (`npm run build:tab-bundle`,
 * built with base `/sdlc-tab/`) and its directory is set with `REMOTECLI_SDLC_TAB_DIR`; without it the feature is off.
 *
 * - GET/HEAD only; a path with no file is 404 (no single-page-app fallback);
 * - the document (`/sdlc-tab/` and `/sdlc-tab/index.html`) is served only to a frame (`Sec-Fetch-Dest: iframe`) for a
 *   well-formed `?target=<peerId>`, with a CSP that keeps the document opaque (`sandbox` without `allow-same-origin`),
 *   lets it connect to this origin only and forbids framing by another site; anywhere else it is 404;
 * - the frame has an opaque origin, so its module scripts and styles are CORS requests with `Origin: null`: a static read
 *   with that origin is answered `Access-Control-Allow-Origin: null`, never with credentials, and every static answer
 *   varies on `Origin, Sec-Fetch-Dest` so a cached copy made for one kind of load is not reused for the other.
 */

import fs from 'node:fs';
import path from 'node:path';

import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';

import { sameHostSocketSources } from './target-page-csp.js';

export const SDLC_TAB_PREFIX = '/sdlc-tab';

/** The iframe sandbox of an sdlc tab: no `allow-same-origin`, so the tab never shares this page's origin (storage, cookies, tokens). */
export const SDLC_TAB_SANDBOX = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals';

const PEER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DOCUMENT_PATHS = new Set(['/', '/index.html']);

/** The policy of the sdlc tab document; `socketSources` is the page's own WebSocket form (`ws://host wss://host`). */
export const buildSdlcTabCsp = (socketSources: readonly string[]): string =>
  [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "worker-src 'self'",
    "font-src 'self'",
    ['connect-src', "'self'", ...socketSources].join(' '),
    "frame-src 'self' blob: data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    `sandbox ${SDLC_TAB_SANDBOX}`,
  ].join('; ');

/** True when `dir` is a directory with an `index.html`: the minimum of a usable bundle. */
export const isUsableBundle = (dir: string | undefined): dir is string => {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory() && fs.statSync(path.join(dir, 'index.html')).isFile();
  } catch {
    return false;
  }
};

const notFound = (res: Response): void => {
  res.status(404).type('text/plain').send('Not found');
};

/**
 * Creates the `/sdlc-tab` handler for the bundle in `getDir()` (read again at each request, so a bundle replaced on disk is
 * served without a restart). `/sdlc-tab/__status` answers `{available}` so the UI can say when the bundle is not installed.
 * A plain handler, not a router: it serves files, it registers no routes. Consumed by: the Remote module's `mount`.
 */
export const createSdlcTabHandler = (getDir: () => string | undefined): RequestHandler => {
  let staticDir: string | undefined;
  let serveFiles: RequestHandler | undefined;

  const files = (dir: string): RequestHandler => {
    if (staticDir !== dir || !serveFiles) {
      staticDir = dir;
      serveFiles = express.static(dir, { index: false, dotfiles: 'ignore', redirect: false, fallthrough: true, etag: true, maxAge: 0 });
    }
    return serveFiles;
  };

  return (req: Request, res: Response, _next: NextFunction): void => {
    res.setHeader('Vary', 'Origin, Sec-Fetch-Dest');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      res.status(405).type('text/plain').send('Method not allowed');
      return;
    }
    const dir = getDir();
    if (req.path === '/__status') {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ available: isUsableBundle(dir) });
      return;
    }
    if (!isUsableBundle(dir)) return notFound(res);
    // A static read from a sandboxed frame: `Origin: null`, no credentials.
    if (req.headers.origin === 'null') res.setHeader('Access-Control-Allow-Origin', 'null');

    if (DOCUMENT_PATHS.has(req.path)) {
      const target = typeof req.query.target === 'string' ? req.query.target : null;
      if (req.headers['sec-fetch-dest'] !== 'iframe' || target === null || !PEER_ID.test(target)) return notFound(res);
      res.setHeader('Content-Security-Policy', buildSdlcTabCsp(sameHostSocketSources(req.headers.host)));
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'no-store');
      res.type('html');
      const index = path.join(dir, 'index.html');
      if (req.method === 'HEAD') {
        res.status(200).end();
        return;
      }
      res.sendFile(index, { dotfiles: 'allow' }, (error) => {
        if (error && !res.headersSent) notFound(res);
      });
      return;
    }
    files(dir)(req, res, () => notFound(res));
  };
};
