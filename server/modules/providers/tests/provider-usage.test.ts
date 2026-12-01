import assert from 'node:assert/strict';
import test from 'node:test';

import { ProviderUsageService, readClaudeRateLimitWindows } from '@/modules/providers/services/provider-usage.service.js';

// Shape of a real `rate_limit_event` from the Claude CLI.
const realInfo = {
  status: 'allowed',
  resetsAt: 1796146200,
  rateLimitType: 'five_hour',
  overageStatus: 'rejected',
  unifiedWindows: {
    five_hour: { utilization: 0.04, resetsAt: 1796146200, status: 'allowed' },
    seven_day: { utilization: 0.6, resetsAt: 1796234400, status: 'allowed' },
  },
};

test('every window of unifiedWindows is read, utilization as a fraction', () => {
  assert.deepEqual(readClaudeRateLimitWindows(realInfo), [
    { type: 'five_hour', utilization: 0.04, resetsAt: 1796146200, status: 'allowed' },
    { type: 'seven_day', utilization: 0.6, resetsAt: 1796234400, status: 'allowed' },
  ]);
});

test('an older CLI without unifiedWindows reports the one window that changed', () => {
  assert.deepEqual(
    readClaudeRateLimitWindows({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.82, resetsAt: 5 }),
    [{ type: 'seven_day', utilization: 0.82, resetsAt: 5, status: 'allowed_warning' }],
  );
});

test('garbage input yields no windows and out-of-range utilization is clamped', () => {
  assert.deepEqual(readClaudeRateLimitWindows(null), []);
  assert.deepEqual(readClaudeRateLimitWindows({ unifiedWindows: { five_hour: 'x' } }), []);
  assert.equal(readClaudeRateLimitWindows({ unifiedWindows: { five_hour: { utilization: 7, status: 'allowed' } } })[0].utilization, 1);
});

test('usage is kept per folder and a newer report only replaces its own window', () => {
  let clock = 1000;
  const service = new ProviderUsageService(() => clock);
  service.record('claude', '/a', readClaudeRateLimitWindows(realInfo));
  clock = 2000;
  service.record('claude', '/a', [{ type: 'five_hour', utilization: 0.5, resetsAt: 9, status: 'allowed' }]);
  service.record('claude', '/b', [{ type: 'five_hour', utilization: 0.9, status: 'rejected' }]);

  const a = service.get('claude', '/a');
  assert.equal(a?.observedAt, 2000);
  assert.equal(a?.windows.find((w) => w.type === 'five_hour')?.utilization, 0.5);
  assert.equal(a?.windows.find((w) => w.type === 'seven_day')?.utilization, 0.6);
  assert.equal(service.get('claude', '/b')?.windows[0].status, 'rejected');
  assert.equal(service.get('claude', '/nope'), undefined);
  assert.equal(service.get('codex', '/a'), undefined);
});
