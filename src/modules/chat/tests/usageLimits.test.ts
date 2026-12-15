import assert from 'node:assert/strict';

import { test } from 'vitest';

import { buildUsageLimits, composerLimit, describeUsageAge, formatResetsIn, mostConstrainedLimit, toneOf } from '@/modules/chat/modals/usageLimits';

const NOW = 1_000_000_000_000;

test('the reset time is shown as the time left, and nothing once it has passed', () => {
  assert.equal(formatResetsIn(NOW / 1000 + 35 * 60, NOW), '35m');
  assert.equal(formatResetsIn(NOW / 1000 + 130 * 60, NOW), '2h 10m');
  assert.equal(formatResetsIn(NOW / 1000 + (3 * 24 + 4) * 3600, NOW), '3d 4h');
  assert.equal(formatResetsIn(NOW / 1000 - 60, NOW), null);
});

test('the tone follows the provider verdict first, then how full the window is', () => {
  assert.equal(toneOf({ status: 'allowed', utilization: 0.5 }), 'normal');
  assert.equal(toneOf({ status: 'allowed', utilization: 0.7 }), 'warning');
  assert.equal(toneOf({ status: 'allowed_warning', utilization: 0.2 }), 'warning');
  assert.equal(toneOf({ status: 'allowed', utilization: 0.9 }), 'danger');
  assert.equal(toneOf({ status: 'rejected' }), 'danger');
});

test('bars are ordered 5-hour, weekly, rest, and carry percent, reset and tone', () => {
  const limits = buildUsageLimits({
    observedAt: NOW,
    windows: [
      { type: 'seven_day', utilization: 0.82, status: 'allowed_warning' },
      { type: 'five_hour', utilization: 0.04, resetsAt: NOW / 1000 + 3600, status: 'allowed' },
      { type: 'seven_day_opus', utilization: 1, status: 'rejected' },
    ],
  }, NOW);

  assert.deepEqual(limits.map((limit) => limit.type), ['five_hour', 'seven_day', 'seven_day_opus']);
  assert.deepEqual(limits[0], { type: 'five_hour', label: '5-hour limit', fraction: 0.04, percentText: '4%', detail: 'resets in 1h 0m', tone: 'normal', reached: false });
  assert.equal(limits[1].tone, 'warning');
  assert.equal(limits[2].detail, 'limit reached');
});

test('the most constrained window is the fullest, and a reached limit without a percentage counts as full', () => {
  const limits = buildUsageLimits({
    observedAt: NOW,
    windows: [
      { type: 'five_hour', utilization: 0.3, status: 'allowed' },
      { type: 'seven_day', utilization: 0.6, status: 'allowed' },
    ],
  }, NOW);
  assert.equal(mostConstrainedLimit(limits)?.type, 'seven_day');

  const reached = buildUsageLimits({ observedAt: NOW, windows: [{ type: 'five_hour', status: 'rejected' }, { type: 'seven_day', utilization: 0.6, status: 'allowed' }] }, NOW);
  assert.equal(mostConstrainedLimit(reached)?.type, 'five_hour');
  assert.equal(mostConstrainedLimit([]), null);
});

test('the input bar follows the five-hour window unless another window is reached', () => {
  const both = buildUsageLimits({ observedAt: NOW, windows: [{ type: 'five_hour', utilization: 0.2, status: 'allowed' }, { type: 'seven_day', utilization: 0.8, status: 'allowed' }] }, NOW);
  assert.equal(composerLimit(both)?.type, 'five_hour');

  const weekReached = buildUsageLimits({ observedAt: NOW, windows: [{ type: 'five_hour', utilization: 0.2, status: 'allowed' }, { type: 'seven_day', utilization: 1, status: 'rejected' }] }, NOW);
  assert.equal(composerLimit(weekReached)?.type, 'seven_day');

  const weekOnly = buildUsageLimits({ observedAt: NOW, windows: [{ type: 'seven_day', utilization: 0.4, status: 'allowed' }] }, NOW);
  assert.equal(composerLimit(weekOnly)?.type, 'seven_day');
});

test('no report means no bars, and the age reads as minutes', () => {
  assert.deepEqual(buildUsageLimits(undefined, NOW), []);
  assert.deepEqual(buildUsageLimits(null, NOW), []);
  assert.equal(describeUsageAge({ observedAt: NOW - 5 * 60_000, windows: [] }, NOW), '5m ago');
  assert.equal(describeUsageAge({ observedAt: NOW, windows: [] }, NOW), 'just now');
});
