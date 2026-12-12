import { describe, expect, it } from 'vitest';

import { waitForRestart } from '@/shared/hooks/useRestartServer';

type Reading = { up: boolean; startedAt: string | null };

function deps(readings: Reading[], giveUpMs = 10_000) {
  let clock = 0;
  let index = 0;
  return {
    fetchHealth: async () => readings[Math.min(index++, readings.length - 1)],
    sleep: async (ms: number) => { clock += ms; },
    now: () => clock,
    pollMs: 1_000,
    giveUpMs,
  };
}

describe('waitForRestart', () => {
  it('resolves when another process answers, even if the old one was never seen down', async () => {
    await expect(waitForRestart('A', deps([
      { up: true, startedAt: 'A' },
      { up: true, startedAt: 'A' },
      { up: true, startedAt: 'B' },
    ]))).resolves.toBeUndefined();
  });

  it('resolves when the server was seen down and is up again', async () => {
    await expect(waitForRestart('A', deps([
      { up: true, startedAt: 'A' },
      { up: false, startedAt: null },
      { up: true, startedAt: 'A' },
    ]))).resolves.toBeUndefined();
  });

  it('without a start marker on the old process it still needs to see the server go down and come back', async () => {
    await expect(waitForRestart(null, deps([
      { up: true, startedAt: null },
      { up: true, startedAt: 'B' },
    ], 3_000))).rejects.toThrow(/did not come back/);
    await expect(waitForRestart(null, deps([
      { up: true, startedAt: null },
      { up: false, startedAt: null },
      { up: true, startedAt: 'B' },
    ]))).resolves.toBeUndefined();
  });

  it('never reloads into the old process: it rejects when the same process keeps answering', async () => {
    await expect(waitForRestart('A', deps([{ up: true, startedAt: 'A' }], 5_000))).rejects.toThrow(/did not come back/);
  });

  it('rejects when nothing answers in time', async () => {
    await expect(waitForRestart('A', deps([{ up: false, startedAt: null }], 5_000))).rejects.toThrow(/did not come back/);
  });
});

describe('readServerProcess', () => {
  it('reads which process answers from the logged-in version endpoint, not the public health check', async () => {
    const { vi } = await import('vitest');
    const calls: string[] = [];
    vi.resetModules();
    vi.doMock('@/shared/api', () => ({
      api: { system: { restart: vi.fn() } },
      authenticatedFetch: async (url: string) => {
        calls.push(url);
        return Response.json({ status: 'ok', startedAt: 'B' });
      },
    }));
    const { readServerProcess } = await import('@/shared/hooks/useRestartServer');
    expect(await readServerProcess()).toEqual({ up: true, startedAt: 'B' });
    expect(calls).toEqual(['/api/auth/version']);
    vi.doUnmock('@/shared/api');
  });

  it('counts a refused session as a server that answers, and a gateway error as one that is down', async () => {
    const { vi } = await import('vitest');
    let status = 401;
    vi.resetModules();
    vi.doMock('@/shared/api', () => ({
      api: { system: { restart: vi.fn() } },
      authenticatedFetch: async () => new Response('{}', { status }),
    }));
    const { readServerProcess } = await import('@/shared/hooks/useRestartServer');
    expect(await readServerProcess()).toEqual({ up: true, startedAt: null });
    status = 502;
    expect(await readServerProcess()).toEqual({ up: false, startedAt: null });
    vi.doUnmock('@/shared/api');
  });
});
