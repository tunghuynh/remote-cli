import assert from 'node:assert/strict';

import { test } from 'vitest';

import { buildUsageRows, formatResetsIn } from '@/modules/chat/modals/statusUsageRows';

const NOW = 1_000_000_000_000;

test('the reset time is shown as the time left, and nothing once it has passed', () => {
  assert.equal(formatResetsIn(NOW / 1000 + 35 * 60, NOW), '35m');
  assert.equal(formatResetsIn(NOW / 1000 + 130 * 60, NOW), '2h 10m');
  assert.equal(formatResetsIn(NOW / 1000 + (3 * 24 + 4) * 3600, NOW), '3d 4h');
  assert.equal(formatResetsIn(NOW / 1000 - 60, NOW), null);
});

test('a window shows its percentage and reset, warnings and a reached limit change the tone', () => {
  const rows = buildUsageRows({
    observedAt: NOW - 5 * 60_000,
    windows: [
      { type: 'five_hour', utilization: 0.04, resetsAt: NOW / 1000 + 3600, status: 'allowed' },
      { type: 'seven_day', utilization: 0.82, status: 'allowed_warning' },
      { type: 'seven_day_opus', utilization: 1, status: 'rejected' },
    ],
  }, NOW);

  assert.deepEqual(rows[0], { label: '5-hour limit', value: '4% used · resets in 1h 0m', tone: 'neutral' });
  assert.deepEqual(rows[1], { label: 'Weekly limit', value: '82% used', tone: 'warning' });
  assert.deepEqual(rows[2], { label: 'Weekly (Opus)', value: '100% used · limit reached', tone: 'danger' });
  assert.deepEqual(rows[3], { label: 'Usage as of', value: '5m ago', tone: 'neutral' });
});

test('no report yet means no usage rows', () => {
  assert.deepEqual(buildUsageRows(undefined, NOW), []);
  assert.deepEqual(buildUsageRows({ observedAt: NOW, windows: [] }, NOW), []);
});
