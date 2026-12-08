import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NOTIFICATION_TOKEN_TTL_MS,
  deriveSessionKey,
  issueNotificationToken,
  openNotificationToken,
} from '../services/notification-token.service.js';

const claims = { userId: 7, sessionId: 'app-session-1', provider: 'claude' };
const secret = 'test-secret-a';

test('a token opens back into the claims it was issued for', () => {
  const token = issueNotificationToken(claims, { secret });
  assert.deepEqual(openNotificationToken(token, { secret }), claims);
});

test('the token does not expose the session id', () => {
  const token = issueNotificationToken(claims, { secret });
  assert.ok(!token.includes('app-session-1'));
  assert.ok(!Buffer.from(token, 'base64url').toString('utf8').includes('app-session-1'));
});

test('two tokens for the same claims differ', () => {
  assert.notEqual(
    issueNotificationToken(claims, { secret }),
    issueNotificationToken(claims, { secret }),
  );
});

test('a token is rejected after it expires and accepted just before', () => {
  const issuedAt = 1_000_000;
  const token = issueNotificationToken(claims, { secret, now: () => issuedAt });
  assert.deepEqual(
    openNotificationToken(token, { secret, now: () => issuedAt + NOTIFICATION_TOKEN_TTL_MS - 1 }),
    claims,
  );
  assert.equal(
    openNotificationToken(token, { secret, now: () => issuedAt + NOTIFICATION_TOKEN_TTL_MS }),
    null,
  );
});

test('a token sealed with another secret is rejected', () => {
  const token = issueNotificationToken(claims, { secret });
  assert.equal(openNotificationToken(token, { secret: 'test-secret-b' }), null);
});

test('tampered, truncated and malformed tokens are rejected', () => {
  const token = issueNotificationToken(claims, { secret });
  const flipped = `${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}`;
  for (const bad of [flipped, token.slice(0, 20), '', 'not a token!', 'a'.repeat(600), null, undefined, 42]) {
    assert.equal(openNotificationToken(bad, { secret }), null);
  }
});

test('the session key is stable per session, differs between sessions and hides the id', () => {
  const key = deriveSessionKey('app-session-1', { secret });
  assert.equal(key, deriveSessionKey('app-session-1', { secret }));
  assert.notEqual(key, deriveSessionKey('app-session-2', { secret }));
  assert.match(key, /^[0-9a-f]{12}$/);
  assert.notEqual(key, deriveSessionKey('app-session-1', { secret: 'test-secret-b' }));
});
