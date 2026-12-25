import assert from 'node:assert/strict';

import { test } from 'vitest';

import { parseRemotePeers } from '@/modules/remote/utils/parse-remote-peers';
import { parseHostCodeResult, parseJoinProgress, parseSdlcTabStatus } from '@/modules/remote/utils/parse-remote-responses';

const entry = { peerId: 'peer_one11111', name: 'Laptop', state: 'online' };

test('a Host without hostKind, or with an unknown one, is a RemoteCLI Host', () => {
  const peers = parseRemotePeers([entry, { ...entry, peerId: 'peer_two22222', hostKind: 'other' }, { ...entry, peerId: 'peer_sdlc3333', hostKind: 'sdlc' }]);
  assert.deepEqual(peers.map((peer) => peer.hostKind), ['remotecli', 'remotecli', 'sdlc']);
});

test('join progress keeps the attempts left while a host code is awaited', () => {
  const progress = parseJoinProgress({ state: 'awaiting-host-code', attemptsLeft: 2 });
  assert.equal(progress?.attemptsLeft, 2);
  assert.equal(parseJoinProgress({ state: 'connecting' })?.attemptsLeft, null);
});

test('host code and tab status bodies are validated', () => {
  assert.deepEqual(parseHostCodeResult({ ok: false, attemptsLeft: 1 }), { ok: false, attemptsLeft: 1 });
  assert.equal(parseHostCodeResult({ attemptsLeft: 1 }), null);
  assert.equal(parseSdlcTabStatus({ available: true }), true);
  assert.equal(parseSdlcTabStatus({}), null);
});
