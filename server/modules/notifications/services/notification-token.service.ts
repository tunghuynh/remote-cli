import crypto from 'node:crypto';

import { ensureVapidKeys } from '@/modules/notifications/vapid-keys.service.js';

/**
 * A notification token lets a tapped push reopen its session without the push
 * payload carrying the session id. The token is AES-256-GCM sealed, so it is
 * opaque to anyone who sees the payload, and stateless, so it survives a server
 * restart. Only the server that sealed it can open it.
 */

/** How long a token stays valid. Consumed by: the token service itself and its tests (the expiry boundary). */
export const NOTIFICATION_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const TOKEN_KEY_LABEL = 'notification-token-v1';
const SESSION_KEY_LABEL = 'notification-session-key-v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_TOKEN_LENGTH = 512;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;

type NotificationTokenClaims = {
  userId: number;
  sessionId: string;
  provider: string;
};

type TokenOptions = {
  /** Secret the keys are derived from; defaults to the VAPID private key. */
  secret?: string;
  /** Clock override so expiry can be tested without sleeping. */
  now?: () => number;
};

function deriveKey(secret: string, label: string): Buffer {
  return crypto.createHmac('sha256', secret).update(label).digest();
}

function readSecret(options?: TokenOptions): string {
  return options?.secret ?? ensureVapidKeys().privateKey;
}

/** Seals the claims into an opaque token. Consumed by: the notification orchestrator (web push payload) and the token tests. */
export function issueNotificationToken(claims: NotificationTokenClaims, options?: TokenOptions): string {
  const now = options?.now ?? Date.now;
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(readSecret(options), TOKEN_KEY_LABEL), iv);
  const plaintext = JSON.stringify({
    u: claims.userId,
    s: claims.sessionId,
    p: claims.provider,
    e: now() + NOTIFICATION_TOKEN_TTL_MS,
  });
  const sealed = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url');
}

/**
 * Returns the claims, or null for any malformed, tampered or expired token.
 * Consumed by: the notification deep-link service (resolving a tapped push) and the token tests.
 */
export function openNotificationToken(token: unknown, options?: TokenOptions): NotificationTokenClaims | null {
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH || !TOKEN_PATTERN.test(token)) {
    return null;
  }

  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length <= IV_BYTES + AUTH_TAG_BYTES) {
      return null;
    }
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      deriveKey(readSecret(options), TOKEN_KEY_LABEL),
      raw.subarray(0, IV_BYTES),
    );
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + AUTH_TAG_BYTES));
    const plaintext = Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES + AUTH_TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(plaintext) as { u?: unknown; s?: unknown; p?: unknown; e?: unknown };

    const now = options?.now ?? Date.now;
    if (
      !Number.isInteger(parsed.u)
      || typeof parsed.s !== 'string'
      || typeof parsed.p !== 'string'
      || typeof parsed.e !== 'number'
      || parsed.e <= now()
    ) {
      return null;
    }
    return { userId: parsed.u as number, sessionId: parsed.s, provider: parsed.p };
  } catch {
    return null;
  }
}

/**
 * Stable, opaque id for a session, consumed by: the notification orchestrator (tag of a web push) and the deep-link service
 * (the key the page hands back to dismiss that session's notifications). It prefixes the notification tag so pushes
 * for one session replace each other, and lets the page tell the service worker
 * which notifications to dismiss, without either side seeing the session id.
 */
export function deriveSessionKey(sessionId: string, options?: TokenOptions): string {
  return crypto
    .createHmac('sha256', deriveKey(readSecret(options), SESSION_KEY_LABEL))
    .update(sessionId)
    .digest('hex')
    .slice(0, 12);
}
