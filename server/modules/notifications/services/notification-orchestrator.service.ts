import crypto from 'node:crypto';
import path from 'node:path';

import webPush from 'web-push';

import { notificationPreferencesDb, projectsDb, pushSubscriptionsDb, sessionsDb } from '@/modules/database/index.js';
import { sendDesktopNotification as sendDesktopNotificationToClients } from '@/modules/notifications/services/desktop-notification-clients.service.js';
import type { NotificationEvent } from '@/shared/types.js';
import { deriveSessionKey, issueNotificationToken } from '@/modules/notifications/services/notification-token.service.js';

type NotificationPreferences = ReturnType<typeof notificationPreferencesDb.getPreferences>;
type SessionRow = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

type NotificationEventInput = {
  provider: string;
  sessionId?: string | null;
  kind?: string;
  code?: string;
  meta?: Record<string, unknown>;
  severity?: string;
  dedupeKey?: string | null;
  requiresUserAction?: boolean;
};

/** The shared payload: what the desktop (Electron) channel receives. */
type NotificationPayload = {
  title: string;
  body: string;
  data: {
    sessionId: string | null;
    code: string;
    provider: string | null;
    sessionName: string | null;
    tag: string;
  };
};

/** What a browser receives through web push. It never carries the session id. */
type WebPushPayload = {
  title: string;
  body: string;
  data: { code: string; tag: string; projectName: string | null; token?: string };
};

type RunReport = {
  userId: number | string | null | undefined;
  provider: string;
  sessionId?: string | null;
  sessionName?: string | null;
};

type NotificationChannel = {
  id: string;
  isEnabled: (preferences: NotificationPreferences) => boolean;
  send: (input: { userId: number; event: NotificationEvent; payload: NotificationPayload }) => unknown;
};

const KIND_TO_PREF_KEY: Record<string, 'actionRequired' | 'stop' | 'error'> = {
  action_required: 'actionRequired',
  stop: 'stop',
  error: 'error'
};

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  system: 'System'
};

const recentEventKeys = new Map<string, number>();
const DEDUPE_WINDOW_MS = 20000;

const cleanupOldEventKeys = () => {
  const now = Date.now();
  for (const [key, timestamp] of recentEventKeys.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      recentEventKeys.delete(key);
    }
  }
};

function isNotificationEventEnabled(preferences: NotificationPreferences, event: NotificationEvent): boolean {
  const prefEventKey = KIND_TO_PREF_KEY[event.kind];
  const eventEnabled = prefEventKey ? Boolean(preferences?.events?.[prefEventKey]) : true;

  return eventEnabled;
}

function isDuplicate(event: NotificationEvent): boolean {
  cleanupOldEventKeys();
  const key = event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`;
  if (recentEventKeys.has(key)) {
    return true;
  }
  recentEventKeys.set(key, Date.now());
  return false;
}

/**
 * Builds a normalized event. Used by the provider runtimes (claude, opencode) and the settings module to describe what
 * happened before handing it to notifyUserIfEnabled, and by the notification tests.
 */
export function createNotificationEvent({
  provider,
  sessionId = null,
  kind = 'info',
  code = 'generic.info',
  meta = {},
  severity = 'info',
  dedupeKey = null,
  requiresUserAction = false
}: NotificationEventInput): NotificationEvent {
  return {
    provider,
    sessionId,
    kind,
    code,
    meta,
    severity,
    requiresUserAction,
    dedupeKey,
    createdAt: new Date().toISOString()
  };
}

function normalizeErrorMessage(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }

  const message = (error as { message?: unknown } | null | undefined)?.message;
  if (typeof message === 'string') {
    return message;
  }

  if (error == null) {
    return 'Unknown error';
  }

  return String(error);
}

function normalizeSessionName(sessionName: unknown): string | null {
  if (typeof sessionName !== 'string') {
    return null;
  }

  const normalized = sessionName.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function rowMatchesProvider(row: SessionRow | null, provider: string | undefined): row is SessionRow {
  return Boolean(row && (!provider || row.provider === provider));
}

function resolveSessionRow(sessionId: string | null | undefined, provider: string | undefined): SessionRow | null {
  if (!sessionId) {
    return null;
  }

  const appSessionRow = sessionsDb.getSessionById(sessionId);
  if (rowMatchesProvider(appSessionRow, provider)) {
    return appSessionRow;
  }

  const providerSessionRow = sessionsDb.getSessionByProviderSessionId(sessionId);
  if (rowMatchesProvider(providerSessionRow, provider)) {
    return providerSessionRow;
  }

  return null;
}

function normalizeNotificationSession(event: NotificationEvent): NotificationEvent {
  if (!event?.sessionId || !event.provider || event.provider === 'system') {
    return event;
  }

  const row = resolveSessionRow(event.sessionId, event.provider);
  if (!row || row.session_id === event.sessionId) {
    return event;
  }

  return {
    ...event,
    sessionId: row.session_id
  };
}

function resolveSessionName(event: NotificationEvent): string | null {
  const explicitSessionName = normalizeSessionName(event.meta?.sessionName);
  if (explicitSessionName) {
    return explicitSessionName;
  }

  if (!event.sessionId || !event.provider) {
    return null;
  }

  return normalizeSessionName(sessionsDb.getSessionName(event.sessionId, event.provider));
}

/**
 * Builds the shared payload with the session name, session id and event details. Used by the desktop (Electron) channel and
 * by the notification tests; the web push channel builds its own, smaller payload.
 */
export function buildNotificationPayload(event: NotificationEvent): NotificationPayload {
  const normalizedEvent = normalizeNotificationSession(event);
  const CODE_MAP: Record<string, unknown> = {
    'permission.required': normalizedEvent.meta?.toolName
      ? `Action Required: Tool "${normalizedEvent.meta.toolName}" needs approval`
      : 'Action Required: A tool needs your approval',
    'run.stopped': normalizedEvent.meta?.stopReason || 'Run Stopped: The run has stopped',
    'run.background_completed': 'Background work finished',
    'run.failed': normalizedEvent.meta?.error ? `Run Failed: ${normalizedEvent.meta.error}` : 'Run Failed: The run encountered an error',
    'agent.notification': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'You have a new notification',
    'push.enabled': 'Push notifications are now enabled!'
  };
  const providerLabel = PROVIDER_LABELS[normalizedEvent.provider] || 'Assistant';
  const sessionName = resolveSessionName(normalizedEvent);
  const message = CODE_MAP[normalizedEvent.code] || 'You have a new notification';

  return {
    title: sessionName || 'RemoteCLI',
    body: `${providerLabel}: ${message}`,
    data: {
      sessionId: normalizedEvent.sessionId || null,
      code: normalizedEvent.code,
      provider: normalizedEvent.provider || null,
      sessionName,
      tag: `${normalizedEvent.provider || 'assistant'}:${normalizedEvent.sessionId || 'none'}:${normalizedEvent.code}`
    }
  };
}

// Static notice per event code. The web push body is built only from this text and
// the project name: never from tool names, error text or agent messages, which can
// carry file paths, commands or secrets onto a lock screen.
const WEB_PUSH_TEXT: Record<string, string> = {
  'permission.required': 'Cần bạn duyệt',
  'run.stopped': 'Đã xong',
  'run.background_completed': 'Việc nền đã xong',
  'run.failed': 'Lỗi',
  'agent.notification': 'Cần chú ý',
  'push.enabled': 'Đã bật thông báo'
};
const WEB_PUSH_FALLBACK_TEXT = 'Có thông báo mới';
const WEB_PUSH_TTL_SECONDS = 24 * 60 * 60;

function resolveProjectName(sessionRow: SessionRow | null): string | null {
  if (!sessionRow?.project_path) {
    return null;
  }

  const customName = projectsDb.getCustomProjectName(sessionRow.project_path);
  return normalizeSessionName(customName || path.basename(sessionRow.project_path));
}

/**
 * Builds the push that browsers receive. It deliberately differs from the shared
 * payload: it carries a sealed token instead of the session id, and no session
 * name (which is derived from the conversation).
 */
function buildWebPushPayload(event: NotificationEvent & { userId: number }): WebPushPayload {
  const row = event.sessionId && event.provider && event.provider !== 'system'
    ? resolveSessionRow(event.sessionId, event.provider)
    : null;
  const projectName = resolveProjectName(row);
  const notice = WEB_PUSH_TEXT[event.code] || WEB_PUSH_FALLBACK_TEXT;
  const tokenUserId = Number(event.userId);
  const canDeepLink = Boolean(row && !row.isArchived && Number.isInteger(tokenUserId) && tokenUserId > 0);

  // Pushes of one kind for one session replace each other. Approvals are distinct
  // requests, so each gets its own tag and none is hidden by a later one.
  const tagParts = [row && canDeepLink ? deriveSessionKey(row.session_id) : 'global', event.code];
  if (event.code === 'permission.required') {
    tagParts.push(crypto.randomBytes(4).toString('hex'));
  }

  const data: WebPushPayload['data'] = { code: event.code, tag: tagParts.join(':'), projectName };
  if (row && canDeepLink) {
    data.token = issueNotificationToken({
      userId: tokenUserId,
      sessionId: row.session_id,
      provider: row.provider
    });
  }

  return {
    title: projectName || 'RemoteCLI',
    body: notice,
    data
  };
}

function sendWebPushPayload(userId: number, event: NotificationEvent): Promise<void> {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) return Promise.resolve();

  const serializedPayload = JSON.stringify(buildWebPushPayload({ ...event, userId }));
  const pushOptions = {
    TTL: WEB_PUSH_TTL_SECONDS,
    urgency: event.code === 'permission.required' ? ('high' as const) : ('normal' as const)
  };
  return Promise.allSettled(
    subscriptions.map((sub) =>
      webPush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.keys_p256dh,
            auth: sub.keys_auth
          }
        },
        serializedPayload,
        pushOptions
      )
    )
  ).then((results) => {
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const statusCode = (result.reason as { statusCode?: number } | null | undefined)?.statusCode;
        if (statusCode === 410 || statusCode === 404) {
          pushSubscriptionsDb.removeSubscription(subscriptions[index].endpoint);
        } else {
          // A rejected VAPID subject or malformed request would otherwise fail silently.
          console.warn(`Web push rejected by the push service (status ${statusCode ?? 'unknown'})`);
        }
      }
    });
  });
}

const notificationChannels: NotificationChannel[] = [
  {
    id: 'webPush',
    // TODO: Web push still uses push_subscriptions. Do not remove that table until
    // browser push subscriptions are migrated into notification_channel_endpoints.
    isEnabled: (preferences) => Boolean(preferences?.channels?.webPush),
    // async: building the payload reads the database, and a failure there must reach the
    // channel's catch instead of escaping notifyUserIfEnabled into the provider runtimes.
    send: async ({ userId, event }) => sendWebPushPayload(userId, event)
  },
  {
    id: 'desktop',
    isEnabled: (preferences) => Boolean(preferences?.channels?.desktop),
    send: ({ userId, payload }) => sendDesktopNotificationToClients(userId, payload)
  }
];

/**
 * Delivers an event through the channels the user enabled, once per dedupe window. Used by the provider runtimes (claude,
 * opencode) and the settings module (the "push enabled" notice).
 */
export function notifyUserIfEnabled({ userId, event }: { userId: number | string | null | undefined; event: NotificationEvent | null | undefined }): void {
  // Provider runtimes hold the id as the websocket gave it, so it may be a numeric string.
  const numericUserId = Number(userId);
  if (!Number.isInteger(numericUserId) || numericUserId <= 0 || !event) {
    return;
  }

  const normalizedEvent = normalizeNotificationSession(event);
  const preferences = notificationPreferencesDb.getPreferences(numericUserId);
  if (!isNotificationEventEnabled(preferences, normalizedEvent)) {
    return;
  }
  if (isDuplicate(normalizedEvent)) {
    return;
  }

  const payload = buildNotificationPayload(normalizedEvent);
  for (const channel of notificationChannels) {
    if (!channel.isEnabled(preferences)) {
      continue;
    }
    Promise.resolve(channel.send({ userId: numericUserId, event: normalizedEvent, payload })).catch((err) => {
      console.error(`Notification channel "${channel.id}" send error:`, err);
    });
  }
}

/** Reports that a run ended. Used by the claude, cursor, codex and opencode provider runtimes. */
export function notifyRunStopped({ userId, provider, sessionId = null, stopReason = 'completed', sessionName = null }: RunReport & { stopReason?: string }): void {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason, sessionName },
      severity: 'info',
      dedupeKey: `${provider}:run:stop:${sessionId || 'none'}:${stopReason}`
    })
  });
}

/**
 * Reports background work that finished after its turn had already completed.
 *
 * Uses the `stop` kind so it rides the existing "run stopped" preference rather
 * than needing a new opt-in that would default to off. No explicit dedupeKey, so
 * the default composite key collapses repeats inside the dedupe window.
 */
export function notifyBackgroundWorkCompleted({ userId, provider, sessionId = null, sessionName = null }: RunReport): void {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.background_completed',
      meta: { sessionName },
      severity: 'info'
    })
  });
}

/** Reports that a run failed. Used by the claude, cursor, codex and opencode provider runtimes. */
export function notifyRunFailed({ userId, provider, sessionId = null, error, sessionName = null }: RunReport & { error?: unknown }): void {
  const errorMessage = normalizeErrorMessage(error);

  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'error',
      code: 'run.failed',
      meta: { error: errorMessage, sessionName },
      severity: 'error',
      dedupeKey: `${provider}:run:error:${sessionId || 'none'}:${errorMessage}`
    })
  });
}
