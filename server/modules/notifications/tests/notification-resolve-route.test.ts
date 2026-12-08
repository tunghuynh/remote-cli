import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import {
  closeConnection,
  initializeDatabase,
  sessionsDb,
} from '@/modules/database/index.js';

import notificationRoutes from '../notifications.routes.js';
import {
  deriveSessionKey,
  issueNotificationToken,
} from '../services/notification-token.service.js';

async function withResolveServer(
  userId: number,
  runTest: (get: (token: string) => Promise<{ status: number; body: any }>) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'notification-resolve-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(temporaryDirectory, 'auth.db');
  await initializeDatabase();

  const app = express();
  app.use((req, _res, next) => {
    (req as any).user = { id: userId };
    next();
  });
  app.use('/api/notifications', notificationRoutes);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const get = async (token: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/notifications/resolve/${token}`);
    return { status: response.status, body: await response.json() };
  };

  try {
    await runTest(get);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

test('resolve returns the session, provider and session key for the token owner', async () => {
  await withResolveServer(5, async (get) => {
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    const token = issueNotificationToken({ userId: 5, sessionId: 'app-session-1', provider: 'claude' });

    const result = await get(token);

    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {
      success: true,
      sessionId: 'app-session-1',
      provider: 'claude',
      sessionKey: deriveSessionKey('app-session-1'),
    });
  });
});

test('resolve answers 404 for another user, a missing session, an archived session and junk', async () => {
  await withResolveServer(5, async (get) => {
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-session-2', 'claude', '/workspace/demo');
    sessionsDb.updateSessionIsArchived('app-session-2', true);

    const otherUser = issueNotificationToken({ userId: 6, sessionId: 'app-session-1', provider: 'claude' });
    const missing = issueNotificationToken({ userId: 5, sessionId: 'gone', provider: 'claude' });
    const archived = issueNotificationToken({ userId: 5, sessionId: 'app-session-2', provider: 'claude' });
    const wrongProvider = issueNotificationToken({ userId: 5, sessionId: 'app-session-1', provider: 'codex' });

    for (const token of [otherUser, missing, archived, wrongProvider, 'junk', 'a'.repeat(600)]) {
      const result = await get(token);
      assert.equal(result.status, 404, `expected 404 for ${token.slice(0, 12)}`);
      assert.deepEqual(result.body, { error: 'Notification not found' });
    }
  });
});
