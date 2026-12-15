import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import ComposerLimitBar from '@/modules/chat/composer/ComposerLimitBar';
import UsageLimitBars from '@/modules/chat/modals/UsageLimitBars';
import type { ProviderUsageSnapshot } from '@/shared/types';

const NOW = Date.now();

const usage = (windows: ProviderUsageSnapshot['windows']): ProviderUsageSnapshot => ({ observedAt: NOW, windows });

test('the dialog shows one progress bar per window with its percentage and reset', () => {
  render(
    <UsageLimitBars
      nowMs={NOW}
      usage={usage([
        { type: 'five_hour', utilization: 0.04, resetsAt: NOW / 1000 + 3600, status: 'allowed' },
        { type: 'seven_day', utilization: 0.82, status: 'allowed_warning' },
      ])}
    />,
  );

  const bars = screen.getAllByRole('progressbar');
  assert.equal(bars.length, 2);
  assert.equal(bars[0].getAttribute('aria-valuenow'), '4');
  assert.equal(bars[1].getAttribute('aria-valuenow'), '82');
  assert.match(document.body.textContent ?? '', /resets in 1h/);
  assert.ok(bars[1].firstElementChild?.className.includes('bg-amber-500'));
});

test('the input bar shows the five-hour window, turns red near the limit and opens the dialog', () => {
  const onOpen = vi.fn();
  render(
    <ComposerLimitBar
      onOpen={onOpen}
      usage={usage([
        { type: 'five_hour', utilization: 0.93, status: 'allowed' },
        { type: 'seven_day', utilization: 0.3, status: 'allowed' },
      ])}
    />,
  );

  const button = screen.getByRole('button');
  assert.match(button.getAttribute('title') ?? '', /5-hour limit · 93% used/);
  const fill = button.querySelector('span > span') as HTMLElement;
  assert.equal(fill.style.width, '93%');
  assert.ok(fill.className.includes('bg-red-500'));

  fireEvent.click(button);
  assert.equal(onOpen.mock.calls.length, 1);
});

test('without a report the input bar renders nothing', () => {
  const { container } = render(<ComposerLimitBar usage={null} onOpen={() => undefined} />);
  assert.equal(container.innerHTML, '');
});
