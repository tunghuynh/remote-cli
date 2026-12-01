import { useCallback, useEffect } from 'react';

import { usePaletteOpsRegister } from '@/modules/command-palette';
import { api } from '@/shared/api';
import {
  NOTIFICATION_TOKEN_EVENT,
  clearPendingNotificationToken,
  dismissSessionNotifications,
  readPendingNotificationToken,
} from '@/shared/notificationDeepLink';
import { writeSelectedProvider } from '@/shared/selectedProvider';
import { useProjectEffectsState } from '@/modules/project-workspace/context/ProjectsStateContext';
import type { LLMProvider, ProjectWorkspaceShellProps } from '@/shared/types';

/** Headless controller rendered by ProjectWorkspaceShell to register palette operations and handle service-worker navigation messages. */
export default function ProjectEffects({
  navigate,
}: Pick<ProjectWorkspaceShellProps, 'navigate'>) {
  const {
    openSettings,
    refreshProjectsSilently,
    setActiveTab,
    setSidebarOpen,
    openNewChat,
  } = useProjectEffectsState();

  usePaletteOpsRegister({
    openSettings,
    refreshProjects: refreshProjectsSilently,
    openNewChat,
  });

  // One way into a session for every notification route (older service worker message,
  // resolved token), so each applies the same side effects.
  const openSession = useCallback((sessionId: string | null, provider: string | null) => {
    if (provider && provider.trim()) {
      writeSelectedProvider(provider as LLMProvider);
    }

    setActiveTab('chat');
    setSidebarOpen(false);
    void refreshProjectsSilently();
    navigate(sessionId ? `/session/${sessionId}` : '/');
  }, [navigate, refreshProjectsSilently, setActiveTab, setSidebarOpen]);

  // Message from a service worker that still sends the session id (before tokens).
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return undefined;
    }

    const handleServiceWorkerMessage = (event: MessageEvent) => {
      const message = event.data;
      if (!message || message.type !== 'notification:navigate') {
        return;
      }

      openSession(
        typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : null,
        typeof message.provider === 'string' ? message.provider : null,
      );
    };

    navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);

    return () => {
      navigator.serviceWorker.removeEventListener('message', handleServiceWorkerMessage);
    };
  }, [openSession]);

  // A tapped notification's token, parked at the app root before login or unlock.
  // It is dropped once the server answers, kept when the answer says nothing about
  // the token itself (network failure, signed out), so a later mount tries again.
  useEffect(() => {
    let cancelled = false;
    let resolving = false;

    const resolvePendingToken = async () => {
      const token = readPendingNotificationToken();
      if (!token || resolving) {
        return;
      }

      resolving = true;
      try {
        const response = await api.notifications.resolve(token);
        if (cancelled) {
          return;
        }

        if (response.ok) {
          const resolved = await response.json();
          clearPendingNotificationToken();
          openSession(
            typeof resolved.sessionId === 'string' ? resolved.sessionId : null,
            typeof resolved.provider === 'string' ? resolved.provider : null,
          );
          void dismissSessionNotifications(resolved.sessionKey);
        } else if (response.status === 404) {
          // Expired, forged, another user's, or the session is gone: open the home page.
          clearPendingNotificationToken();
          openSession(null, null);
        }
      } catch {
        // Offline or the request failed: the token stays for the next attempt.
      } finally {
        resolving = false;
      }
    };

    void resolvePendingToken();
    const handleTokenParked = () => { void resolvePendingToken(); };
    window.addEventListener(NOTIFICATION_TOKEN_EVENT, handleTokenParked);

    return () => {
      cancelled = true;
      window.removeEventListener(NOTIFICATION_TOKEN_EVENT, handleTokenParked);
    };
  }, [openSession]);

  return null;
}
