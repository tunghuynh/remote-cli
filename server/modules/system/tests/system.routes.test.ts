import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { createSystemRouter } from '../system.routes.js';

type UpdateResult = Awaited<ReturnType<Parameters<typeof createSystemRouter>[0]['updateSystem']>>;

type RestartResult = ReturnType<Parameters<typeof createSystemRouter>[0]['restartServer']>;

async function withRouter(
  updateResult: UpdateResult,
  run: (baseUrl: string) => Promise<void>,
  restartResult: RestartResult = { success: true, message: 'ok' },
) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/system',
    createSystemRouter({
      updateSystem: async () => updateResult,
      restartServer: () => restartResult,
      checkSystemVersion: async () => ({ currentVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true }),
    } as Parameters<typeof createSystemRouter>[0]),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('POST /update answers 403 with the code when the host operator owns updates', async () => {
  await withRouter(
    { success: false, code: 'self-update-disabled', error: 'Updates are managed by the host operator for this installation.' } as UpdateResult,
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/system/update`, { method: 'POST' });
      assert.equal(response.status, 403);
      assert.equal(((await response.json()) as { code: string }).code, 'self-update-disabled');
    },
  );
});

test('POST /update keeps 200 for success and 500 for any other failure', async () => {
  await withRouter({ success: true, output: 'ok', message: 'done' } as UpdateResult, async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/api/system/update`, { method: 'POST' })).status, 200);
  });
  await withRouter({ success: false, error: 'boom' } as UpdateResult, async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/api/system/update`, { method: 'POST' })).status, 500);
  });
});

test('POST /restart answers 202 when a restart was scheduled', async () => {
  await withRouter({ success: true, output: '', message: '' } as UpdateResult, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/system/restart`, { method: 'POST' });
    assert.equal(response.status, 202);
    assert.equal(((await response.json()) as { success: boolean }).success, true);
  }, { success: true, message: 'Restarting.' });
});

test('POST /restart answers 409 with the code when no supervisor would start the server again', async () => {
  await withRouter({ success: true, output: '', message: '' } as UpdateResult, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/system/restart`, { method: 'POST' });
    assert.equal(response.status, 409);
    assert.equal(((await response.json()) as { code: string }).code, 'restart-unsupported');
  }, { success: false, code: 'restart-unsupported', error: 'no supervisor' });
});
