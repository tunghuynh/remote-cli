import assert from 'node:assert/strict';

import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { ProviderIdentity } from '@/shared/types';

const identity = vi.fn<(provider: string, path: string) => Promise<Response>>();

vi.mock('@/shared/api', () => ({
  api: { providers: { identity: (provider: string, path: string) => identity(provider, path) } },
  readApiJson: (response: Response) => response.json(),
}));

const { default: ProviderIdentityBadge } = await import('@/modules/project-workspace/ProviderIdentityBadge');

const answer = (body: ProviderIdentity) => Promise.resolve({ json: async () => ({ data: body }) } as Response);

let folder = 0;
const nextFolder = () => `/repo-${(folder += 1)}`;

beforeEach(() => {
  identity.mockReset();
});

test('a team login shows the organization with the email and plan as its tooltip', async () => {
  identity.mockReturnValue(answer({ provider: 'claude', kind: 'team', label: 'FHO-FUAV', plan: 'team', detail: 'a@corp.com · team' }));
  render(<ProviderIdentityBadge provider="claude" projectPath={nextFolder()} />);

  const badge = (await screen.findByText('FHO-FUAV')).closest('[data-identity-kind]')!;
  assert.ok(badge.textContent?.includes('Team'));
  assert.equal(badge.getAttribute('data-identity-kind'), 'team');
  assert.equal(badge.getAttribute('title'), 'FHO-FUAV · a@corp.com · team');
});

test('a proxy shows its host', async () => {
  identity.mockReturnValue(answer({ provider: 'claude', kind: 'gateway', label: 'ihca.fpt-iov.com' }));
  render(<ProviderIdentityBadge provider="claude" projectPath={nextFolder()} />);

  assert.equal((await screen.findByText('ihca.fpt-iov.com')).closest('[data-identity-kind]')?.getAttribute('data-identity-kind'), 'gateway');
});

test('nothing is shown for an unknown account or a failed request', async () => {
  identity.mockReturnValueOnce(answer({ provider: 'claude', kind: 'unknown', label: 'Unknown' }));
  const first = render(<ProviderIdentityBadge provider="claude" projectPath={nextFolder()} />);
  await waitFor(() => assert.equal(identity.mock.calls.length, 1));
  assert.equal(first.container.textContent, '');
  first.unmount();

  identity.mockReturnValueOnce(Promise.reject(new Error('offline')));
  const second = render(<ProviderIdentityBadge provider="claude" projectPath={nextFolder()} />);
  await waitFor(() => assert.equal(identity.mock.calls.length, 2));
  assert.equal(second.container.textContent, '');
});

test('a folder already answered is not asked again', async () => {
  identity.mockReturnValue(answer({ provider: 'claude', kind: 'personal', label: 'me@example.com', plan: 'max' }));
  const path = nextFolder();
  const first = render(<ProviderIdentityBadge provider="claude" projectPath={path} />);
  await screen.findByText('me');
  first.unmount();

  render(<ProviderIdentityBadge provider="claude" projectPath={path} />);
  await screen.findByText('me');
  assert.equal(identity.mock.calls.length, 1);
});

test('a personal login shows the plan and only the part of the email before the @', async () => {
  identity.mockReturnValue(answer({ provider: 'claude', kind: 'personal', label: 'me@example.com', plan: 'max' }));
  render(<ProviderIdentityBadge provider="claude" projectPath={nextFolder()} />);

  const badge = (await screen.findByText('me')).closest('[data-identity-kind]')!;
  assert.equal(badge.textContent, 'Max·me');
  assert.ok(badge.getAttribute('title')?.includes('me@example.com'));
});

test('a server without the plan field still gets the plan, read from the detail', async () => {
  identity.mockReturnValue(answer({ provider: 'claude', kind: 'personal', label: 'me@example.com', detail: 'max' }));
  render(<ProviderIdentityBadge provider="claude" projectPath={nextFolder()} />);

  const badge = (await screen.findByText('me')).closest('[data-identity-kind]')!;
  assert.equal(badge.textContent, 'Max·me');
});
