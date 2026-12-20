import { memo, useCallback, useMemo } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';

import { PaletteOpsProvider } from '@/modules/command-palette';
import { ProjectsStateProvider } from '@/modules/project-workspace/context/ProjectsStateContext';
import {
  SessionProtectionProvider,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import OpenGuardNotice from '@/modules/project-workspace/OpenGuardNotice';
import { getBootSkippedSessions } from '@/shared/openGuard';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import { useVisualViewportKeyboardOffset } from '@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset';
import { PaneLayoutProvider, usePaneLayout } from '@/modules/project-workspace/split/PaneLayoutContext';
import { SplitPaneActionsContext } from '@/shared/context/SplitPaneActionsContext';
import { selectPaneSessionIds } from '@/modules/project-workspace/split/paneLayout';
import ProjectWorkspaceShell from '@/modules/project-workspace/ProjectWorkspaceShell';
import RunningFocusBoundary from '@/modules/project-workspace/RunningFocusBoundary';

const MemoizedProjectWorkspaceRouteContent = memo(ProjectWorkspaceRouteContent);

/** This module's only public export: rendered by App for the "/" and "/session/:sessionId" routes. */
export default function ProjectWorkspaceRoute() {
  const navigate = useNavigate();
  const { sessionId } = useParams<{ sessionId?: string }>();
  // A conversation whose last open never finished is not opened from the URL
  // either; the notice below offers to open it anyway.
  if (sessionId && getBootSkippedSessions().has(sessionId)) {
    return <Navigate to="/" replace />;
  }

  return (
    <SessionProtectionProvider>
      <PaletteOpsProvider>
        <PaneLayoutProvider>
          <OpenGuardNotice onOpen={(id) => navigate(`/session/${encodeURIComponent(id)}`)} />
          <MemoizedProjectWorkspaceRouteContent />
        </PaneLayoutProvider>
      </PaletteOpsProvider>
    </SessionProtectionProvider>
  );
}

function ProjectWorkspaceRouteContent() {
  const navigate = useNavigate();
  const { sessionId } = useParams<{ sessionId?: string }>();
  const { isMobile } = useDeviceSettings({ trackPWA: false });
  const { ws, sendMessage, subscribe } = useWebSocket();
  const { isSessionProcessing } = useSessionProtectionActions();

  useVisualViewportKeyboardOffset();

  // Sessions on screen in split panes get no attention mark. One set per
  // distinct list of ids, so focus changes and column drags keep it stable.
  const { state: paneLayout, dispatch: dispatchPaneLayout, isCompact } = usePaneLayout();
  const paneSessionKey = [...selectPaneSessionIds(paneLayout)].sort().join('\n');
  const visibleSessionIds = useMemo<ReadonlySet<string>>(
    () => new Set(paneSessionKey ? paneSessionKey.split('\n') : []),
    [paneSessionKey],
  );
  const handleSessionRemoved = useCallback((removedSessionId: string) => {
    dispatchPaneLayout({ type: 'sessionRemoved', sessionId: removedSessionId });
  }, [dispatchPaneLayout]);
  const handleProjectRemoved = useCallback((projectId: string) => {
    dispatchPaneLayout({ type: 'projectRemoved', projectId });
  }, [dispatchPaneLayout]);

  // The sidebar's "Open in new pane"; withheld on a phone and in compact mode,
  // where only one pane shows and a split would be hard to leave.
  const splitPaneActions = useMemo(() => (isCompact || isMobile ? null : {
    openInNewPane: (projectId: string, paneSessionId: string) => {
      dispatchPaneLayout({ type: 'openInNewPane', projectId, sessionId: paneSessionId });
    },
  }), [dispatchPaneLayout, isCompact, isMobile]);

  // Built once per real input change: a layout change re-renders this
  // component, and the shell below must not re-render with it.
  const shell = useMemo(() => (
    <RunningFocusBoundary isMobile={isMobile} navigate={navigate}>
      <ProjectWorkspaceShell
        isMobile={isMobile}
        ws={ws}
        sendMessage={sendMessage}
        navigate={navigate}
      />
    </RunningFocusBoundary>
  ), [isMobile, navigate, sendMessage, ws]);

  return (
    <ProjectsStateProvider
      sessionId={sessionId}
      navigate={navigate}
      subscribe={subscribe}
      isMobile={isMobile}
      isSessionProcessing={isSessionProcessing}
      visibleSessionIds={visibleSessionIds}
      onSessionRemoved={handleSessionRemoved}
      onProjectRemoved={handleProjectRemoved}
    >
      <SplitPaneActionsContext.Provider value={splitPaneActions}>
        {shell}
      </SplitPaneActionsContext.Provider>
    </ProjectsStateProvider>
  );
}
