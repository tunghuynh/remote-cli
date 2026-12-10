import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { ChatInterface } from '@/modules/chat';
import type { SessionStore } from '@/modules/chat';
import type {
  Project,
  ProjectSession,
  ResolvedSession,
  SessionEstablishedContext,
  SessionNavigationOptions,
  SettingsMainTab,
} from '@/shared/types';
import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import { writeDraftText } from '@/shared/chatDrafts';
import { useProjectList, useProjectMainState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { findLoadedSession } from '@/modules/project-workspace/utils/loadedSessions';
import WorkspaceErrorBoundary from '@/modules/project-workspace/WorkspaceErrorBoundary';
import ColumnDivider from '@/modules/project-workspace/split/ColumnDivider';
import EmptyPane from '@/modules/project-workspace/split/EmptyPane';
import PaneChipBar from '@/modules/project-workspace/split/PaneChipBar';
import PaneFrame from '@/modules/project-workspace/split/PaneFrame';
import {
  columnCountForPreset,
  selectFocusedPane,
  type Pane,
  type PaneLayoutAction,
  type PaneLayoutState,
} from '@/modules/project-workspace/split/paneLayout';
import { usePaneLayout } from '@/modules/project-workspace/split/PaneLayoutContext';

/** Opens a file in the editor; `project` is the file's project when it is not the selected one. */
type PaneFileOpen = (filePath: string, diffInfo?: any, line?: number | null, project?: Project | null) => unknown;

type ChatDisplayProps = {
  isActive: boolean;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onShowSettings: (tab?: SettingsMainTab) => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  sendByCtrlEnter?: boolean;
  onShowAllTasks: (() => void) | null;
  sessionStore: SessionStore;
};

type SplitChatAreaProps = ChatDisplayProps & {
  /** A phone: a split layout shows one pane at a time with a chip bar. */
  isMobile: boolean;
  /** Single layout only: the chat renders from the global selection, as it always did. */
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  externalMessageUpdate: number;
  newSessionTrigger: number;
  onNavigateToSession: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished: (sessionId: string, context: SessionEstablishedContext) => void;
  onFileOpen: PaneFileOpen;
};

type Dispatch = (action: PaneLayoutAction) => void;

const newChatDraftScope = (projectId: string, paneId: string) => `project:${projectId}#${paneId}`;

/** Below this width per pane a split layout goes compact (one pane at a time). */
const COMPACT_MIN_PANE_WIDTH = 380;

const sameProject = (left: Project, right: Project): boolean =>
  left.projectId === right.projectId
  && left.displayName === right.displayName
  && left.fullPath === right.fullPath
  && left.path === right.path
  && left.isStarred === right.isStarred
  && JSON.stringify(left.taskmaster ?? null) === JSON.stringify(right.taskmaster ?? null);

const sameSession = (left: ProjectSession, right: ProjectSession): boolean =>
  left.id === right.id
  && left.__provider === right.__provider
  && left.__projectId === right.__projectId
  && left.summary === right.summary
  && left.title === right.title
  && left.name === right.name;

/**
 * Keeps the previous object while the fields a chat depends on are unchanged:
 * a background upsert rebuilds the project list, and some chat effects still
 * run on object identity. `passThrough` takes the value as is (single layout).
 */
function useStableObject<T>(value: T | null, isSame: (left: T, right: T) => boolean, passThrough: boolean): T | null {
  const ref = useRef<T | null>(value);
  if (passThrough || value === null || ref.current === null || !isSame(ref.current, value)) {
    ref.current = value;
  }
  return ref.current;
}

/**
 * Per-pane new-chat counters. A global "New chat" resets only the focused
 * pane; the others keep their value, so focusing them later resets nothing.
 * Computed during render so the single layout sees the bump in the same
 * render as before.
 */
function usePaneNewSessionTriggers(globalTrigger: number, focusedPaneId: string): (paneId: string) => number {
  const ref = useRef({ global: globalTrigger, initial: globalTrigger, byPane: {} as Record<string, number> });
  if (ref.current.global !== globalTrigger) {
    ref.current = {
      ...ref.current,
      global: globalTrigger,
      byPane: { ...ref.current.byPane, [focusedPaneId]: globalTrigger },
    };
  }
  const { byPane, initial } = ref.current;
  return useCallback((paneId: string) => byPane[paneId] ?? initial, [byPane, initial]);
}

/**
 * Which new-chat panes use the project's plain draft (null) and which their
 * own (`pane.id`). A pane decides once, when it becomes a new chat of a
 * project: plain if no other pane holds that project's plain draft. It keeps
 * the choice while it stays that new chat, so typed text never jumps between
 * panes when a sibling changes. In the single layout the one pane is plain,
 * which is also where a split starts from.
 */
function useDraftPaneIds(panes: readonly Pane[]): Map<string, string | null> {
  const choicesRef = useRef(new Map<string, { projectId: string; plain: boolean }>());
  return useMemo(() => {
    const choices = choicesRef.current;
    const newChats = panes.filter((pane) => !pane.sessionId && pane.projectId);
    for (const [paneId, choice] of choices) {
      if (!newChats.some((pane) => pane.id === paneId && pane.projectId === choice.projectId)) choices.delete(paneId);
    }
    const result = new Map<string, string | null>();
    for (const pane of newChats) {
      const projectId = pane.projectId!;
      let choice = choices.get(pane.id);
      if (!choice) {
        const plainTaken = [...choices.values()].some((other) => other.projectId === projectId && other.plain);
        choice = { projectId, plain: !plainTaken };
        choices.set(pane.id, choice);
      }
      result.set(pane.id, choice.plain ? null : pane.id);
    }
    return result;
  }, [panes]);
}

/**
 * Split layouts only. The focused pane pushes the URL (and so the global
 * selection); a URL change from elsewhere (sidebar, deep link, notification)
 * becomes a layout action. Mounted when the split starts, so its first run
 * decides which side wins: a session in the URL wins, a bare `/` keeps the
 * layout.
 */
function SplitFocusSync({
  focusedPane,
  panes,
  layoutWins,
  dispatch,
  onResolved,
}: {
  focusedPane: Pane;
  panes: readonly Pane[];
  /**
   * The split started from the single layout (the switcher, "Open in new
   * pane"): the layout already matched the URL, so on the first run the
   * layout wins, even when the focused pane is a new one.
   */
  layoutWins: boolean;
  dispatch: Dispatch;
  onResolved: (resolved: ResolvedSession, requestedId: string) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const { sessionId: urlSessionId } = useParams<{ sessionId?: string }>();
  const { selectedProject, resolveSession, handleProjectSelect } = useProjectMainState();
  const { projects } = useProjectList();

  // Read inside the effects without re-running them. `navigate` is here too:
  // react-router gives a new one on every location change, and the push must
  // not re-run (and undo an outside navigation) because of that.
  const latest = useRef({ urlSessionId, projects, selectedProject, panes, resolveSession, handleProjectSelect, onResolved, navigate, layoutWins });
  latest.current = { urlSessionId, projects, selectedProject, panes, resolveSession, handleProjectSelect, onResolved, navigate, layoutWins };
  const pushedPathRef = useRef<string | null>(null);
  const firstPullRef = useRef(true);
  const lastPushedFocusRef = useRef<string | null>(null);

  // URL → layout. Declared before the push so that, in one commit, an outside
  // navigation is taken in before the focused pane could push over it.
  useEffect(() => {
    const current = latest.current;
    const isFirst = firstPullRef.current;
    firstPullRef.current = false;
    const pushed = pushedPathRef.current;
    pushedPathRef.current = null;
    if (pushed !== null && pushed === location.pathname) return undefined;
    if (isFirst && current.layoutWins) return undefined;

    const targetId = current.urlSessionId;
    if (!targetId) {
      // A bare `/` at the start keeps the saved layout; later it means "New chat".
      if (!isFirst) dispatch({ type: 'selectionCleared', projectId: current.selectedProject?.projectId ?? null });
      return undefined;
    }

    const holder = current.panes.find((pane) => pane.sessionId === targetId);
    if (holder?.projectId) {
      dispatch({ type: 'openSession', projectId: holder.projectId, sessionId: targetId });
      return undefined;
    }

    let live = true;
    void current.resolveSession(targetId).then((resolved) => {
      if (!live || !resolved) return;
      latest.current.onResolved(resolved, targetId);
      dispatch({ type: 'openSession', projectId: resolved.project.projectId, sessionId: resolved.session.id });
    });
    return () => {
      live = false;
    };
    // Only a navigation counts, not a re-render.
  }, [dispatch, location.key, location.pathname]);

  // Pane → URL.
  useEffect(() => {
    const current = latest.current;
    const isFirst = lastPushedFocusRef.current === null;
    // Moving focus is not a navigation: it replaces the history entry, so Back
    // leaves the workspace view instead of walking through pane clicks.
    const focusMoved = !isFirst && lastPushedFocusRef.current !== focusedPane.id;
    lastPushedFocusRef.current = focusedPane.id;
    // A deep link opened the workspace (or the split started on a session URL): the URL wins.
    if (isFirst && !current.layoutWins && current.urlSessionId && current.urlSessionId !== focusedPane.sessionId) return;

    if (focusedPane.sessionId) {
      if (current.urlSessionId === focusedPane.sessionId) return;
      const path = `/session/${focusedPane.sessionId}`;
      pushedPathRef.current = path;
      current.navigate(path, { replace: focusMoved });
      return;
    }
    if (focusedPane.projectId) {
      if (!current.urlSessionId && current.selectedProject?.projectId === focusedPane.projectId) return;
      const project = current.projects.find((candidate) => candidate.projectId === focusedPane.projectId);
      if (!project) return;
      pushedPathRef.current = '/';
      current.handleProjectSelect(project);
    }
  }, [focusedPane.id, focusedPane.projectId, focusedPane.sessionId]);

  return null;
}

type PaneSlotProps = ChatDisplayProps & {
  pane: Pane;
  isSplit: boolean;
  isCompact: boolean;
  /** The project an empty pane offers first for a new chat. */
  defaultProjectId: string | null;
  /**
   * Render from the pane's own resolution even in the single layout: right
   * after leaving a split, until the global selection has caught up with the
   * remaining pane, so the closed conversation never shows in it.
   */
  resolveOwn: boolean;
  isFocused: boolean;
  isRunning: boolean;
  projects: readonly Project[];
  /** The lookup result for a session outside the loaded pages: undefined while it runs, null when unknown. */
  resolved: ResolvedSession | null | undefined;
  singleProject: Project | null;
  singleSession: ProjectSession | null;
  externalMessageUpdate: number;
  newSessionTrigger: number;
  draftPaneId: string | null | undefined;
  dispatch: Dispatch;
  registerOptimisticSession: ReturnType<typeof useProjectMainState>['registerOptimisticSession'];
  onRetryResolve: (sessionId: string) => void;
  onNavigateToSession: SplitChatAreaProps['onNavigateToSession'];
  onSessionEstablished: SplitChatAreaProps['onSessionEstablished'];
  onFileOpen: PaneFileOpen;
};

const PaneSlot = memo(function PaneSlot({
  pane,
  isSplit,
  isCompact,
  defaultProjectId,
  resolveOwn,
  isFocused,
  isRunning,
  projects,
  resolved,
  singleProject,
  singleSession,
  externalMessageUpdate,
  newSessionTrigger,
  draftPaneId,
  dispatch,
  registerOptimisticSession,
  onRetryResolve,
  onNavigateToSession,
  onSessionEstablished,
  onFileOpen,
  ...display
}: PaneSlotProps) {
  const { t } = useTranslation();
  const paneId = pane.id;
  const ownResolution = isSplit || resolveOwn;

  const loadedSession = pane.projectId && pane.sessionId
    ? findLoadedSession(projects, pane.projectId, pane.sessionId)
    : null;
  const lookedUp = !loadedSession && resolved ? resolved : null;
  // The live project wins over the copy taken at lookup time, so renames show.
  const projectId = lookedUp?.project.projectId ?? pane.projectId;
  const liveProject = projectId ? projects.find((candidate) => candidate.projectId === projectId) ?? null : null;

  const project = useStableObject(
    ownResolution ? liveProject ?? lookedUp?.project ?? null : singleProject,
    sameProject,
    !ownResolution,
  );
  const session = useStableObject(
    ownResolution ? loadedSession ?? lookedUp?.session ?? null : singleSession,
    sameSession,
    !ownResolution,
  );

  const handleSessionEstablished = useCallback((sessionId: string, context: SessionEstablishedContext) => {
    registerOptimisticSession({ sessionId, ...context }, { select: false });
    dispatch({ type: 'sessionReplaced', paneId, sessionId });
  }, [dispatch, paneId, registerOptimisticSession]);

  // A fork or sub-session replaces the conversation in the same pane, as it does without panes.
  const handleNavigateToSession = useCallback((sessionId: string) => {
    dispatch({ type: 'sessionReplaced', paneId, sessionId });
  }, [dispatch, paneId]);

  const projectRef = useRef(project);
  projectRef.current = project;
  const handleFileOpen = useCallback((filePath: string, diffInfo?: any, line?: number | null) => {
    onFileOpen(filePath, diffInfo, line ?? null, projectRef.current);
  }, [onFileOpen]);

  const handleFocus = useCallback(() => dispatch({ type: 'focusPane', paneId }), [dispatch, paneId]);
  const handleClose = useCallback(() => dispatch({ type: 'closePane', paneId }), [dispatch, paneId]);
  const handleStartNewChat = useCallback((projectId: string) => {
    dispatch({ type: 'startNewChat', paneId, projectId });
  }, [dispatch, paneId]);
  const handleRetry = useCallback(() => {
    if (pane.sessionId) onRetryResolve(pane.sessionId);
  }, [onRetryResolve, pane.sessionId]);

  let body: ReactNode;
  if (ownResolution && pane.sessionId && !session) {
    body = (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
        {resolved === null ? (
          <>
            <span>{t('splitPanes.sessionNotFound')}</span>
            <div className="flex gap-2">
              {/* A failed request looks the same as an unknown session: let the user ask again. */}
              <button type="button" onClick={handleRetry} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">
                {t('buttons.retry')}
              </button>
              <button type="button" onClick={handleClose} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">
                {t('splitPanes.closePane')}
              </button>
            </div>
          </>
        ) : (
          <span>{t('splitPanes.loadingSession')}</span>
        )}
      </div>
    );
  } else if (ownResolution && !project) {
    body = (
      <EmptyPane
        projects={projects}
        defaultProjectId={defaultProjectId}
        onStartNewChat={handleStartNewChat}
        onClose={handleClose}
      />
    );
  } else {
    body = (
      <WorkspaceErrorBoundary showDetails>
        <ChatInterface
          {...display}
          selectedProject={project}
          selectedSession={session}
          onFileOpen={isSplit ? handleFileOpen : onFileOpen}
          onNavigateToSession={isSplit ? handleNavigateToSession : onNavigateToSession}
          onSessionEstablished={isSplit ? handleSessionEstablished : onSessionEstablished}
          externalMessageUpdate={externalMessageUpdate}
          newSessionTrigger={newSessionTrigger}
          isFocusedPane={isFocused}
          paneId={isSplit ? paneId : undefined}
          draftPaneId={isSplit ? draftPaneId : undefined}
          onActivatePane={isSplit ? handleFocus : undefined}
        />
      </WorkspaceErrorBoundary>
    );
  }

  return (
    <PaneFrame
      paneId={paneId}
      isSplit={isSplit}
      isCompact={isCompact}
      isFocused={isFocused}
      project={project}
      session={session}
      sessionId={pane.sessionId}
      isRunning={isRunning}
      onFocus={handleFocus}
      onClose={handleClose}
    >
      {body}
    </PaneFrame>
  );
});

/**
 * Used by WorkspaceMain as the chat tab's content: one chat in the single
 * layout, or 2–4 chats side by side. Every pane renders from its own
 * `{ project, session }`; the focused one also drives the URL and the global
 * selection.
 */
export default function SplitChatArea({
  selectedProject,
  selectedSession,
  externalMessageUpdate,
  newSessionTrigger,
  onNavigateToSession,
  onSessionEstablished,
  onFileOpen,
  isMobile,
  ...display
}: SplitChatAreaProps) {
  const { t } = useTranslation();
  const { state, dispatch, setCompact } = usePaneLayout();
  const { resolveSession, registerOptimisticSession, sessionTranscriptUpdates, handleProjectSelect } = useProjectMainState();
  const { projects } = useProjectList();
  const navigate = useNavigate();
  const busySessionIds = useBusySessionIdSet();
  const isSplit = state.preset !== 'single';
  const focusedPane = selectFocusedPane(state);
  const containerRef = useRef<HTMLDivElement | null>(null);
  // The split container's width, for the compact rule; 0 until measured (never compact on that alone).
  const [containerWidth, setContainerWidth] = useState(0);
  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      // A hidden tab (Files, Git, an expanded editor) reports 0: keep the last real width.
      if (typeof width === 'number' && width > 0) setContainerWidth(width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // The one compact rule: a phone, or panes narrower than the minimum. Only a split can be compact.
  const isCompact = isSplit && (
    isMobile || (containerWidth > 0 && containerWidth / state.panes.length < COMPACT_MIN_PANE_WIDTH)
  );
  useEffect(() => {
    setCompact(isCompact);
  }, [isCompact, setCompact]);
  useEffect(() => () => setCompact(false), [setCompact]);
  // Column sizes while a divider is dragged: shown live, saved to the layout only on release.
  const [draftColSizes, setDraftColSizes] = useState<number[] | null>(null);
  const triggerFor = usePaneNewSessionTriggers(newSessionTrigger, focusedPane.id);
  const draftIds = useDraftPaneIds(state.panes);

  const latest = useRef({
    state,
    projects,
    navigate,
    handleProjectSelect,
    selectedProject,
    resolvedSessions: {} as Record<string, ResolvedSession | null>,
  });

  // Leaving a split: the remaining pane may not be the one the URL shows (the
  // focused pane was closed). Decided during render, so not even one render
  // shows the closed session in it: `handoffFrom` holds the global session id
  // the selection has to move away from, and while it has not, the pane
  // renders from its own resolution and the mirror below waits.
  const currentSessionId = selectedSession?.id ?? null;
  // The layout mode seen in the previous render, to notice the split → single change.
  const [previousIsSplit, setPreviousIsSplit] = useState(isSplit);
  // The global session id the selection must move away from after leaving a split; undefined = no handoff.
  const [handoffFrom, setHandoffFrom] = useState<string | null | undefined>(undefined);
  // Whether the current split started from the single layout (see SplitFocusSync's `layoutWins`).
  const [splitFromSingle, setSplitFromSingle] = useState(false);
  if (previousIsSplit !== isSplit) {
    setPreviousIsSplit(isSplit);
    if (isSplit) setSplitFromSingle(true);
    const survivorDiffers = !isSplit && (focusedPane.sessionId ?? null) !== currentSessionId;
    setHandoffFrom(survivorDiffers ? currentSessionId : undefined);
  }
  const isHandingOff = !isSplit && handoffFrom !== undefined && currentSessionId === handoffFrom;

  // Hands the remaining pane to the URL once; clears the handoff when the selection moved.
  const handoffStartedRef = useRef(false);
  useEffect(() => {
    if (handoffFrom === undefined) {
      handoffStartedRef.current = false;
      return;
    }
    if (isSplit || currentSessionId !== handoffFrom) {
      setHandoffFrom(undefined);
      return;
    }
    if (handoffStartedRef.current) return;
    handoffStartedRef.current = true;
    const current = latest.current;
    const survivor = selectFocusedPane(current.state);
    // A session the lookup did not find is not handed to the URL (it would
    // become a placeholder under the closed session's project): the pane
    // becomes a new chat instead.
    if (survivor.sessionId && current.resolvedSessions[survivor.sessionId] !== null) {
      current.navigate(`/session/${survivor.sessionId}`, { replace: true });
      return;
    }
    const project = current.projects.find((candidate) => candidate.projectId === survivor.projectId)
      ?? current.selectedProject;
    if (project) current.handleProjectSelect(project);
    else setHandoffFrom(undefined);
  }, [currentSessionId, handoffFrom, isSplit]);

  // Single layout: the pane mirrors the global selection, so a later split starts from it.
  const mirroredProjectId = selectedSession?.__projectId ?? selectedProject?.projectId ?? null;
  useEffect(() => {
    if (isSplit || isHandingOff) return;
    if (selectedSession?.id && mirroredProjectId) {
      dispatch({ type: 'openSession', projectId: mirroredProjectId, sessionId: selectedSession.id });
    } else {
      dispatch({ type: 'selectionCleared', projectId: selectedProject?.projectId ?? null });
    }
  }, [dispatch, isHandingOff, isSplit, mirroredProjectId, selectedProject?.projectId, selectedSession?.id]);

  // Pane ids are reused: a pane that goes away (closed, or dropped by a
  // smaller layout) takes its own new-chat draft with it, so the next pane of
  // that id starts empty. The project's plain draft is never touched.
  const previousPanesRef = useRef(state.panes);
  useEffect(() => {
    const currentIds = new Set(state.panes.map((pane) => pane.id));
    for (const pane of previousPanesRef.current) {
      if (!currentIds.has(pane.id) && pane.projectId) writeDraftText(newChatDraftScope(pane.projectId, pane.id), '');
    }
    previousPanesRef.current = state.panes;
  }, [state.panes]);

  // Lookups for sessions outside the loaded pages, by requested id: what each
  // pane renders until the session shows up in the loaded pages. null = not
  // found (or the request failed; the pane offers a retry).
  const [resolvedSessions, setResolvedSessions] = useState<Record<string, ResolvedSession | null>>({});
  const requestedRef = useRef(new Set<string>());
  latest.current = { state, projects, navigate, handleProjectSelect, selectedProject, resolvedSessions };
  const storeResolved = useCallback((resolved: ResolvedSession | null, requestedId: string) => {
    requestedRef.current.add(requestedId);
    setResolvedSessions((previous) => {
      const next = { ...previous, [requestedId]: resolved };
      // An alias is stored under its canonical id too, so that id needs no second lookup.
      if (resolved && resolved.session.id !== requestedId) {
        requestedRef.current.add(resolved.session.id);
        next[resolved.session.id] = resolved;
      }
      return next;
    });
  }, []);
  const retryResolve = useCallback((sessionId: string) => {
    requestedRef.current.delete(sessionId);
    setResolvedSessions((previous) => {
      const next = { ...previous };
      delete next[sessionId];
      return next;
    });
  }, []);
  useEffect(() => {
    if (!isSplit) return;
    for (const pane of state.panes) {
      const { sessionId, projectId } = pane;
      if (!sessionId || !projectId || requestedRef.current.has(sessionId)) continue;
      if (findLoadedSession(projects, projectId, sessionId)) continue;
      requestedRef.current.add(sessionId);
      const paneId = pane.id;
      void resolveSession(sessionId).then((resolved) => {
        storeResolved(resolved, sessionId);
        // A provider alias becomes the canonical id, if the pane still shows the alias.
        const stillShown = latest.current.state.panes.some(
          (candidate: PaneLayoutState['panes'][number]) => candidate.id === paneId && candidate.sessionId === sessionId,
        );
        if (resolved && resolved.session.id !== sessionId && stillShown) {
          dispatch({ type: 'sessionReplaced', paneId, sessionId: resolved.session.id });
        }
      });
    }
  }, [dispatch, isSplit, projects, resolveSession, resolvedSessions, state.panes, storeResolved]);

  const colSizes = draftColSizes ?? state.colSizes;
  const columns = columnCountForPreset(state.preset);

  const commitColSizes = useCallback((next: number[]) => {
    setDraftColSizes(null);
    dispatch({ type: 'setColSizes', colSizes: next });
  }, [dispatch]);
  const resetColSizes = useCallback(() => {
    setDraftColSizes(null);
    dispatch({ type: 'setColSizes', colSizes: Array.from({ length: columns }, () => 1 / columns) });
  }, [columns, dispatch]);

  const focusPane = useCallback((paneId: string) => dispatch({ type: 'focusPane', paneId }), [dispatch]);
  const closePane = useCallback((paneId: string) => dispatch({ type: 'closePane', paneId }), [dispatch]);
  const chips = isCompact
    ? state.panes.map((pane) => {
      const loaded = pane.projectId && pane.sessionId ? findLoadedSession(projects, pane.projectId, pane.sessionId) : null;
      const looked = pane.sessionId ? resolvedSessions[pane.sessionId] : null;
      const projectName = projects.find((candidate) => candidate.projectId === pane.projectId)?.displayName;
      return {
        paneId: pane.id,
        title: pane.sessionId
          ? loaded?.summary || looked?.session.summary || '…'
          : (pane.projectId ? `${t('splitPanes.newChat')} · ${projectName ?? pane.projectId}` : t('splitPanes.emptyPane')),
        sessionId: pane.sessionId,
        isRunning: Boolean(pane.sessionId && busySessionIds.has(pane.sessionId)),
        isFocused: pane.id === focusedPane.id,
      };
    })
    : [];

  let containerClassName = 'h-full';
  if (isCompact) containerClassName = 'flex h-full min-h-0 flex-col';
  else if (isSplit) containerClassName = 'relative grid h-full min-h-0 gap-px bg-border/60';

  return (
    <div
      ref={containerRef}
      className={containerClassName}
      style={isSplit && !isCompact ? {
        gridTemplateColumns: colSizes.map((size) => `minmax(0, ${size}fr)`).join(' '),
        gridTemplateRows: state.preset === 'grid2x2' ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)',
      } : undefined}
    >
      {isCompact && <PaneChipBar chips={chips} onSelect={focusPane} onClose={closePane} />}
      {state.panes.map((pane) => (
        <PaneSlot
          key={pane.id}
          {...display}
          pane={pane}
          isSplit={isSplit}
          isCompact={isCompact}
          defaultProjectId={selectedProject?.projectId ?? null}
          resolveOwn={isHandingOff}
          isFocused={pane.id === focusedPane.id}
          isRunning={Boolean(pane.sessionId && busySessionIds.has(pane.sessionId))}
          projects={projects}
          resolved={pane.sessionId ? resolvedSessions[pane.sessionId] : undefined}
          singleProject={selectedProject}
          singleSession={selectedSession}
          externalMessageUpdate={isSplit ? (pane.sessionId ? sessionTranscriptUpdates[pane.sessionId] ?? 0 : 0) : externalMessageUpdate}
          newSessionTrigger={triggerFor(pane.id)}
          draftPaneId={draftIds.get(pane.id)}
          dispatch={dispatch}
          registerOptimisticSession={registerOptimisticSession}
          onRetryResolve={retryResolve}
          onNavigateToSession={onNavigateToSession}
          onSessionEstablished={onSessionEstablished}
          onFileOpen={onFileOpen}
        />
      ))}
      {isSplit && !isCompact && colSizes.slice(0, -1).map((_, index) => (
        <ColumnDivider
          // One divider per column boundary; the index is its identity.
          // eslint-disable-next-line react/no-array-index-key
          key={`divider-${index}`}
          index={index}
          colSizes={colSizes}
          containerRef={containerRef}
          onDraft={setDraftColSizes}
          onCommit={commitColSizes}
          onReset={resetColSizes}
        />
      ))}
      {isSplit && (
        <SplitFocusSync
          focusedPane={focusedPane}
          panes={state.panes}
          layoutWins={splitFromSingle}
          dispatch={dispatch}
          onResolved={storeResolved}
        />
      )}
    </div>
  );
}
