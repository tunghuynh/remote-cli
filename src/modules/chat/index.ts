export { default as ChatInterface } from '@/modules/chat/ChatInterface';
// Used by the settings module's Models tab to show the same model library the /model command opens.
export { default as ModelLibraryPanel } from '@/modules/chat/modals/ModelLibraryPanel';
export { getClaudeSettings } from '@/modules/chat/utils/chatStorage';
export { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
export type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
// The workspace mounts one realtime ingestion core and provides it to every chat view.
export { useRealtimeIngestion } from '@/modules/chat/realtime/useRealtimeIngestion';
export type { RealtimeIngestion } from '@/modules/chat/realtime/useRealtimeIngestion';
export {
  RealtimeIngestionContext,
  usePendingPermissions,
  usePendingPermissionTotal,
} from '@/modules/chat/realtime/RealtimeIngestionContext';
export { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
export { SubagentTimeline } from '@/modules/chat/tools/SubagentTimeline';
export {
  readBackgroundTaskStatus,
  readBackgroundTaskId,
  formatTaskDuration,
} from '@/modules/chat/utils/backgroundTasks';
export {
  parseToolPayload,
  createCachedDiffCalculator,
} from '@/modules/chat/utils/messageTransforms';
export { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
