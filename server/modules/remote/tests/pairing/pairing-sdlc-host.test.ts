import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { computeSharedSecret, generateEphemeral } from '../../crypto/handshake.js';
import { deriveLinkKeys, derivePairHostConfirmCode, derivePairingKey } from '../../crypto/key-derivation.js';
import { createControllerPairingCeremony } from '../../pairing/pairing-ceremony.js';
import {
  PAIR_FRAME_TYPE,
  computeCommitment,
  computeConfirmMac,
  computePairTranscript,
  decodePairAbort,
  decodePairConfirm,
  decodePairHello,
  decodePairNonce,
  encodePairAbort,
  encodePairConfirm,
  encodePairHostKey,
  encodePairReveal,
  pairFrameType,
  sasFromTranscript,
} from '../../pairing/pairing-frames.js';

type SdlcVector = {
  pkCHex: string;
  pkHHex: string;
  ecdhHex: string;
  nonceCHex: string;
  nonceHHex: string;
  controllerName: string;
  hostName: string;
  commitmentHex: string;
  transcriptHex: string;
  sas: string;
  pairingKeyHex: string;
  hostConfirmHex: string;
  controllerConfirmHex: string;
  hostCode: string;
};

// Vectors of the sdlc Host's own repository, produced by its standard-library-only Python reference.
const vector = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../vectors/pairing-sdlc.json'), 'utf8'),
) as SdlcVector;
const hex = (value: string): Buffer => Buffer.from(value, 'hex');

test('sdlc vectors: transcript with device names, SAS, K, both confirmations and the Host code', () => {
  const [pkC, pkH, nc, nh] = [vector.pkCHex, vector.pkHHex, vector.nonceCHex, vector.nonceHHex].map(hex);
  assert.equal(computeCommitment(nh, pkH, pkC).toString('hex'), vector.commitmentHex);
  const transcript = computePairTranscript(pkC, pkH, nc, nh, { controllerName: vector.controllerName, hostName: vector.hostName });
  assert.equal(transcript.toString('hex'), vector.transcriptHex);
  assert.equal(sasFromTranscript(transcript), vector.sas);
  const k = derivePairingKey(hex(vector.ecdhHex), nc, nh);
  assert.equal(k.toString('hex'), vector.pairingKeyHex);
  const { macKey } = deriveLinkKeys(k);
  assert.equal(computeConfirmMac('host', macKey, transcript).toString('hex'), vector.hostConfirmHex);
  assert.equal(computeConfirmMac('controller', macKey, transcript).toString('hex'), vector.controllerConfirmHex);
  assert.equal(derivePairHostConfirmCode(k, transcript), vector.hostCode);
});

test('the transcript without names (RemoteCLI Host) is not the one with names', () => {
  const [pkC, pkH, nc, nh] = [vector.pkCHex, vector.pkHHex, vector.nonceCHex, vector.nonceHHex].map(hex);
  assert.notEqual(
    computePairTranscript(pkC, pkH, nc, nh).toString('hex'),
    computePairTranscript(pkC, pkH, nc, nh, { controllerName: vector.controllerName, hostName: vector.hostName }).toString('hex'),
  );
});

/** A scripted sdlc Host: speaks the frames of the ceremony with real keys and returns what the Controller needs to be checked against. */
const startSdlcHost = (hostName: string) => {
  const ephemeral = generateEphemeral();
  const nonceH = crypto.randomBytes(16);
  let material: { k: Buffer; transcript: Buffer; hostCode: string; macKey: Buffer; sas: string } | null = null;
  let pkC: Buffer | null = null;
  let controllerName = '';
  return {
    onHello(frame: Buffer): Buffer {
      const hello = decodePairHello(frame);
      assert.ok(hello);
      pkC = hello.publicKey;
      controllerName = hello.deviceName;
      return encodePairHostKey(ephemeral.publicRaw, computeCommitment(nonceH, ephemeral.publicRaw, pkC), hostName);
    },
    onNonce(frame: Buffer): Buffer {
      const nc = decodePairNonce(frame);
      assert.ok(nc && pkC);
      const ecdh = computeSharedSecret(crypto.diffieHellman, ephemeral.privateKey, pkC);
      const k = derivePairingKey(ecdh, nc, nonceH);
      const transcript = computePairTranscript(pkC, ephemeral.publicRaw, nc, nonceH, { controllerName, hostName });
      material = { k, transcript, hostCode: derivePairHostConfirmCode(k, transcript), macKey: deriveLinkKeys(k).macKey, sas: sasFromTranscript(transcript) };
      return encodePairReveal(nonceH);
    },
    get material() {
      assert.ok(material);
      return material;
    },
    hostConfirm(): Buffer {
      assert.ok(material);
      return encodePairConfirm('host', computeConfirmMac('host', material.macKey, material.transcript));
    },
  };
};

const reachAwaitingHostCode = () => {
  const controller = createControllerPairingCeremony({ deviceName: 'My Laptop', hostKind: 'sdlc' });
  const host = startSdlcHost('Office PC');
  const [hostKeyFrame] = [host.onHello(controller.start())];
  const [nonce] = controller.receive(hostKeyFrame);
  const reveal = host.onNonce(nonce);
  assert.deepEqual(controller.receive(reveal), []);
  assert.equal(controller.state, 'showing-sas');
  assert.equal(controller.sas, host.material.sas, 'both sides read the same six digits');
  // The sdlc Host confirms after its user typed the SAS; the Controller must NOT answer yet.
  assert.deepEqual(controller.receive(host.hostConfirm()), []);
  assert.equal(controller.state, 'awaiting-host-code');
  assert.equal(controller.takeResult(), null, 'nothing is stored before the code');
  return { controller, host };
};

test('sdlc Host: the correct Host code stores the result and releases CONTROLLER_CONFIRM', () => {
  const { controller, host } = reachAwaitingHostCode();
  const outcome = controller.submitHostCode(` ${host.material.hostCode.slice(0, 3)} ${host.material.hostCode.slice(3)} `);
  assert.equal(outcome.status, 'accepted');
  assert.ok(outcome.status === 'accepted');
  const mac = decodePairConfirm(outcome.frames[0], 'controller');
  assert.ok(mac);
  assert.equal(mac.toString('hex'), computeConfirmMac('controller', host.material.macKey, host.material.transcript).toString('hex'));
  assert.equal(controller.state, 'done');
  const result = controller.takeResult();
  assert.equal(result?.k.toString('hex'), host.material.k.toString('hex'));
  assert.equal(result?.peerName, 'Office PC');
});

test('sdlc Host: three wrong Host codes send ABORT 5 and fail with host-code-rejected', () => {
  const { controller, host } = reachAwaitingHostCode();
  const wrong = host.material.hostCode === '000000' ? '111111' : '000000';
  const first = controller.submitHostCode(wrong);
  assert.deepEqual(first, { status: 'rejected', attemptsLeft: 2, frames: [] });
  assert.equal(controller.submitHostCode(wrong).status, 'rejected');
  const third = controller.submitHostCode(wrong);
  assert.ok(third.status === 'rejected');
  assert.equal(third.attemptsLeft, 0);
  assert.equal(third.frames.length, 1);
  assert.equal(pairFrameType(third.frames[0]), PAIR_FRAME_TYPE.abort);
  assert.deepEqual([...third.frames[0]], [...encodePairAbort('host-code-rejected')]);
  assert.equal(third.frames[0][1], 5);
  assert.equal(controller.state, 'failed');
  assert.equal(controller.failure, 'host-code-rejected');
  assert.equal(controller.takeResult(), null);
});

test('sdlc Host: a malformed code costs no attempt, and nothing is accepted before the Host confirmed', () => {
  const { controller } = reachAwaitingHostCode();
  assert.deepEqual(controller.submitHostCode('12345'), { status: 'invalid' });
  assert.deepEqual(controller.submitHostCode('abcdef'), { status: 'invalid' });
  assert.equal(controller.hostCodeAttemptsLeft, 3);

  const early = createControllerPairingCeremony({ deviceName: 'My Laptop', hostKind: 'sdlc' });
  early.start();
  assert.deepEqual(early.submitHostCode('123456'), { status: 'not-ready' });
});

test('sdlc Host: an ABORT 5 from the Host is read as host-code-rejected', () => {
  const { controller } = reachAwaitingHostCode();
  assert.equal(decodePairAbort(encodePairAbort('host-code-rejected')), 'host-code-rejected');
  assert.deepEqual(controller.receive(encodePairAbort('host-code-rejected')), []);
  assert.equal(controller.failure, 'host-code-rejected');
});

test('RemoteCLI Host (default kind): the ceremony is unchanged - no host code step, confirm sent at once', () => {
  const controller = createControllerPairingCeremony({ deviceName: 'My Laptop' });
  const ephemeral = generateEphemeral();
  const nonceH = crypto.randomBytes(16);
  const hello = decodePairHello(controller.start());
  assert.ok(hello);
  const [nonceFrame] = controller.receive(encodePairHostKey(ephemeral.publicRaw, computeCommitment(nonceH, ephemeral.publicRaw, hello.publicKey), 'Office PC'));
  const nc = decodePairNonce(nonceFrame);
  assert.ok(nc);
  controller.receive(encodePairReveal(nonceH));
  assert.equal(controller.state, 'showing-sas');
  const k = derivePairingKey(computeSharedSecret(crypto.diffieHellman, ephemeral.privateKey, hello.publicKey), nc, nonceH);
  const transcript = computePairTranscript(hello.publicKey, ephemeral.publicRaw, nc, nonceH); // no names
  assert.equal(controller.sas, sasFromTranscript(transcript));
  const { macKey } = deriveLinkKeys(k);
  const replies = controller.receive(encodePairConfirm('host', computeConfirmMac('host', macKey, transcript)));
  assert.equal(replies.length, 1);
  assert.equal(controller.state, 'done');
  assert.deepEqual(controller.submitHostCode('123456'), { status: 'not-ready' });
});
