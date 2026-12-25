import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

/**
 * A message sent mid-turn is stored by the CLI only as a `queued_command`
 * attachment. History must show it as the user's message, and must keep hiding
 * the harness's own queued text (task notifications).
 */

const row = (prompt: string, extra: Record<string, unknown> = {}) => ({
  type: 'attachment',
  uuid: 'row-1',
  timestamp: '2026-12-20T15:39:30.428Z',
  attachment: { type: 'queued_command', prompt, source_uuid: 'src-1', commandMode: 'prompt', ...extra },
});

const normalize = (raw: Record<string, unknown>) => new ClaudeSessionsProvider().normalizeMessage(raw, 'session-1');

test('a typed mid-turn message shows as a user message', () => {
  const messages = normalize(row('Also: end your final answer with PINEAPPLE.'));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'text');
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].content, 'Also: end your final answer with PINEAPPLE.');
});

test('a queued task notification stays hidden', () => {
  assert.deepEqual(normalize(row('<task-notification>\n<task-id>t1</task-id>\n</task-notification>')), []);
});

test('queued text that is not a prompt stays hidden', () => {
  assert.deepEqual(normalize(row('ls', { commandMode: 'bash' })), []);
  assert.deepEqual(normalize(row('<system-reminder>internal</system-reminder>')), []);
});
