import { sessionsDb } from '@/modules/database/index.js';
import { deriveSessionKey, openNotificationToken } from '@/modules/notifications/services/notification-token.service.js';

/** The session a tapped push should open, plus the key that matches its notifications' tags. */
type NotificationDeepLink = {
  sessionId: string;
  provider: string;
  sessionKey: string;
};

/**
 * Turns the token of a tapped push into the session to open for `userId`. Returns null for every failure (malformed,
 * expired, another user's, the session is gone or archived, or no longer belongs to the provider it was issued for) so a
 * caller cannot tell a forged token from an old one.
 * Consumed by: the notifications routes (GET /api/notifications/resolve/:token).
 */
export function resolveNotificationDeepLink(userId: number, token: unknown): NotificationDeepLink | null {
  const claims = openNotificationToken(token);
  if (!claims || claims.userId !== userId) {
    return null;
  }

  const session = sessionsDb.getSessionById(claims.sessionId);
  if (!session || session.isArchived || session.provider !== claims.provider) {
    return null;
  }

  return {
    sessionId: session.session_id,
    provider: session.provider,
    sessionKey: deriveSessionKey(session.session_id),
  };
}
