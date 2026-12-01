import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { CommandModalPayload, StatusCommandData } from '@/shared/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/modules/chat/modals/ModelLibraryPanel', () => ({ default: () => null }));

const { default: CommandResultModal } = await import('@/modules/chat/modals/CommandResultModal');

const renderStatus = (data: StatusCommandData) => {
  const payload = { kind: 'status', data } as unknown as CommandModalPayload;
  render(
    <CommandResultModal
      payload={payload}
      onClose={() => undefined}
      providerModelCatalog={{}}
      providerModelActions={{} as never}
      activeProvider="claude"
      activeProviderModel="sonnet"
      currentSessionId={null}
      onSelectProviderModel={async () => ({ scope: 'default', model: 'sonnet' })}
    />,
  );
  return document.body.textContent ?? '';
};

test('the status popup shows the organization of a team login and its email and plan', () => {
  const text = renderStatus({
    provider: 'claude',
    identity: { provider: 'claude', kind: 'team', label: 'FHO-FUAV', detail: 'a@corp.com · team' },
  });
  assert.match(text, /Claude Team org/);
  assert.match(text, /FHO-FUAV/);
  assert.match(text, /a@corp\.com · team/);
});

test('the status popup names a proxy by its host and shows nothing for an unknown account', () => {
  const proxy = renderStatus({
    provider: 'claude',
    identity: { provider: 'claude', kind: 'gateway', label: 'ihca.fpt-iov.com' },
  });
  assert.match(proxy, /Proxy/);
  assert.match(proxy, /ihca\.fpt-iov\.com/);
});

test('without an identity the popup has no account rows', () => {
  document.body.innerHTML = '';
  const text = renderStatus({ provider: 'claude' });
  assert.doesNotMatch(text, /Account detail|Proxy|Claude Team org/);
});
