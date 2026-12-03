import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import webPush from 'web-push';

import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  userDb,
  pushSubscriptionsDb,
  notificationPreferencesDb,
} from '@/modules/database/index.js';

import {
  buildNotificationPayload,
  createNotificationEvent,
  notifyRunFailed,
  notifyUserIfEnabled,
} from '../services/notification-orchestrator.service.js';
import {
  deriveSessionKey,
  openNotificationToken,
} from '../services/notification-token.service.js';

const flushPushes = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

type SentPush = { payload: string; options: Record<string, unknown> };

function createPushUser(name: string) {
  const user = userDb.createUser(name, 'synthetic-hash');
  pushSubscriptionsDb.saveSubscription(user.id, `https://push.example/${name}`, 'synthetic-key', 'synthetic-auth');
  notificationPreferencesDb.updatePreferences(user.id, {
    channels: { webPush: true, desktop: false },
    events: { actionRequired: true, stop: true, error: true },
  });
  return user;
}

function captureSentPushes(t: { mock: { method: (...args: any[]) => unknown } }): SentPush[] {
  const sent: SentPush[] = [];
  t.mock.method(webPush, 'sendNotification', async (_subscription: unknown, payload: string, options: Record<string, unknown>) => {
    sent.push({ payload, options });
    return { statusCode: 201 };
  });
  return sent;
}

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'notification-orchestrator-'));
  const databasePath = path.join(temporaryDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

test('notification payload uses the app session id for a provider session id', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-session-1', 'claude-native-1');

    const payload = buildNotificationPayload({
      provider: 'claude',
      sessionId: 'claude-native-1',
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason: 'completed' },
    });

    assert.equal(payload.data.sessionId, 'app-session-1');
    assert.match(payload.data.tag, /app-session-1/);
  });
});

test('web push carries a sealed token and the project name, never the session id or event details', async (t) => {
  await withIsolatedDatabase(async () => {
    const user = createPushUser('push-detail');
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    const sent = captureSentPushes(t);

    notifyUserIfEnabled({
      userId: user.id,
      event: createNotificationEvent({
        provider: 'claude',
        sessionId: 'app-session-1',
        kind: 'action_required',
        code: 'permission.required',
        meta: { toolName: 'rm -rf secret-dir', sessionName: 'private-file.txt' },
        dedupeKey: 'detail-1',
      }),
    });
    await flushPushes();

    assert.equal(sent.length, 1);
    const serialized = sent[0].payload;
    for (const secret of ['app-session-1', 'rm -rf', 'secret-dir', 'private-file']) {
      assert.ok(!serialized.includes(secret), `payload leaked ${secret}`);
    }

    const payload = JSON.parse(serialized);
    assert.equal(payload.title, 'demo');
    assert.equal(payload.body, 'Cần bạn duyệt');
    assert.equal(payload.data.code, 'permission.required');
    assert.ok(payload.data.tag.startsWith(`${deriveSessionKey('app-session-1')}:permission.required:`));
    assert.deepEqual(openNotificationToken(payload.data.token), {
      userId: user.id,
      sessionId: 'app-session-1',
      provider: 'claude',
    });
    assert.deepEqual(sent[0].options, { TTL: 86400, urgency: 'high' });
  });
});

test('web push never puts error text into the body', async (t) => {
  await withIsolatedDatabase(async () => {
    const user = createPushUser('push-error');
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    const sent = captureSentPushes(t);

    notifyRunFailed({
      userId: user.id,
      provider: 'claude',
      sessionId: 'app-session-1',
      sessionName: 'private-file.txt',
      error: 'private prompt and answer',
    });
    await flushPushes();

    const payload = JSON.parse(sent[0].payload);
    assert.equal(payload.body, 'Lỗi');
    assert.ok(!sent[0].payload.includes('private'));
    assert.equal(sent[0].options.urgency, 'normal');
  });
});

test('pushes of one kind for one session share a tag, but each approval gets its own', async (t) => {
  await withIsolatedDatabase(async () => {
    const user = createPushUser('push-tags');
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    const sent = captureSentPushes(t);
    const notify = (code: string, kind: string, dedupeKey: string) => notifyUserIfEnabled({
      userId: user.id,
      event: createNotificationEvent({ provider: 'claude', sessionId: 'app-session-1', kind, code, dedupeKey }),
    });

    notify('run.stopped', 'stop', 'tag-stop-1');
    notify('run.stopped', 'stop', 'tag-stop-2');
    notify('permission.required', 'action_required', 'tag-approve-1');
    notify('permission.required', 'action_required', 'tag-approve-2');
    await flushPushes();

    const tags = sent.map((push) => JSON.parse(push.payload).data.tag);
    assert.equal(tags[0], tags[1]);
    assert.notEqual(tags[2], tags[3]);
    assert.notEqual(tags[0], tags[2]);
  });
});

test('web push for an event without a session carries no token', async (t) => {
  await withIsolatedDatabase(async () => {
    const user = createPushUser('push-system');
    const sent = captureSentPushes(t);

    notifyUserIfEnabled({
      userId: user.id,
      event: createNotificationEvent({ provider: 'system', code: 'push.enabled', dedupeKey: 'system-1' }),
    });
    await flushPushes();

    const payload = JSON.parse(sent[0].payload);
    assert.equal(payload.title, 'RemoteCLI');
    assert.equal(payload.body, 'Đã bật thông báo');
    assert.equal(payload.data.token, undefined);
    assert.equal(payload.data.tag, 'global:push.enabled');
  });
});

test('web push for an archived session carries no token', async (t) => {
  await withIsolatedDatabase(async () => {
    const user = createPushUser('push-archived');
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    sessionsDb.updateSessionIsArchived('app-session-1', true);
    const sent = captureSentPushes(t);

    notifyRunFailed({ userId: user.id, provider: 'claude', sessionId: 'app-session-1', error: 'x' });
    await flushPushes();

    assert.equal(JSON.parse(sent[0].payload).data.token, undefined);
  });
});

test('an expired subscription is removed but other push failures keep it', async (t) => {
  await withIsolatedDatabase(async () => {
    const user = createPushUser('push-failures');
    t.mock.method(console, 'warn', () => {});
    let statusCode = 403;
    t.mock.method(webPush, 'sendNotification', async () => {
      throw Object.assign(new Error('rejected'), { statusCode });
    });

    notifyRunFailed({ userId: user.id, provider: 'claude', error: 'first' });
    await flushPushes();
    assert.equal(pushSubscriptionsDb.getSubscriptions(user.id).length, 1);

    statusCode = 410;
    notifyRunFailed({ userId: user.id, provider: 'claude', error: 'second' });
    await flushPushes();
    assert.equal(pushSubscriptionsDb.getSubscriptions(user.id).length, 0);
  });
});

test('a failure while building the web push payload does not escape the notifier', async (t) => {
  await withIsolatedDatabase(async () => {
    const user = createPushUser('push-build-failure');
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    const sent = captureSentPushes(t);
    const logged: unknown[][] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args); });
    t.mock.method(projectsDb, 'getCustomProjectName', () => {
      throw new Error('database is locked');
    });

    assert.doesNotThrow(() => notifyRunFailed({
      userId: user.id,
      provider: 'claude',
      sessionId: 'app-session-1',
      error: 'payload build failure',
    }));
    await flushPushes();

    assert.equal(sent.length, 0);
    assert.equal(logged.length, 1);
    assert.match(String(logged[0][0]), /webPush/);
  });
});
