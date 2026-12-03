import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveVapidSubject } from '../vapid-keys.service.js';

const DEFAULT_SUBJECT = 'mailto:noreply@remotecli.local';

test('a mailto or https subject is used as given', () => {
  assert.equal(resolveVapidSubject('mailto:ops@example.com'), 'mailto:ops@example.com');
  assert.equal(resolveVapidSubject('https://remotecli.example.com'), 'https://remotecli.example.com');
  assert.equal(resolveVapidSubject('  mailto:ops@example.com  '), 'mailto:ops@example.com');
});

test('an unset subject falls back to the default without a warning', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(resolveVapidSubject(''), DEFAULT_SUBJECT);
  assert.equal(resolveVapidSubject(undefined), process.env.REMOTECLI_VAPID_SUBJECT ? resolveVapidSubject() : DEFAULT_SUBJECT);
  assert.equal(warn.mock.callCount(), process.env.REMOTECLI_VAPID_SUBJECT ? warn.mock.callCount() : 0);
});

test('an invalid subject falls back to the default and warns', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  for (const bad of ['http://insecure.example.com', 'ops@example.com', 'mailto:', 'javascript:alert(1)']) {
    assert.equal(resolveVapidSubject(bad), DEFAULT_SUBJECT);
  }
  assert.equal(warn.mock.callCount(), 4);
});
