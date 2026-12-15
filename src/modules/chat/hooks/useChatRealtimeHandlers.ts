import { useEffect, useLayoutEffect, useRef } from 'react';

import type { ProjectSession, ServerEvent } from '@/shared/types';
import type { RealtimeIngestion } from '@/modules/chat/realtime/useRealtimeIngestion';

type UseChatRealtimeHandlersArgs = {
  /** The workspace's ingestion core: it stores every frame before this view sees it. */
  ingestion: RealtimeIngestion;
  isActive: boolean;
  /**
   * The focused view owns frames that carry no session id, and the core files
   * them under its session. Default true (a single chat view).
   */
  isFocusedView?: boolean;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  setTokenBudget: (budget: Record<string, unknown> | null) => void;
  onWebSocketReconnect?: () => void;
  requestLatestMessages: (sessionId: string, allowNetwork?: boolean) => Promise<void>;
};

/* ------------------------------------------------------------------ */
/*  Hook                                                              */
/* ------------------------------------------------------------------ */

/**
 * The view side of realtime: what one chat view does for its own session
 * after the ingestion core has already stored the frame — sync the persisted
 * tail when a turn ends or a task settles, show the context budget, and
 * re-subscribe after a reconnect.
 *
 * Store writes, stream buffering, the processing map, sounds and pending
 * permission prompts live in the core (`RealtimeIngestionCore`), which runs
 * once per workspace however many views are mounted.
 */
export function useChatRealtimeHandlers({
  ingestion,
  isActive,
  isFocusedView = true,
  selectedSession,
  currentSessionId,
  setTokenBudget,
  onWebSocketReconnect,
  requestLatestMessages,
}: UseChatRealtimeHandlersArgs) {
  // Session switches can send `chat.subscribe` before this effect has a chance
  // to rebind its listener. Read the visible session id from a ref so a fast
  // frame is matched against the current view, not the previous render's
  // closed-over selection.
  const viewSessionId = selectedSession?.id || currentSessionId || null;
  const activeViewSessionIdRef = useRef<string | null>(viewSessionId);
  activeViewSessionIdRef.current = viewSessionId;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const isFocusedViewRef = useRef(isFocusedView);
  isFocusedViewRef.current = isFocusedView;

  // Layout effect: it runs before the passive effect that sends this view's
  // `chat.subscribe`, so the core already files a session-less reply under it.
  useLayoutEffect(() => {
    if (isFocusedView) {
      ingestion.setFocusedViewSessionId(viewSessionId);
    }
  }, [ingestion, isFocusedView, viewSessionId]);

  useEffect(() => () => {
    if (isFocusedViewRef.current && ingestion.getFocusedViewSessionId() === activeViewSessionIdRef.current) {
      ingestion.setFocusedViewSessionId(null);
    }
  }, [ingestion]);

  useEffect(() => {
    const handleEvent = (msg: ServerEvent) => {
      if (!msg.kind || msg.kind === 'websocket_connected') {
        return;
      }

      // Every view re-subscribes its own session after a reconnect.
      if (msg.kind === 'websocket_reconnected') {
        onWebSocketReconnect?.();
        return;
      }

      const ownSessionId = activeViewSessionIdRef.current;
      const frameSessionId = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : null;
      // Frames of other sessions are not this view's business; a frame with no
      // session id belongs to the focused view.
      if (frameSessionId ? frameSessionId !== ownSessionId : !isFocusedViewRef.current) {
        return;
      }
      const sid = frameSessionId ?? ownSessionId;

      switch (msg.kind) {
        case 'complete': {
          // The session id is stable for the whole conversation (allocated
          // before the first send), so the only follow-up is syncing the
          // viewed conversation with the now-persisted transcript.
          if (sid && !msg.aborted) {
            void requestLatestMessages(sid, isActiveRef.current);
          }
          break;
        }

        case 'status': {
          // The counter shows the viewed session's context; budgets from
          // other concurrently running sessions never reach this view.
          if (msg.text === 'token_budget' && msg.tokenBudget) {
            setTokenBudget(msg.tokenBudget as Record<string, unknown>);
          }
          break;
        }

        case 'task_status': {
          // The notification carries only a summary; the task's actual result
          // is folded onto its card by the history reader, so a card that
          // just settled live shows it only after a sync — the same sync a
          // turn's `complete` triggers. Without it the result waited for a
          // manual reload.
          if (sid && msg.event === 'notification') {
            void requestLatestMessages(sid, isActiveRef.current);
          }
          break;
        }

        default:
          break;
      }
    };

    return ingestion.subscribe(handleEvent, () => activeViewSessionIdRef.current);
  }, [ingestion, onWebSocketReconnect, requestLatestMessages, setTokenBudget]);
}
