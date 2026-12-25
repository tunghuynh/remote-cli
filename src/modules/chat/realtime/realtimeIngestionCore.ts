import type {
  GetSessionActivity,
  LLMProvider,
  MarkSessionBackground,
  MarkSessionIdle,
  MarkSessionProcessing,
  NormalizedMessage,
  PendingPermissionRequest,
  ServerEvent,
} from '@/shared/types';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { reportInjectResult } from '@/modules/chat/utils/midTurnInject';
import { showCompletionTitleIndicator } from '@/modules/chat/utils/pageTitleNotification';
import {
  collectRunningBackgroundTasks,
  listRunningBackgroundLaunches,
  readBackgroundTaskId,
  readBackgroundTaskStatus,
} from '@/modules/chat/utils/backgroundTasks';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { recordExpiredPermission } from '@/shared/transport/expired-permissions';
import { isTargetMode } from '@/shared/transport/target-context';
import { playChatCompletionSound, playNotificationSound } from '@/shared/utils';

/** What the core needs from the app. Read on every frame, so it can change between renders. */
export type RealtimeIngestionDeps = {
  sessionStore: SessionStore;
  onSessionProcessing?: MarkSessionProcessing;
  onSessionIdle?: MarkSessionIdle;
  /** Reports the tasks a session still runs once its turn ends, so it reads as background work rather than idle. */
  onSessionBackground?: MarkSessionBackground;
  getSessionActivity?: GetSessionActivity;
};

export type RealtimeFrameListener = (event: ServerEvent) => void;

/** The session a view shows right now (null for a new chat). Read when the core needs to know what is on screen. */
export type ViewSessionReader = () => string | null;

const STREAM_FLUSH_MS = 100;
const EMPTY_PENDING: PendingPermissionRequest[] = [];

const isActionablePermissionRequest = (request: { toolName?: unknown } | null | undefined): boolean =>
  request?.toolName !== 'ExitPlanMode' && request?.toolName !== 'exit_plan_mode';

const hasActionablePermissionRequests = (requests: Array<{ toolName?: unknown }> | null | undefined): boolean =>
  Array.isArray(requests) && requests.some((request) => isActionablePermissionRequest(request));

type StreamBuffer = { text: string; timer: ReturnType<typeof setTimeout> | null; provider: LLMProvider };

/**
 * The one place that turns websocket frames into shared state: the session
 * store, the per-session stream buffers, the processing map, the sounds, the
 * `chat.subscribe` bookkeeping and the pending permission prompts of every
 * session. Exactly one core runs per workspace, however many chat views are
 * mounted, so a frame is stored once and a sound plays once.
 *
 * Chat views do not subscribe to the socket themselves. They subscribe here
 * (`subscribe`), and their listeners run after the core has handled the frame,
 * so a view always sees the store already updated.
 */
export class RealtimeIngestionCore {
  /** Highest live `seq` seen per session; `chat.subscribe` sends it as `lastSeq` so the server replays only what was missed. */
  readonly lastSeqRef = { current: new Map<string, number>() };

  /** When each session's `chat.subscribe` was last sent; an idle ack older than a later local request is stale. */
  readonly statusCheckSentAtRef = { current: new Map<string, number>() };

  private readonly getDeps: () => RealtimeIngestionDeps;
  private readonly views = new Map<RealtimeFrameListener, ViewSessionReader | undefined>();
  private readonly streams = new Map<string, StreamBuffer>();
  private pending = new Map<string, PendingPermissionRequest[]>();
  private pendingTotal = 0;
  private readonly pendingListeners = new Set<() => void>();
  /** The session of the focused chat view; frames without a session id belong to it. */
  private focusedViewSessionId: string | null = null;

  constructor(getDeps: () => RealtimeIngestionDeps) {
    this.getDeps = getDeps;
  }

  /* ----------------------------- views ------------------------------ */

  /**
   * Adds a view listener; it runs after the core has handled each frame.
   * `getViewSessionId` tells the core which session that view shows.
   */
  readonly subscribe = (listener: RealtimeFrameListener, getViewSessionId?: ViewSessionReader): (() => void) => {
    this.views.set(listener, getViewSessionId);
    return () => {
      this.views.delete(listener);
    };
  };

  private viewedSessionIds(): Set<string> {
    const ids = new Set<string>();
    for (const read of this.views.values()) {
      const id = read?.();
      if (id) ids.add(id);
    }
    if (this.focusedViewSessionId) ids.add(this.focusedViewSessionId);
    return ids;
  }

  readonly setFocusedViewSessionId = (sessionId: string | null): void => {
    this.focusedViewSessionId = sessionId;
  };

  readonly getFocusedViewSessionId = (): string | null => this.focusedViewSessionId;

  /* ----------------------- pending permissions ---------------------- */

  /** The same array instance until that session's prompts change, as useSyncExternalStore requires. */
  readonly getPendingPermissions = (sessionId: string | null | undefined): PendingPermissionRequest[] =>
    (sessionId ? this.pending.get(sessionId) : undefined) ?? EMPTY_PENDING;

  readonly getPendingPermissionTotal = (): number => this.pendingTotal;

  readonly subscribePendingPermissions = (listener: () => void): (() => void) => {
    this.pendingListeners.add(listener);
    return () => {
      this.pendingListeners.delete(listener);
    };
  };

  readonly updatePendingPermissions = (
    sessionId: string | null | undefined,
    update: PendingPermissionRequest[] | ((previous: PendingPermissionRequest[]) => PendingPermissionRequest[]),
  ): void => {
    if (!sessionId) {
      return;
    }
    const previous = this.getPendingPermissions(sessionId);
    const next = typeof update === 'function' ? update(previous) : update;
    if (next === previous || (next.length === 0 && previous.length === 0)) {
      return;
    }
    const map = new Map(this.pending);
    if (next.length === 0) {
      map.delete(sessionId);
    } else {
      map.set(sessionId, next);
    }
    this.pending = map;
    this.pendingTotal = [...map.values()].reduce((sum, list) => sum + list.length, 0);
    this.pendingListeners.forEach((listener) => listener());
  };

  /* ----------------------------- lifecycle -------------------------- */

  readonly dispose = (): void => {
    for (const buffer of this.streams.values()) {
      if (buffer.timer) clearTimeout(buffer.timer);
    }
    this.streams.clear();
  };

  /* ------------------------------ frames ---------------------------- */

  readonly handle = (msg: ServerEvent): void => {
    // Each step is isolated, as WebSocketContext isolates its listeners: one
    // failing view must not keep the frame from the others.
    try {
      this.ingest(msg);
    } catch (error) {
      console.error('Realtime ingestion error:', error);
    }
    for (const view of [...this.views.keys()]) {
      try {
        view(msg);
      } catch (error) {
        console.error('Realtime view listener error:', error);
      }
    }
  };

  /** Drops a session's stream buffer without publishing it. */
  private resetStream(sid: string): void {
    const buffer = this.streams.get(sid);
    if (buffer?.timer) clearTimeout(buffer.timer);
    this.streams.delete(sid);
  }

  private providerOf(msg: ServerEvent): LLMProvider {
    return typeof msg.provider === 'string' && msg.provider ? (msg.provider as LLMProvider) : readSelectedProvider();
  }

  private reportRemainingBackgroundWork(sid: string): void {
    const { sessionStore, onSessionBackground } = this.getDeps();
    onSessionBackground?.(sid, collectRunningBackgroundTasks(normalizedToChatMessages(sessionStore.getMessages(sid))));
  }

  private flushStream(sid: string, finalize: boolean): void {
    const { sessionStore } = this.getDeps();
    const buffer = this.streams.get(sid);
    if (buffer?.timer) {
      clearTimeout(buffer.timer);
      buffer.timer = null;
    }
    if (buffer?.text) {
      sessionStore.updateStreaming(sid, buffer.text, buffer.provider);
    }
    if (finalize) {
      if (buffer?.text) {
        sessionStore.finalizeStreaming(sid);
      }
      this.streams.delete(sid);
    }
  }

  private ingest(msg: ServerEvent): void {
    if (!msg.kind || msg.kind === 'websocket_connected') {
      return;
    }

    if (msg.kind === 'websocket_reconnected') {
      // The new connection follows only the sessions the views re-subscribe,
      // and their acks bring back those sessions' prompts. A prompt of a
      // session nobody shows would otherwise never hear its resolution and
      // keep the pending count up.
      const viewed = this.viewedSessionIds();
      for (const sessionId of [...this.pending.keys()]) {
        if (!viewed.has(sessionId)) this.updatePendingPermissions(sessionId, EMPTY_PENDING);
      }
      return;
    }

    const deps = this.getDeps();
    const { sessionStore, onSessionProcessing, onSessionIdle, getSessionActivity } = deps;
    const sid = (typeof msg.sessionId === 'string' && msg.sessionId) || this.focusedViewSessionId;

    // Record replay progress for every sequenced live event.
    if (sid && typeof msg.seq === 'number') {
      const known = this.lastSeqRef.current.get(sid) ?? 0;
      if (msg.seq > known) {
        this.lastSeqRef.current.set(sid, msg.seq);
      }
    }

    switch (msg.kind) {
      case 'history_truncated': {
        // An already-sent message was replaced. Every client watching this
        // session drops the superseded turns before the replacement streams
        // in, so a second tab does not end up showing the question twice.
        if (sid && typeof msg.anchorId === 'string') {
          sessionStore.truncateAt(sid, msg.anchorId);
        }
        return;
      }

      case 'chat_subscribed': {
        // Ack for chat.subscribe: authoritative processing state plus any
        // pending tool-permission prompts for the run.
        if (!sid) return;

        if (msg.isProcessing) {
          onSessionProcessing?.(sid);
        } else {
          // No run is in flight, so nothing is streaming: a partial reply left
          // over from a run whose end this client missed must not be glued
          // onto the next one. A stale ack (a run started after the subscribe)
          // says nothing about that run's stream.
          const sentAt = this.statusCheckSentAtRef.current.get(sid);
          const activity = getSessionActivity?.(sid);
          const isStaleAck = Boolean(
            activity && !activity.background && sentAt !== undefined && activity.startedAt >= sentAt,
          );
          if (!isStaleAck) {
            this.resetStream(sid);
          }
          // Idle ack: ignore it if a newer request started after the
          // subscribe was sent — the ack describes the older state.
          onSessionIdle?.(sid, { ifStartedBefore: this.statusCheckSentAtRef.current.get(sid) });
        }

        if (Array.isArray(msg.pendingPermissions)) {
          const next = msg.pendingPermissions as PendingPermissionRequest[];
          const hadActionable = hasActionablePermissionRequests(this.getPendingPermissions(sid));
          this.updatePendingPermissions(sid, next);
          if (hasActionablePermissionRequests(next) && !hadActionable) {
            void playNotificationSound();
          }
        }
        return;
      }

      case 'inject_accepted':
        // The running turn took the message a composer sent with chat.inject.
        if (typeof msg.clientMessageId === 'string') {
          reportInjectResult({ clientMessageId: msg.clientMessageId, accepted: true });
        }
        return;

      case 'protocol_error': {
        // The turn could not take a mid-turn message: not a failure of the run, so no error row and no idling —
        // the composer queues the message for the next turn.
        if (msg.code === 'INJECT_REFUSED') {
          if (typeof msg.clientMessageId === 'string') {
            reportInjectResult({ clientMessageId: msg.clientMessageId, accepted: false });
          }
          return;
        }
        console.error('[Chat] Protocol error:', msg.code, msg.error);
        // The ✕ on a task whose end never reached this client (its process
        // went away, say): settle its card and chip instead of reporting a
        // failure the user can do nothing about.
        if (sid && msg.code === 'NO_SUCH_TASK' && typeof msg.taskId === 'string') {
          const rows = normalizedToChatMessages(sessionStore.getMessages(sid))
            .filter((message) => readBackgroundTaskId(message) === msg.taskId);
          // A resumed agent can name the task on more than one running row.
          const launches = listRunningBackgroundLaunches(rows);
          for (const launch of launches) {
            this.handle({
              kind: 'task_status',
              event: 'updated',
              id: `task_gone_${launch.toolId}`,
              sessionId: sid,
              provider: this.providerOf(msg),
              timestamp: new Date().toISOString(),
              taskId: msg.taskId,
              toolUseId: launch.toolId,
              status: 'stopped',
            });
          }
          if (launches.length > 0) {
            return;
          }
          // Its end arrived before the refusal: the card has settled already.
          if (rows.some((message) => {
            const status = readBackgroundTaskStatus(message);
            return status !== undefined && status !== 'running';
          })) {
            return;
          }
        }
        if (sid) {
          // Surface the failure in the conversation and stop the spinner —
          // the run never started (or was rejected), so no `complete` follows.
          // A refused stop request is not about the run: the task had
          // already settled, and idling here would drop a response in
          // flight on that session.
          if (msg.code !== 'NO_SUCH_TASK' && msg.code !== 'TASK_ID_REQUIRED') {
            onSessionIdle?.(sid);
          }
          sessionStore.appendRealtime(sid, {
            id: `protocol_error_${Date.now()}`,
            sessionId: sid,
            timestamp: new Date().toISOString(),
            provider: this.providerOf(msg),
            kind: 'error',
            content: String(msg.error || 'Request failed'),
          } as NormalizedMessage);
        }
        return;
      }

      // Sidebar/global events — owned by useProjectsState.
      case 'session_upserted':
      case 'loading_progress':
      // Owned by useScheduledMessages, which reads the composer banner's
      // list again. Not a transcript row.
      case 'scheduled_messages_changed':
        return;

      default:
        break;
    }

    // --- Streaming: buffer per session, publish every 100 ms ---
    if (msg.kind === 'stream_delta') {
      const text = (msg.content as string) || '';
      if (!text || !sid) return;
      const buffer = this.streams.get(sid) ?? { text: '', timer: null, provider: this.providerOf(msg) };
      this.streams.set(sid, buffer);
      buffer.text += text;
      if (!buffer.timer) {
        buffer.timer = setTimeout(() => {
          buffer.timer = null;
          if (this.streams.get(sid) === buffer) {
            this.getDeps().sessionStore.updateStreaming(sid, buffer.text, buffer.provider);
          }
        }, STREAM_FLUSH_MS);
      }
      return;
    }

    if (msg.kind === 'stream_end') {
      if (sid) {
        this.flushStream(sid, false);
        sessionStore.finalizeStreaming(sid);
        this.streams.delete(sid);
      }
      return;
    }

    // --- All other messages: route to store ---
    const shouldPersist =
      msg.kind !== 'complete'
      && msg.kind !== 'status'
      && msg.kind !== 'permission_request'
      && msg.kind !== 'permission_resolved'
      && msg.kind !== 'permission_cancelled';

    if (sid && shouldPersist) {
      sessionStore.appendRealtime(sid, msg as unknown as NormalizedMessage);
    }

    switch (msg.kind) {
      case 'complete': {
        if (sid) {
          this.flushStream(sid, true);
        }

        // `complete` is the unified terminal event — every provider run ends
        // with exactly one, regardless of success, failure, or abort. A turn
        // that ended with tasks still running leaves the session as
        // background work — the CLI is held open for them — and any other
        // leaves it idle. An abort releases the CLI and takes that work down
        // with it.
        if (sid && !msg.aborted) {
          this.reportRemainingBackgroundWork(sid);
        } else {
          onSessionIdle?.(sid);
        }
        this.updatePendingPermissions(sid, EMPTY_PENDING);

        // Celebrate only successful runs (failed runs end with success: false).
        if (!msg.aborted && msg.success !== false) {
          showCompletionTitleIndicator();
          void playChatCompletionSound();
        }
        return;
      }

      // 'error' is an informational message row, not a terminal event —
      // providers emit it for mid-run stderr output too. Run teardown is
      // always signalled by the unified 'complete' that follows.

      case 'permission_request': {
        if (!msg.requestId) return;
        if (isActionablePermissionRequest({ toolName: msg.toolName })) {
          void playNotificationSound();
        }
        if (sid) {
          this.updatePendingPermissions(sid, (previous) => (
            previous.some((request) => request.requestId === msg.requestId)
              ? previous
              : [...previous, {
                requestId: msg.requestId as string,
                toolName: (msg.toolName as string) || 'UnknownTool',
                input: msg.input,
                context: msg.context,
                sessionId: sid,
                receivedAt: new Date(),
              }]
          ));
          onSessionProcessing?.(sid);
        }
        return;
      }

      // `permission_resolved` arrives when any client answers the prompt: it
      // retracts a replayed `permission_request` after a mid-run refresh and
      // clears the prompt in other tabs watching the same run.
      case 'permission_resolved':
      case 'permission_cancelled': {
        if (!msg.requestId || !sid) return;
        const previous = this.getPendingPermissions(sid);
        // In a Remote tab a card that lapsed while disconnected would just
        // vanish; leave a visible "expired" notice (FR-31).
        // Only for a session on screen: the notice has no session of its own and
        // shows in whichever composer is mounted.
        if (msg.kind === 'permission_cancelled' && isTargetMode() && this.viewedSessionIds().has(sid)) {
          const lapsed = previous.find((request) => request.requestId === msg.requestId);
          if (lapsed) {
            recordExpiredPermission({ requestId: lapsed.requestId, toolName: lapsed.toolName });
          }
        }
        this.updatePendingPermissions(sid, previous.filter((request) => request.requestId !== msg.requestId));
        return;
      }

      case 'status': {
        // A token budget is the view's business (its context counter).
        const isTokenBudget = msg.text === 'token_budget' && Boolean(msg.tokenBudget);
        if (!isTokenBudget && msg.text && sid) {
          onSessionProcessing?.(sid, {
            statusText: msg.text as string,
            canInterrupt: msg.canInterrupt !== false,
          });
        }
        return;
      }

      case 'task_status': {
        // A task's notification, or the patch that killed it, can leave a
        // session that was only doing background work with nothing left
        // to do. A turn in flight is left alone: its `complete` reports.
        if (
          sid
          && (msg.event === 'notification' || msg.event === 'updated')
          && getSessionActivity?.(sid)?.background
        ) {
          this.reportRemainingBackgroundWork(sid);
        }
        return;
      }

      // text, tool_use, tool_result, thinking, task_notification
      // → already routed to store above
      default:
        return;
    }
  }
}
