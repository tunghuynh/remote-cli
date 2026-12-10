import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import type { PendingPermissionRequest, ServerEvent } from '@/shared/types';
import { reportPendingCount } from '@/shared/transport/tab-channel';
import {
  RealtimeIngestionCore,
  type RealtimeIngestionDeps,
} from '@/modules/chat/realtime/realtimeIngestionCore';

export type RealtimeIngestion = RealtimeIngestionCore;

type UseRealtimeIngestionArgs = RealtimeIngestionDeps & {
  /** The websocket event stream. */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  /** false = keep the core idle (no socket subscription, no pending-count report). Default true. */
  enabled?: boolean;
};

/**
 * Mounts the realtime ingestion core: one per workspace. Returns a stable
 * object that chat views subscribe to instead of the socket.
 */
export function useRealtimeIngestion({
  subscribe,
  enabled = true,
  ...deps
}: UseRealtimeIngestionArgs): RealtimeIngestion {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const [core] = useState(() => new RealtimeIngestionCore(() => depsRef.current));

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    return subscribe(core.handle);
  }, [core, enabled, subscribe]);

  // A Remote tab tells the Controller page how many cards wait here, across
  // every session this tab follows, so the tab strip can badge it; a no-op in
  // Local mode (no parent link).
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    reportPendingCount(core.getPendingPermissionTotal());
    return core.subscribePendingPermissions(() => {
      reportPendingCount(core.getPendingPermissionTotal());
    });
  }, [core, enabled]);

  useEffect(() => () => core.dispose(), [core]);

  return core;
}

/** The pending permission prompts of one session, from the given core. */
export function useIngestionPendingPermissions(
  ingestion: RealtimeIngestion,
  sessionId: string | null | undefined,
): PendingPermissionRequest[] {
  return useSyncExternalStore(
    ingestion.subscribePendingPermissions,
    () => ingestion.getPendingPermissions(sessionId),
    () => ingestion.getPendingPermissions(sessionId),
  );
}

/** How many permission prompts wait across all sessions of the given core. */
export function useIngestionPendingPermissionTotal(ingestion: RealtimeIngestion): number {
  return useSyncExternalStore(
    ingestion.subscribePendingPermissions,
    ingestion.getPendingPermissionTotal,
    ingestion.getPendingPermissionTotal,
  );
}
