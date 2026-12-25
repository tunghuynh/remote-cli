import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * `chat.inject` hands a message to the turn that is running. It answers only
 * when it cannot: INJECT_REFUSED carries the client's `clientMessageId` so the
 * composer queues that message for the next turn instead.
 */

const SESSION_ID = 'inject-session';

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Array<Record<string, unknown>>;
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  return socket;
}

type InjectCall = { provider: string; sessionId: string; content: string; cwd?: string };

async function withGateway(
  options: { delivers: boolean; withRuntime?: boolean; running: boolean },
  runTest: (context: { socket: ReturnType<typeof createFakeSocket>; injected: InjectCall[] }) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-inject-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const injected: InjectCall[] = [];
  const socket = createFakeSocket();

  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    if (options.running) {
      chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'claude', providerSessionId: null, connection: socket as never, userId: 1 });
    }

    handleChatConnection(
      socket as never,
      { user: { id: 1 } } as never,
      {
        runtime: {
          hasRuntime: () => true,
          ...(options.withRuntime === false ? {} : {
            injectMessage: async (provider: string, sessionId: string, input: { content: string; cwd?: string }) => {
              injected.push({ provider, sessionId, content: input.content, cwd: input.cwd });
              return options.delivers;
            },
          }),
        } as never,
      },
    );

    await runTest({ socket, injected });
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });
const inject = (socket: ReturnType<typeof createFakeSocket>, extra: Record<string, unknown> = {}) => {
  socket.emit('message', JSON.stringify({ type: 'chat.inject', sessionId: SESSION_ID, content: 'and also this', clientMessageId: 'c1', ...extra }));
};

test('a delivered message is acknowledged and reaches the runtime of the session\'s provider', async () => {
  await withGateway({ delivers: true, running: true }, async ({ socket, injected }) => {
    inject(socket);
    await settle();

    assert.equal(injected.length, 1);
    assert.equal(injected[0].provider, 'claude');
    assert.equal(injected[0].sessionId, SESSION_ID);
    assert.equal(injected[0].content, 'and also this');
    assert.deepEqual(socket.frames.filter((frame) => frame.kind === 'protocol_error'), []);
    const ack = socket.frames.find((frame) => frame.kind === 'inject_accepted');
    assert.equal(ack?.clientMessageId, 'c1');
    assert.equal(ack?.sessionId, SESSION_ID);
  });
});

test('a turn that cannot take the message is refused with the client message id', async () => {
  await withGateway({ delivers: false, running: true }, async ({ socket }) => {
    inject(socket);
    await settle();

    const refusal = socket.frames.find((frame) => frame.kind === 'protocol_error');
    assert.equal(refusal?.code, 'INJECT_REFUSED');
    assert.equal(refusal?.clientMessageId, 'c1');
    assert.equal(refusal?.reason, 'turn-not-accepting');
  });
});

test('nothing running means the runtime is never asked', async () => {
  await withGateway({ delivers: true, running: false }, async ({ socket, injected }) => {
    inject(socket);
    await settle();

    assert.equal(injected.length, 0);
    const refusal = socket.frames.find((frame) => frame.kind === 'protocol_error');
    assert.equal(refusal?.code, 'INJECT_REFUSED');
    assert.equal(refusal?.reason, 'no-active-run');
  });
});

test('a runtime that cannot inject refuses as unsupported', async () => {
  await withGateway({ delivers: true, running: true, withRuntime: false }, async ({ socket }) => {
    inject(socket);
    await settle();

    const refusal = socket.frames.find((frame) => frame.kind === 'protocol_error');
    assert.equal(refusal?.code, 'INJECT_REFUSED');
    assert.equal(refusal?.reason, 'unsupported');
  });
});

test('an empty message is a protocol error, not a refusal to queue', async () => {
  await withGateway({ delivers: true, running: true }, async ({ socket, injected }) => {
    inject(socket, { content: '   ' });
    await settle();

    assert.equal(injected.length, 0);
    assert.equal(socket.frames.find((frame) => frame.kind === 'protocol_error')?.code, 'CONTENT_REQUIRED');
  });
});
