import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import { VersionUpgradeModal } from '@/modules/version-upgrade';

const update = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', () => ({ api: { system: { update, restart: vi.fn() } } }));

const baseProps = {
  isOpen: true,
  onClose: () => undefined,
  releaseInfo: null,
  currentVersion: '1.3.5',
  latestVersion: '1.3.6',
  installMode: 'npm' as const,
};

beforeEach(() => {
  update.mockReset();
  update.mockResolvedValue(new Response(JSON.stringify({ success: true, output: 'added 1 package' }), { status: 200 }));
});

afterEach(cleanup);

it('offers Restart now after a finished update when a supervisor restarts the server', async () => {
  render(<VersionUpgradeModal {...baseProps} restartSupported />);

  expect(screen.queryByTestId('restart-server')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));

  expect(await screen.findByRole('button', { name: 'Restart now' })).toBeTruthy();
  expect(screen.queryByText(/Please restart the server to apply changes/)).toBeNull();
});

it('keeps the manual instruction and no restart button when nothing would restart the server', async () => {
  render(<VersionUpgradeModal {...baseProps} />);

  fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));

  expect(await screen.findByText(/Please restart the server to apply changes/)).toBeTruthy();
  expect(screen.queryByTestId('restart-server')).toBeNull();
});

it('shows no restart button when the update failed', async () => {
  update.mockResolvedValue(new Response(JSON.stringify({ success: false, error: 'EACCES' }), { status: 500 }));
  render(<VersionUpgradeModal {...baseProps} restartSupported />);

  fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));

  expect((await screen.findAllByText(/EACCES/)).length).toBeGreaterThan(0);
  expect(screen.queryByTestId('restart-server')).toBeNull();
});
