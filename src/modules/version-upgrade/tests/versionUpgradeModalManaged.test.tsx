import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import '@/modules/i18n';
import { VersionUpgradeModal } from '@/modules/version-upgrade';

afterEach(cleanup);

const baseProps = {
  isOpen: true,
  onClose: () => undefined,
  releaseInfo: null,
  currentVersion: '1.3.2',
  latestVersion: '1.3.3',
  installMode: 'npm' as const,
};

it('shows Update Now and the manual command when the app updates itself', () => {
  render(<VersionUpgradeModal {...baseProps} />);

  expect(screen.getByRole('button', { name: 'Update Now' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Copy Command' })).toBeTruthy();
  expect(screen.queryByTestId('version-managed-note')).toBeNull();
});

it('hides every update action and says the host operator owns updates when it is managed', () => {
  render(<VersionUpgradeModal {...baseProps} selfUpdateDisabled />);

  expect(screen.queryByRole('button', { name: 'Update Now' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Copy Command' })).toBeNull();
  expect(screen.queryByText('Manual upgrade:')).toBeNull();
  expect(screen.getByTestId('version-managed-note').textContent)
    .toBe('This server is updated by its host operator; the in-app update is turned off.');
  expect(screen.getByRole('button', { name: 'Later' })).toBeTruthy();
});
