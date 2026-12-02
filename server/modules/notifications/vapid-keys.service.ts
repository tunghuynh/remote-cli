import webPush from 'web-push';

import { getConnection } from '../database/index.js';

const DEFAULT_VAPID_SUBJECT = 'mailto:noreply@remotecli.local';

type VapidKeys = { publicKey: string; privateKey: string };

let cachedKeys: VapidKeys | null = null;

/**
 * The server's VAPID key pair, created on first use and then kept in the database.
 * Consumed by: the notification token service, which derives its sealing key from the private half.
 */
export function ensureVapidKeys(): VapidKeys {
  if (cachedKeys) return cachedKeys;

  const db = getConnection();
  const row = db.prepare('SELECT public_key, private_key FROM vapid_keys ORDER BY id DESC LIMIT 1').get() as
    { public_key: string; private_key: string } | undefined;
  if (row) {
    cachedKeys = { publicKey: row.public_key, privateKey: row.private_key };
    return cachedKeys;
  }

  const keys = webPush.generateVAPIDKeys();
  db.prepare('INSERT INTO vapid_keys (public_key, private_key) VALUES (?, ?)').run(keys.publicKey, keys.privateKey);
  cachedKeys = keys;
  return cachedKeys;
}

/** The public key a browser needs to subscribe. Consumed by: the settings module, through the notifications barrel. */
export function getPublicKey(): string {
  return ensureVapidKeys().publicKey;
}

/**
 * Push services (Apple's in particular) reject a VAPID subject that is not a mailto: or https: URL, so an invalid
 * override falls back to the default.
 * Consumed by: configureWebPush below and the VAPID subject tests.
 */
export function resolveVapidSubject(rawSubject: string | undefined = process.env.REMOTECLI_VAPID_SUBJECT): string {
  const subject = typeof rawSubject === 'string' ? rawSubject.trim() : '';
  if (/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/i.test(subject)) {
    return subject;
  }
  if (subject) {
    console.warn('REMOTECLI_VAPID_SUBJECT must be a mailto: or https: URL; using the default subject');
  }
  return DEFAULT_VAPID_SUBJECT;
}

/** Hands the key pair and subject to web-push. Consumed by: the server entrypoint, through the notifications barrel, at startup. */
export function configureWebPush(): void {
  const keys = ensureVapidKeys();
  webPush.setVapidDetails(
    resolveVapidSubject(),
    keys.publicKey,
    keys.privateKey
  );
  console.log('Web Push notifications configured');
}
