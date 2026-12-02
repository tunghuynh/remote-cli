import { useCallback, useEffect, useRef } from 'react';

import { usePaletteOpsRegister } from '@/modules/command-palette';
import { api } from '@/shared/api';
import { NOTIFICATION_TOKEN_EVENT } from '@/shared/constants';
import {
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
    navigate(sessionId ? `/session/${encodeURIComponent(sessionId)}` : '/');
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

  // The token effect must not restart whenever the router hands out a new navigate,
  // so it reads the latest openSession through a ref.
  const openSessionRef = useRef(openSession);
  useEffect(() => {
    openSessionRef.current = openSession;
  });

  // A tapped notification's token, parked at the app root before login or unlock.
  // It is dropped once the server answers (or the answer cannot be read), kept when
  // the answer says nothing about the token itself (network failure, signed out), so
  // a later mount tries again.
  useEffect(() => {
    let cancelled = false;
    let resolving = false;

    const dropToken = (token: string) => {
      // A second tap may have parked a newer token while this one was resolving.
      if (readPendingNotificationToken() === token) {
        clearPendingNotificationToken();
      }
    };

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
          let resolved: { sessionId?: unknown; provider?: unknown; sessionKey?: unknown } | null = null;
          try {
            resolved = await response.json();
          } catch {
            // An HTML body from a proxy: the token cannot be used, go home below.
          }
          dropToken(token);
          openSessionRef.current(
            typeof resolved?.sessionId === 'string' ? resolved.sessionId : null,
            typeof resolved?.provider === 'string' ? resolved.provider : null,
          );
          void dismissSessionNotifications(resolved?.sessionKey);
        } else if (response.status === 404) {
          // Expired, forged, another user's, or the session is gone: open the home page.
          dropToken(token);
          openSessionRef.current(null, null);
        }
      } catch {
        // Offline or the request failed: the token stays for the next attempt.
      } finally {
        resolving = false;
        // A different token was parked while this one was in flight.
        const next = readPendingNotificationToken();
        if (!cancelled && next && next !== token) {
          void resolvePendingToken();
        }
      }
    };

    void resolvePendingToken();
    const handleTokenParked = () => { void resolvePendingToken(); };
    window.addEventListener(NOTIFICATION_TOKEN_EVENT, handleTokenParked);

    return () => {
      cancelled = true;
      window.removeEventListener(NOTIFICATION_TOKEN_EVENT, handleTokenParked);
    };
  }, []);

  return null;
}
