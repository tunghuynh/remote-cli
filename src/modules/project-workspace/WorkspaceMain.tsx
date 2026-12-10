import React, { useCallback, useEffect, type Dispatch, type SetStateAction, useState } from 'react';

import { RunningMonitorPane, useRunningMainPane } from '@/modules/agent-monitor';
import {
  RealtimeIngestionContext,
  useRealtimeIngestion,
  useSessionStore,
} from '@/modules/chat';
import { FileTree } from '@/modules/file-tree';
import { StandaloneShell } from '@/modules/standalone-shell';
import { GitPanel } from '@/modules/git-panel';
import { PluginTabContent } from '@/modules/plugins';
import { BrowserUsePanel, useBrowserUseEnabled } from '@/modules/browser-use';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { TaskMasterPanel, useTaskMasterProjectSync, useTasksSettings } from '@/modules/task-master';
import type { AppTab, DirectoryRevealRequest, Project, ProjectSession, SessionEstablishedContext, SessionNavigationOptions, SettingsMainTab } from '@/shared/types';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { useSessionProtectionActions } from '@/shared/context/SessionProtectionContext';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useFileOpenResolver } from '@/modules/project-workspace/hooks/useFileOpenResolver';
import { EditorSidebar, useEditorSidebar } from '@/modules/code-editor';
import WorkspaceHeader from '@/modules/project-workspace/WorkspaceHeader';
import WorkspaceStateView from '@/modules/project-workspace/WorkspaceStateView';
import { AgentActivityPanel } from '@/modules/project-workspace/agents/AgentActivityPanel';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import SplitChatArea from '@/modules/project-workspace/split/SplitChatArea';
import LayoutSwitcher from '@/modules/project-workspace/split/LayoutSwitcher';
import { usePaneLayout } from '@/modules/project-workspace/split/PaneLayoutContext';

type WorkspaceMainProps = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  isMobile: boolean;
  onMenuClick: () => void;
  isLoading: boolean;
  onNavigateToSession: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings: (tab?: SettingsMainTab) => void;
  externalMessageUpdate: number;
  newSessionTrigger: number;
  /** Switches the app to another project — used by the git panel's Worktrees view. */
  onProjectSelect: (project: Project) => void;
  /** Silently re-syncs the sidebar project list after worktree projects change. */
  onProjectsRefresh: () => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. Used by the header's inline rename. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

/** Rendered by ProjectMainRegion to show the selected project's active tab: chat, files, shell, git, tasks, browser or a plugin. */
function WorkspaceMain({
  selectedProject,
  selectedSession,
  activeTab,
  setActiveTab,
  ws,
  sendMessage,
  isMobile,
  onMenuClick,
  isLoading,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  externalMessageUpdate,
  newSessionTrigger,
  onProjectSelect,
  onProjectsRefresh,
  onRenameSession,
}: WorkspaceMainProps) {
  const preferences = useUiPreferences();
  const { showRawParameters, showThinking, sendByCtrlEnter } = preferences;

  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const browserUseEnabled = useBrowserUseEnabled();
  const sessionStore = useSessionStore();
  // With split panes the chat area also shows when no project is selected
  // (every pane resolves its own project).
  const { state: paneLayout, isCompact } = usePaneLayout();
  const isSplit = paneLayout.preset !== 'single';
  // The one realtime ingestion core of the workspace: it stores every frame,
  // buffers streams per session, plays sounds and tracks pending prompts once,
  // however many chat views are mounted.
  const { subscribe } = useWebSocket();
  const {
    markSessionProcessing,
    markSessionIdle,
    markSessionBackground,
    getSessionActivity,
  } = useSessionProtectionActions();
  const ingestion = useRealtimeIngestion({
    // Listens while a chat view is mounted, as the per-view listener did.
    enabled: !isLoading && (Boolean(selectedProject) || isSplit),
    subscribe,
    sessionStore,
    onSessionProcessing: markSessionProcessing,
    onSessionIdle: markSessionIdle,
    onSessionBackground: markSessionBackground,
    getSessionActivity,
  });
  // While the sidebar's Running tab is on show, its overview (or the graph of the focused node) covers the route's own view.
  const runningPane = useRunningMainPane();

  useTaskMasterProjectSync(selectedProject);
  // The folder an in-chat `path/` reference asked to reveal. Held as an object
  // so that re-clicking the same folder is a new request the tree acts on.
  const [revealDirectory, setRevealDirectory] = useState<DirectoryRevealRequest | null>(null);

  const shouldShowTasksTab = Boolean(tasksEnabled && isTaskMasterInstalled);
  const shouldShowBrowserTab = browserUseEnabled;

  const {
    editingFile,
    editorWidth,
    editorExpanded,
    hasManualWidth,
    resizeHandleRef,
    handleFileOpen,
    handleCloseEditor,
    handleToggleEditorExpand,
    handleResizeStart,
    handleUnsavedChangesChange,
  } = useEditorSidebar({
    selectedProject,
    isMobile,
  });

  // Resolves bare/partial file references (e.g. links inside chat messages) to
  // real project files before opening them in the in-app editor.
  const resolvedFileOpen = useFileOpenResolver(selectedProject, handleFileOpen);

  useEffect(() => {
    if (!shouldShowTasksTab && activeTab === 'tasks') {
      setActiveTab('chat');
    }
  }, [shouldShowTasksTab, activeTab, setActiveTab]);

  useEffect(() => {
    if (!shouldShowBrowserTab && activeTab === 'browser') {
      setActiveTab('chat');
    }
  }, [shouldShowBrowserTab, activeTab, setActiveTab]);

  // Stable so React.memo(ChatInterface) can bail out: an inline arrow here made
  // every WorkspaceMain render re-render the whole chat tree, including during
  // an editor-divider drag.
  const showAllTasks = useCallback(() => {
    setActiveTab('tasks');
  }, [setActiveTab]);

  const openFile = useCallback((filePath: string) => {
    if (handleFileOpen(filePath)) {
      setActiveTab('files');
    }
  }, [handleFileOpen, setActiveTab]);

  // Opens the editor side panel in place, keeping the current tab (e.g. chat).
  const openFileInEditor = useCallback((filePath: string, line?: number | null) => {
    resolvedFileOpen(filePath, undefined, line);
  }, [resolvedFileOpen]);

  // Directories cannot be read as text: reveal them in the file tree instead.
  const openDirectory = useCallback((directoryPath: string) => {
    setActiveTab('files');
    setRevealDirectory({ path: directoryPath });
  }, [setActiveTab]);

  // Stable arguments keep usePaletteOpsRegister's effect from tearing down and
  // rewriting the whole palette registry on every render.
  usePaletteOpsRegister({ openFile, openFileInEditor, openDirectory });

  if (isLoading) {
    return <WorkspaceStateView mode="loading" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  // On a phone the pane has no header of its own to open the sidebar drawer with, so it gets the workspace's menu button.
  // The graph's focused sub-agent gets its recorded work (the inspector the Agents tab used to hold) drawn under the graph.
  const runningPaneView = runningPane
    ? (
      <RunningMonitorPane
        leading={isMobile ? <MobileMenuButton onMenuClick={onMenuClick} /> : undefined}
        renderActivity={(context) => (
          <AgentActivityPanel
            context={context}
            sessionStore={sessionStore}
            selectedProject={selectedProject}
            selectedSession={selectedSession}
            sendMessage={sendMessage}
            setActiveTab={setActiveTab}
            onFileOpen={openFileInEditor}
          />
        )}
      />
    )
    : null;

  if (!selectedProject && !isSplit) {
    return runningPaneView ?? <WorkspaceStateView mode="empty" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  // Hidden in compact mode; the saved layout stays, so a wider window brings the split back.
  const layoutSwitcher = !isMobile && !isCompact && activeTab === 'chat' ? <LayoutSwitcher /> : undefined;

  return (
    <RealtimeIngestionContext.Provider value={ingestion}>
    {runningPaneView}
    {/* The workspace stays mounted behind the pane (hidden, not unmounted), so a chat keeps its state while the overview is up. */}
    <div className={`flex h-full flex-col ${runningPane ? 'hidden' : ''}`}>
      {selectedProject ? (
        <WorkspaceHeader
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          selectedProject={selectedProject}
          selectedSession={selectedSession}
          shouldShowTasksTab={shouldShowTasksTab}
          shouldShowBrowserTab={shouldShowBrowserTab}
          isMobile={isMobile}
          onMenuClick={onMenuClick}
          onRenameSession={onRenameSession}
          layoutSwitcher={layoutSwitcher}
        />
      ) : (
        // Split panes with nothing selected: only the chat area, and a way back to one pane.
        <header className="pwa-header-safe flex flex-shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
          {isMobile ? <MobileMenuButton onMenuClick={onMenuClick} /> : <span />}
          {!isMobile && !isCompact && <LayoutSwitcher />}
        </header>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className={`flex min-h-0 min-w-[200px] flex-col overflow-hidden ${editorExpanded ? 'hidden' : ''} flex-1`}>
          <div className={`h-full ${activeTab === 'chat' || !selectedProject ? 'block' : 'hidden'}`}>
            <SplitChatArea
              isMobile={isMobile}
              isActive={(activeTab === 'chat' || !selectedProject) && !runningPane}
              selectedProject={selectedProject}
              selectedSession={selectedSession}
              ws={ws}
              sendMessage={sendMessage}
              onFileOpen={handleFileOpen}
              onNavigateToSession={onNavigateToSession}
              onSessionEstablished={onSessionEstablished}
              onShowSettings={onShowSettings}
              showRawParameters={showRawParameters}
              showThinking={showThinking}
              sendByCtrlEnter={sendByCtrlEnter}
              externalMessageUpdate={externalMessageUpdate}
              newSessionTrigger={newSessionTrigger}
              onShowAllTasks={tasksEnabled ? showAllTasks : null}
              sessionStore={sessionStore}
            />
          </div>

          {selectedProject && activeTab === 'files' && (
            <div className="h-full overflow-hidden">
              <FileTree
                selectedProject={selectedProject}
                onFileOpen={handleFileOpen}
                revealDirectory={revealDirectory}
              />
            </div>
          )}

          {selectedProject && activeTab === 'shell' && (
            <div className="h-full w-full overflow-hidden">
              <StandaloneShell
                project={selectedProject}
                session={selectedSession}
                showHeader={false}
                isActive={activeTab === 'shell'}
              />
            </div>
          )}

          {selectedProject && activeTab === 'git' && (
            <div className="h-full overflow-hidden">
              <GitPanel
                selectedProject={selectedProject}
                isMobile={isMobile}
                onFileOpen={handleFileOpen}
                onProjectSelect={onProjectSelect}
                onProjectsRefresh={onProjectsRefresh}
              />
            </div>
          )}

          {shouldShowTasksTab && <TaskMasterPanel isVisible={activeTab === 'tasks'} />}

          {shouldShowBrowserTab && activeTab === 'browser' && (
            <div className="h-full overflow-hidden">
              <BrowserUsePanel isVisible={activeTab === 'browser'} onShowSettings={onShowSettings} />
            </div>
          )}

          {selectedProject && activeTab.startsWith('plugin:') && (
            <div className="h-full overflow-hidden">
              <PluginTabContent
                pluginName={activeTab.replace('plugin:', '')}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
              />
            </div>
          )}
        </div>

        <EditorSidebar
          editingFile={editingFile}
          isMobile={isMobile}
          editorExpanded={editorExpanded}
          editorWidth={editorWidth}
          hasManualWidth={hasManualWidth}
          resizeHandleRef={resizeHandleRef}
          onResizeStart={handleResizeStart}
          onCloseEditor={handleCloseEditor}
          onToggleEditorExpand={handleToggleEditorExpand}
          onUnsavedChangesChange={handleUnsavedChangesChange}
          projectPath={selectedProject?.path}
          fillSpace={activeTab === 'files'}
        />
      </div>
    </div>
    </RealtimeIngestionContext.Provider>
  );
}

export default React.memo(WorkspaceMain);
