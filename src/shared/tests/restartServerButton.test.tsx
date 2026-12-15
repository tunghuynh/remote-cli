import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { RESTART_TIMING } from '@/shared/hooks/useRestartServer';
import { RestartServerButton } from '@/shared/ui/RestartServerButton';

const restart = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', () => ({
  api: { system: { restart } },
  authenticatedFetch: (url: string, init?: RequestInit) => fetch(url, init),
}));

const labels = { label: 'Restart now', busyLabel: 'Restarting', failedLabel: 'Restart failed' };
const reload = vi.fn();

beforeEach(() => {
  Object.assign(RESTART_TIMING, { firstDelayMs: 0, pollMs: 5, giveUpMs: 2_000 });
  reload.mockReset();
  restart.mockReset();
  vi.stubGlobal('location', { ...window.location, reload });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubHealth(startedAtSequence: Array<string | 'down'>) {
  let index = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    const value = startedAtSequence[Math.min(index++, startedAtSequence.length - 1)];
    if (value === 'down') throw new TypeError('connection refused');
    return Response.json({ status: 'ok', startedAt: value });
  }));
}

it('asks the server to restart, waits for the new process and then reloads the page', async () => {
  restart.mockResolvedValue(Response.json({ success: true }, { status: 202 }));
  stubHealth(['A', 'A', 'down', 'B']);

  render(<RestartServerButton {...labels} />);
  fireEvent.click(screen.getByRole('button', { name: 'Restart now' }));

  expect(await screen.findByText('Restarting')).toBeTruthy();
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  expect(restart).toHaveBeenCalledTimes(1);
});

it('shows the server error and does not reload when the restart is refused', async () => {
  restart.mockResolvedValue(Response.json({ success: false, code: 'restart-unsupported', error: 'no supervisor' }, { status: 409 }));
  stubHealth(['A']);

  render(<RestartServerButton {...labels} />);
  fireEvent.click(screen.getByRole('button', { name: 'Restart now' }));

  expect((await screen.findByRole('alert')).textContent).toBe('Restart failed: no supervisor');
  expect(reload).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Restart now' })).toBeTruthy();
});

it('does not reload into a server that never comes back', async () => {
  Object.assign(RESTART_TIMING, { giveUpMs: 60 });
  restart.mockResolvedValue(Response.json({ success: true }, { status: 202 }));
  stubHealth(['A', 'down']);

  render(<RestartServerButton {...labels} />);
  fireEvent.click(screen.getByRole('button', { name: 'Restart now' }));

  expect((await screen.findByRole('alert')).textContent).toContain('did not come back in time');
  expect(reload).not.toHaveBeenCalled();
});
