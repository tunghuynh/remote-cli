import assert from 'node:assert/strict';
import test from 'node:test';

import {
  hostOfBaseUrl,
  mapClaudeAuthStatus,
  resolveBaseUrlHost,
  resolveClaudeIdentity,
} from '@/modules/providers/list/claude/claude-identity.provider.js';
import { ProviderIdentityService } from '@/modules/providers/services/provider-identity.service.js';
import type { ProviderIdentity } from '@/shared/types.js';

test('a team login shows the organization and a personal login the email, never the generated org', () => {
  const team = mapClaudeAuthStatus({
    authMethod: 'claude.ai',
    email: 'a@corp.com',
    orgName: 'FHO-FUAV',
    subscriptionType: 'team',
  });
  assert.deepEqual(team, { provider: 'claude', kind: 'team', label: 'FHO-FUAV', plan: 'team', detail: 'a@corp.com · team' });

  const personal = mapClaudeAuthStatus({
    authMethod: 'claude.ai',
    email: 'me@example.com',
    orgName: "me@example.com's Organization",
    subscriptionType: 'pro',
  });
  assert.deepEqual(personal, { provider: 'claude', kind: 'personal', label: 'me@example.com', plan: 'pro', detail: 'pro' });
});

test('an auth token with a base URL is a gateway named by its host, without one it is a plain token', () => {
  assert.deepEqual(mapClaudeAuthStatus({ authMethod: 'oauth_token' }, 'ihca.fpt-iov.com'), {
    provider: 'claude',
    kind: 'gateway',
    label: 'ihca.fpt-iov.com',
    detail: 'ANTHROPIC_AUTH_TOKEN',
  });
  assert.equal(mapClaudeAuthStatus({ authMethod: 'oauth_token' }).kind, 'oauth-token');
});

test('an API key shows its source only, and cloud providers show their name', () => {
  assert.deepEqual(mapClaudeAuthStatus({ authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' }), {
    provider: 'claude',
    kind: 'api-key',
    label: 'API key',
    detail: 'ANTHROPIC_API_KEY',
  });
  assert.deepEqual(mapClaudeAuthStatus({ authMethod: 'claude.ai', apiProvider: 'bedrock' }), {
    provider: 'claude',
    kind: 'cloud',
    label: 'bedrock',
  });
  assert.equal(mapClaudeAuthStatus({ authMethod: 'something-new' }).kind, 'unknown');
});

test('only the host of the base URL is kept: no path, port or credentials', () => {
  assert.equal(hostOfBaseUrl('https://user:secret@ihca.fpt-iov.com:8443/v1/x?k=1'), 'ihca.fpt-iov.com');
  assert.equal(hostOfBaseUrl('not a url'), undefined);
  assert.equal(hostOfBaseUrl(undefined), undefined);

  const identity = mapClaudeAuthStatus({ authMethod: 'oauth_token' }, hostOfBaseUrl('https://u:secret@h.example/p?k=1'));
  assert.ok(!JSON.stringify(identity).includes('secret'));
});

test('the process env wins over the settings files when resolving the base URL host', async () => {
  assert.equal(await resolveBaseUrlHost('/nonexistent', { ANTHROPIC_BASE_URL: 'https://env.example/x' }), 'env.example');
});

test('a failed or logged-out CLI answers unknown instead of throwing', async () => {
  assert.equal((await resolveClaudeIdentity('/p', { runAuthStatus: async () => null })).kind, 'unknown');
  assert.equal((await resolveClaudeIdentity('/p', { runAuthStatus: async () => ({ loggedIn: false }) })).kind, 'unknown');
});

test('the service caches per provider and folder until the TTL passes', async () => {
  let calls = 0;
  let clock = 0;
  const service = new ProviderIdentityService({
    now: () => clock,
    resolvers: {
      claude: async (cwd): Promise<ProviderIdentity> => {
        calls += 1;
        return { provider: 'claude', kind: 'personal', label: cwd ?? '' };
      },
    },
  });

  await service.getIdentity('claude', '/a');
  await service.getIdentity('claude', '/a');
  assert.equal(calls, 1);
  await service.getIdentity('claude', '/b');
  assert.equal(calls, 2);
  clock += 61_000;
  await service.getIdentity('claude', '/a');
  assert.equal(calls, 3);
  assert.equal((await service.getIdentity('codex', '/a')).kind, 'unknown');
});
