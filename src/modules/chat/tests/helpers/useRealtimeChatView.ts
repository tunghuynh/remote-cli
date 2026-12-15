import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { useRealtimeIngestion } from '@/modules/chat/realtime/useRealtimeIngestion';
import type {
  GetSessionActivity,
  LLMProvider,
  MarkSessionBackground,
  MarkSessionIdle,
  MarkSessionProcessing,
  PendingPermissionRequest,
  ProjectSession,
  ServerEvent,
} from '@/shared/types';

type RealtimeChatViewArgs = {
  isActive: boolean;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  /** Ignored: rows take the frame's provider. */
  provider?: LLMProvider;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  setTokenBudget: (budget: Record<string, unknown> | null) => void;
  /** Ignored (the core keeps prompts); accepted so older call sites compile. */
  pendingPermissionRequests?: PendingPermissionRequest[];
  /** Receives the viewed session's pending prompts each time they change. */
  setPendingPermissionRequests?: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  /**
   * Ignored: the core owns the stream buffers and the `lastSeq` /
   * subscribe-time maps (read them from the returned core). Accepted so older
   * call sites compile.
   */
  streamTimerRef?: MutableRefObject<number | null>;
  accumulatedStreamRef?: MutableRefObject<string>;
  lastSeqRef?: MutableRefObject<Map<string, number>>;
  statusCheckSentAtRef?: MutableRefObject<Map<string, number>>;
  onSessionProcessing?: MarkSessionProcessing;
  onSessionIdle?: MarkSessionIdle;
  onSessionBackground?: MarkSessionBackground;
  getSessionActivity?: GetSessionActivity;
  onWebSocketReconnect?: () => void;
  requestLatestMessages: (sessionId: string, allowNetwork?: boolean) => Promise<void>;
  sessionStore: SessionStore;
};

/**
 * Test harness: one ingestion core plus one chat view, taking the arguments a
 * single ChatInterface hands them. The viewed session's pending prompts are
 * reported synchronously through `setPendingPermissionRequests`, so a test can
 * read them right after dispatching a frame.
 */
export function useRealtimeChatView(args: RealtimeChatViewArgs) {
  const ingestion = useRealtimeIngestion({
    subscribe: args.subscribe,
    sessionStore: args.sessionStore,
    onSessionProcessing: args.onSessionProcessing,
    onSessionIdle: args.onSessionIdle,
    onSessionBackground: args.onSessionBackground,
    getSessionActivity: args.getSessionActivity,
  });

  const viewSessionId = args.selectedSession?.id || args.currentSessionId || null;
  const setPendingRef = useRef(args.setPendingPermissionRequests);
  setPendingRef.current = args.setPendingPermissionRequests;
  useEffect(() => {
    let last = ingestion.getPendingPermissions(viewSessionId);
    return ingestion.subscribePendingPermissions(() => {
      const next = ingestion.getPendingPermissions(viewSessionId);
      if (next !== last) {
        last = next;
        setPendingRef.current?.(next);
      }
    });
  }, [ingestion, viewSessionId]);

  useChatRealtimeHandlers({
    ingestion,
    isActive: args.isActive,
    selectedSession: args.selectedSession,
    currentSessionId: args.currentSessionId,
    setTokenBudget: args.setTokenBudget,
    onWebSocketReconnect: args.onWebSocketReconnect,
    requestLatestMessages: args.requestLatestMessages,
  });

  return ingestion;
}
