// @ts-nocheck -- web-push does not provide declarations in this project.
import webPush from 'web-push';

import { getConnection } from '../database/index.js';

const DEFAULT_VAPID_SUBJECT = 'mailto:noreply@remotecli.local';

let cachedKeys = null;

function ensureVapidKeys() {
  if (cachedKeys) return cachedKeys;

  const db = getConnection();
  const row = db.prepare('SELECT public_key, private_key FROM vapid_keys ORDER BY id DESC LIMIT 1').get();
  if (row) {
    cachedKeys = { publicKey: row.public_key, privateKey: row.private_key };
    return cachedKeys;
  }

  const keys = webPush.generateVAPIDKeys();
  db.prepare('INSERT INTO vapid_keys (public_key, private_key) VALUES (?, ?)').run(keys.publicKey, keys.privateKey);
  cachedKeys = keys;
  return cachedKeys;
}

function getPublicKey() {
  return ensureVapidKeys().publicKey;
}

/**
 * Push services (Apple's in particular) reject a VAPID subject that is not a
 * mailto: or https: URL, so an invalid override falls back to the default.
 */
function resolveVapidSubject(rawSubject = process.env.REMOTECLI_VAPID_SUBJECT) {
  const subject = typeof rawSubject === 'string' ? rawSubject.trim() : '';
  if (/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/i.test(subject)) {
    return subject;
  }
  if (subject) {
    console.warn('REMOTECLI_VAPID_SUBJECT must be a mailto: or https: URL; using the default subject');
  }
  return DEFAULT_VAPID_SUBJECT;
}

function configureWebPush() {
  const keys = ensureVapidKeys();
  webPush.setVapidDetails(
    resolveVapidSubject(),
    keys.publicKey,
    keys.privateKey
  );
  console.log('Web Push notifications configured');
}

export { ensureVapidKeys, getPublicKey, configureWebPush, resolveVapidSubject };
