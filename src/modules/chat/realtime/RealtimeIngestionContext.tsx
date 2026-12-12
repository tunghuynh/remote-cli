import { createContext, useContext } from 'react';

import type { PendingPermissionRequest } from '@/shared/types';
import {
  useIngestionPendingPermissions,
  useIngestionPendingPermissionTotal,
  type RealtimeIngestion,
} from '@/modules/chat/realtime/useRealtimeIngestion';

const EMPTY: PendingPermissionRequest[] = [];
const noopSubscribe = () => () => {};

/**
 * The workspace's realtime ingestion core, provided where it is mounted
 * (WorkspaceMain) so every chat view uses the same one without a new prop.
 */
export const RealtimeIngestionContext = createContext<RealtimeIngestion | null>(null);

export function useOptionalRealtimeIngestion(): RealtimeIngestion | null {
  return useContext(RealtimeIngestionContext);
}

const emptyIngestion = {
  subscribePendingPermissions: noopSubscribe,
  getPendingPermissions: () => EMPTY,
  getPendingPermissionTotal: () => 0,
} as unknown as RealtimeIngestion;

/** The pending permission prompts of one session; empty outside the provider. */
export function usePendingPermissions(sessionId: string | null | undefined): PendingPermissionRequest[] {
  return useIngestionPendingPermissions(useOptionalRealtimeIngestion() ?? emptyIngestion, sessionId);
}

/** How many permission prompts wait across all sessions; 0 outside the provider. */
export function usePendingPermissionTotal(): number {
  return useIngestionPendingPermissionTotal(useOptionalRealtimeIngestion() ?? emptyIngestion);
}
