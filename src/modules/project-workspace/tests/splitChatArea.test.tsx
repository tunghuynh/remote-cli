import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useRef, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import '@/modules/i18n';
import type * as ChatModule from '@/modules/chat';
import { RealtimeIngestionContext, type RealtimeIngestion, type SessionStore } from '@/modules/chat';
import { SessionProtectionProvider } from '@/shared/context/SessionProtectionContext';
import type { PendingPermissionRequest, Project, ProjectSession, SessionEstablishedContext } from '@/shared/types';
import {
  ProjectsStateProvider,
  useProjectList,
  useProjectMainState,
  useProjectSidebarState,
} from '@/modules/project-workspace/context/ProjectsStateContext';
import { PaneLayoutProvider, usePaneLayout } from '@/modules/project-workspace/split/PaneLayoutContext';
import { PANE_LAYOUT_STORAGE_KEY } from '@/modules/project-workspace/split/paneLayoutStorage';
import { selectPaneSessionIds, type PaneLayoutState } from '@/modules/project-workspace/split/paneLayout';
import { readDraftText, resetChatDrafts, writeDraftText } from '@/shared/chatDrafts';
import SplitChatArea from '@/modules/project-workspace/split/SplitChatArea';
import LayoutSwitcher from '@/modules/project-workspace/split/LayoutSwitcher';

/**
 * The split chat area with the real layout reducer, the real projects state
 * (REST mocked) and the real router. The chat itself is a stub that shows the
 * props each pane gets and can fire the pane's callbacks: what a chat does
 * with them is covered by the chat module's own tests.
 */

const projectsResponse = vi.fn();
const sessionDetails = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: (id: string) => sessionDetails(id),
    projectSessions: () => Promise.resolve({ ok: false }),
    runningSessions: () => Promise.resolve({ ok: false }),
  },
}));

type ChatStubProps = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  isFocusedPane?: boolean;
  paneId?: string;
  draftPaneId?: string | null;
  newSessionTrigger?: number;
  externalMessageUpdate?: number;
  onFileOpen?: (filePath: string, diffInfo?: unknown, line?: number | null) => void;
  onNavigateToSession?: (sessionId: string) => void;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onActivatePane?: () => void;
};

const chats = vi.hoisted(() => ({
  mounts: {} as Record<string, number>,
  unmounts: {} as Record<string, number>,
  props: {} as Record<string, unknown>,
  /** Every session id each chat instance was rendered with, by first key. */
  history: {} as Record<string, string[]>,
  nextSessionId: 'new-1',
}));

vi.mock('@/modules/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof ChatModule>();
  function ChatInterfaceStub(props: ChatStubProps) {
    const key = props.paneId ?? 'single';
    const keyRef = useRef(key);
    chats.props[key] = props;
    (chats.history[keyRef.current] ??= []).push(props.selectedSession?.id ?? '');
    useEffect(() => {
      const mountedKey = keyRef.current;
      chats.mounts[mountedKey] = (chats.mounts[mountedKey] ?? 0) + 1;
      return () => {
        chats.unmounts[mountedKey] = (chats.unmounts[mountedKey] ?? 0) + 1;
      };
    }, []);
    return (
      <div
        data-testid={`chat-${key}`}
        data-session={props.selectedSession?.id ?? ''}
        data-project={props.selectedProject?.projectId ?? ''}
        data-focused={String(props.isFocusedPane)}
        data-trigger={String(props.newSessionTrigger ?? 0)}
        data-external={String(props.externalMessageUpdate ?? 0)}
      >
        <button
          type="button"
          onClick={() => {
            // As ChatInterface does: report the new session, then navigate to it.
            const id = chats.nextSessionId;
            props.onSessionEstablished?.(id, { provider: 'claude', project: props.selectedProject!, summary: 'fresh' });
            props.onNavigateToSession?.(id);
          }}
        >
          establish
        </button>
        <button type="button" onClick={() => props.onFileOpen?.('src/x.ts', undefined, 7)}>open file</button>
        <button type="button" onClick={() => props.onActivatePane?.()}>activate</button>
      </div>
    );
  }
  return { ...actual, ChatInterface: ChatInterfaceStub };
});

const buildProject = (projectId: string, sessions: ProjectSession[]): Project => ({
  projectId,
  path: `/${projectId}`,
  fullPath: `/${projectId}`,
  displayName: projectId.toUpperCase(),
  isStarred: false,
  sessions,
  sessionMeta: { hasMore: true, total: sessions.length + 10 },
});

const session = (id: string, summary: string): ProjectSession => ({ id, summary, __provider: 'claude' } as ProjectSession);
const PROJECT_A = buildProject('proj-a', [session('a-1', 'A one'), session('a-2', 'A two')]);
const PROJECT_B = buildProject('proj-b', [session('b-1', 'B one')]);

function detailsFor(sessionId: string, projectId: string) {
  return {
    ok: true,
    json: async () => ({
      data: {
        sessionId,
        provider: 'claude',
        summary: `old ${sessionId}`,
        project: { projectId, path: `/${projectId}`, fullPath: `/${projectId}`, displayName: projectId, isStarred: false },
      },
    }),
  };
}

type ServerEventListener = (event: Record<string, unknown>) => void;
const listeners = new Set<ServerEventListener>();
const emit = (event: Record<string, unknown>) => {
  for (const listener of listeners) listener(event);
};
const subscribe = (listener: ServerEventListener) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

// The pending prompts the ⚠ badge reads, as the ingestion core keeps them.
const pending = vi.hoisted(() => ({ bySession: {} as Record<string, PendingPermissionRequest[]>, listeners: new Set<() => void>() }));
const fakeIngestion = {
  subscribePendingPermissions: (listener: () => void) => {
    pending.listeners.add(listener);
    return () => pending.listeners.delete(listener);
  },
  getPendingPermissions: (sessionId: string | null | undefined) => (sessionId && pending.bySession[sessionId]) || NO_PENDING,
  getPendingPermissionTotal: () => 0,
} as unknown as RealtimeIngestion;
const NO_PENDING: PendingPermissionRequest[] = [];

const probe = {
  current: null as null | {
    main: ReturnType<typeof useProjectMainState>;
    projects: ReturnType<typeof useProjectList>['projects'];
    sidebar: ReturnType<typeof useProjectSidebarState>;
    layout: PaneLayoutState;
    isCompact: boolean;
    dispatch: ReturnType<typeof usePaneLayout>['dispatch'];
    pathname: string;
  },
};
const fileOpen = vi.fn();
const harness = { isMobile: false };

// The split container's width comes from a ResizeObserver: this one reports
// whatever width the test asks for.
const resizeCallbacks = new Set<ResizeObserverCallback>();
class ResizeObserverProbe {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe() {
    resizeCallbacks.add(this.callback);
  }
  unobserve() {}
  disconnect() {
    resizeCallbacks.delete(this.callback);
  }
}
function resizeTo(width: number) {
  act(() => {
    for (const callback of resizeCallbacks) {
      callback([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
    }
  });
}

function Area() {
  const main = useProjectMainState();
  const { projects } = useProjectList();
  const sidebar = useProjectSidebarState();
  const { state, dispatch, isCompact } = usePaneLayout();
  const navigate = useNavigate();
  const location = useLocation();
  probe.current = { main, projects, sidebar, layout: state, isCompact, dispatch, pathname: location.pathname };
  if (main.isLoadingProjects) return null;
  if (!main.selectedProject && state.preset === 'single') return <div>empty workspace</div>;
  return (
    <>
    <LayoutSwitcher />
    <SplitChatArea
      isMobile={harness.isMobile}
      isActive
      ws={null}
      sendMessage={() => undefined}
      onShowSettings={() => undefined}
      onShowAllTasks={null}
      sessionStore={{} as SessionStore}
      selectedProject={main.selectedProject}
      selectedSession={main.selectedSession}
      externalMessageUpdate={main.externalMessageUpdate}
      newSessionTrigger={main.newSessionTrigger}
      onNavigateToSession={(id, options) => navigate(`/session/${id}`, { replace: Boolean(options?.replace) })}
      onSessionEstablished={(id, context) => main.registerOptimisticSession({ sessionId: id, ...context })}
      onFileOpen={fileOpen}
    />
    </>
  );
}

/** The wiring ProjectWorkspaceRoute does: visible sessions and removals go between the layout and the projects state. */
function Workspace() {
  const navigate = useNavigate();
  const { sessionId } = useParams<{ sessionId?: string }>();
  const { state, dispatch } = usePaneLayout();
  const visible = selectPaneSessionIds(state);
  const key = [...visible].sort().join(',');
  const visibleRef = useRef({ key: '', set: new Set<string>() as ReadonlySet<string> });
  if (visibleRef.current.key !== key) visibleRef.current = { key, set: visible };
  return (
    <ProjectsStateProvider
      sessionId={sessionId}
      navigate={navigate}
      subscribe={subscribe}
      isMobile={false}
      isSessionProcessing={() => false}
      visibleSessionIds={visibleRef.current.set}
      onSessionRemoved={(id) => dispatch({ type: 'sessionRemoved', sessionId: id })}
      onProjectRemoved={(id) => dispatch({ type: 'projectRemoved', projectId: id })}
    >
      <Area />
    </ProjectsStateProvider>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <SessionProtectionProvider>
      <RealtimeIngestionContext.Provider value={fakeIngestion}>
        <PaneLayoutProvider>{children}</PaneLayoutProvider>
      </RealtimeIngestionContext.Provider>
    </SessionProtectionProvider>
  );
}

function seedLayout(layout: PaneLayoutState) {
  localStorage.setItem(PANE_LAYOUT_STORAGE_KEY, JSON.stringify({ version: 1, ...layout }));
}

const TWO_PANES: PaneLayoutState = {
  preset: 'cols2',
  panes: [
    { id: 'pane-1', projectId: 'proj-a', sessionId: 'a-1' },
    { id: 'pane-2', projectId: 'proj-b', sessionId: 'b-1' },
  ],
  focusedPaneId: 'pane-1',
  colSizes: [0.5, 0.5],
};

async function renderWorkspace(url: string) {
  const view = render(
    <MemoryRouter initialEntries={[url]}>
      <Shell>
        <Routes>
          <Route path="/" element={<Workspace />} />
          <Route path="/session/:sessionId" element={<Workspace />} />
        </Routes>
      </Shell>
    </MemoryRouter>,
  );
  await waitFor(() => assert.equal(probe.current?.main.isLoadingProjects, false));
  return view;
}

const chat = (key: string) => screen.getByTestId(`chat-${key}`);
/** The compact chip bar's select buttons (each chip also has a close button). */
const chipButtons = () => within(screen.getByRole('group', { name: 'Open chats' }))
  .getAllByRole('button')
  .filter((button) => !button.getAttribute('aria-label')?.startsWith('Close pane'));
const paneOf = (paneId: string) => document.querySelector<HTMLElement>(`[data-pane-id="${paneId}"]`)!;
const state = () => probe.current!;

beforeEach(() => {
  harness.isMobile = false;
  resizeCallbacks.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverProbe);
  localStorage.clear();
  listeners.clear();
  pending.bySession = {};
  chats.mounts = {};
  chats.unmounts = {};
  chats.props = {};
  chats.history = {};
  chats.nextSessionId = 'new-1';
  resetChatDrafts();
  fileOpen.mockReset();
  projectsResponse.mockReset();
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [PROJECT_A, PROJECT_B] });
  sessionDetails.mockReset();
  sessionDetails.mockResolvedValue({ ok: false });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('single layout (as before)', () => {
  test('one chat renders the URL session from the global selection, with no pane rules', async () => {
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('single').dataset.session, 'a-1'));
    assert.equal(chat('single').dataset.project, 'proj-a');
    assert.equal(chat('single').dataset.focused, 'true');
    assert.equal(chats.props.single && (chats.props.single as ChatStubProps).paneId, undefined);
    assert.equal(screen.queryByRole('button', { name: 'Close pane' }), null, 'no pane header');
  });

  test('establishing a session selects it and puts it in the URL', async () => {
    await renderWorkspace('/session/a-1');
    act(() => {
      state().main.handleProjectSelect(PROJECT_A);
    });
    await waitFor(() => assert.equal(chat('single').dataset.session, ''));
    fireEvent.click(within(chat('single')).getByText('establish'));
    await waitFor(() => assert.equal(state().pathname, '/session/new-1'));
    await waitFor(() => assert.equal(chat('single').dataset.session, 'new-1'));
    assert.equal(state().main.selectedSession?.id, 'new-1');
  });

  test('the pane follows the selection, so a split starts from it without remounting the chat', async () => {
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(state().layout.panes[0]!.sessionId, 'a-1'));
    act(() => {
      state().sidebar.sidebarSharedProps.onSessionSelect({ ...session('a-2', 'A two'), __projectId: 'proj-a' });
    });
    await waitFor(() => assert.equal(state().layout.panes[0]!.sessionId, 'a-2'));
  });
});

describe('switching layouts', () => {
  test('going to two panes keeps the chat mounted with its session and adds an empty pane', async () => {
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('single').dataset.session, 'a-1'));
    fireEvent.click(screen.getByRole('radio', { name: 'Two columns' }));
    await waitFor(() => assert.equal(state().layout.preset, 'cols2'));
    // The chat stays the same instance (counted under its first key); it now gets the pane rules.
    assert.deepEqual(chats.mounts, { single: 1 });
    assert.deepEqual(chats.unmounts, {});
    assert.equal((chats.props['pane-1'] as ChatStubProps).paneId, 'pane-1');
    assert.equal((chats.props['pane-1'] as ChatStubProps).isFocusedPane, true);
    assert.equal(chat('pane-1').dataset.session, 'a-1');
    assert.ok(within(paneOf('pane-2')).getByText('No chat in this pane'));
    assert.equal(state().pathname, '/session/a-1');

    fireEvent.click(screen.getByRole('radio', { name: 'One chat' }));
    await waitFor(() => assert.equal(state().layout.preset, 'single'));
    assert.deepEqual(chats.unmounts, {});
    assert.equal(chat('single').dataset.session, 'a-1');
  });
});

describe('layout switcher keyboard', () => {
  test('arrow keys move focus without changing the layout; Enter picks', async () => {
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('single').dataset.session, 'a-1'));
    const one = screen.getByRole('radio', { name: 'One chat' });
    one.focus();
    fireEvent.keyDown(one, { key: 'ArrowLeft' });
    assert.equal(document.activeElement, one, 'no wrap to 2 × 2');
    fireEvent.keyDown(one, { key: 'ArrowRight' });
    const two = screen.getByRole('radio', { name: 'Two columns' });
    assert.equal(document.activeElement, two);
    assert.equal(state().layout.preset, 'single');
    fireEvent.click(two);
    await waitFor(() => assert.equal(state().layout.preset, 'cols2'));
  });
});

describe('split layout', () => {
  test('a session established in an unfocused pane stays in that pane and leaves the selection alone', async () => {
    seedLayout({ ...TWO_PANES, panes: [TWO_PANES.panes[0]!, { id: 'pane-2', projectId: 'proj-b', sessionId: null }] });
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.project, 'proj-b'));

    chats.nextSessionId = 'new-b';
    fireEvent.click(within(chat('pane-2')).getByText('establish'));

    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'new-b'));
    const projectB = state().projects.find((project) => project.projectId === 'proj-b');
    assert.ok(projectB?.sessions?.some((candidate) => candidate.id === 'new-b'), 'registered');
    assert.equal(state().main.selectedSession?.id, 'a-1');
    assert.equal(state().pathname, '/session/a-1');
    assert.equal(chat('pane-1').dataset.session, 'a-1');
  });

  test('clicking a pane focuses it at once and moves the URL; the other pane keeps its chat mounted', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'b-1'));
    assert.equal(chat('pane-1').dataset.focused, 'true');
    assert.equal(chat('pane-2').dataset.focused, 'false');

    fireEvent.click(within(chat('pane-2')).getByText('activate'));
    assert.equal(chat('pane-2').dataset.focused, 'true', 'focus does not wait for the URL');
    await waitFor(() => assert.equal(state().pathname, '/session/b-1'));
    await waitFor(() => assert.equal(state().main.selectedSession?.id, 'b-1'));
    assert.equal(state().layout.focusedPaneId, 'pane-2', 'the URL echo does not move focus back');
    assert.equal(chat('pane-1').dataset.session, 'a-1');
    assert.deepEqual(chats.mounts, { 'pane-1': 1, 'pane-2': 1 });
    assert.deepEqual(chats.unmounts, {});
  });

  test('a sidebar click fills the focused pane, or focuses the pane that already shows the session', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'b-1'));

    act(() => {
      state().sidebar.sidebarSharedProps.onSessionSelect({ ...session('a-2', 'A two'), __projectId: 'proj-a' });
    });
    await waitFor(() => assert.equal(chat('pane-1').dataset.session, 'a-2'));
    assert.equal(chat('pane-2').dataset.session, 'b-1');

    act(() => {
      state().sidebar.sidebarSharedProps.onSessionSelect({ ...session('b-1', 'B one'), __projectId: 'proj-b' });
    });
    await waitFor(() => assert.equal(state().layout.focusedPaneId, 'pane-2'));
    assert.equal(chat('pane-1').dataset.session, 'a-2', 'not replaced');
  });

  test('the URL going to / turns the focused pane into a new chat; the other pane stays', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'b-1'));

    act(() => {
      state().sidebar.sidebarSharedProps.onProjectSelect(PROJECT_B);
    });
    await waitFor(() => assert.equal(chat('pane-1').dataset.session, ''));
    assert.equal(chat('pane-1').dataset.project, 'proj-b');
    assert.equal(chat('pane-2').dataset.session, 'b-1');
  });

  test('a bare / at start keeps the saved layout and the focused pane takes over the URL', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/');
    await waitFor(() => assert.equal(state().pathname, '/session/a-1'));
    assert.equal(chat('pane-1').dataset.session, 'a-1');
    assert.equal(chat('pane-2').dataset.session, 'b-1');
  });

  test('a session outside the loaded pages resolves with its own project', async () => {
    seedLayout(TWO_PANES);
    sessionDetails.mockImplementation(async (id: string) => (id === 'old-b' ? detailsFor('old-b', 'proj-b') : { ok: false }));
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'b-1'));

    act(() => {
      state().sidebar.sidebarSharedProps.onSessionSelect({ ...session('old-b', 'old'), __projectId: 'proj-b' });
    });
    await waitFor(() => assert.equal(chat('pane-1').dataset.session, 'old-b'));
    assert.equal(chat('pane-1').dataset.project, 'proj-b');
  });

  test('an unknown session in a pane shows a note instead of a chat bound to some other project', async () => {
    seedLayout({ ...TWO_PANES, panes: [TWO_PANES.panes[0]!, { id: 'pane-2', projectId: 'proj-a', sessionId: 'ghost' }] });
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.ok(within(paneOf('pane-2')).getByText('Session not found')));
    assert.equal(screen.queryByTestId('chat-pane-2'), null);

    fireEvent.click(within(paneOf('pane-2')).getAllByRole('button', { name: 'Close pane' }).at(-1)!);
    await waitFor(() => assert.equal(state().layout.preset, 'single'));
  });

  test('a file link in an unfocused pane opens against that pane\'s project', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'b-1'));

    fireEvent.click(within(chat('pane-2')).getByText('open file'));
    assert.equal(fileOpen.mock.calls.length, 1);
    const [path, , line, project] = fileOpen.mock.calls[0]!;
    assert.equal(path, 'src/x.ts');
    assert.equal(line, 7);
    assert.equal((project as Project).projectId, 'proj-b');
  });

  test('deleting the focused pane\'s project empties that pane; the other chat stays mounted', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'b-1'));

    act(() => {
      state().sidebar.sidebarSharedProps.onProjectDelete('proj-a');
    });
    await waitFor(() => assert.ok(within(paneOf('pane-1')).getByText('No chat in this pane')));
    assert.equal(chat('pane-2').dataset.session, 'b-1');
    assert.equal(chats.unmounts['pane-2'], undefined);
    assert.equal(chats.mounts['pane-2'], 1);
  });

  test('"New chat" resets only the focused pane, and focusing another pane later resets nothing', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'b-1'));
    const paneTwoTrigger = chat('pane-2').dataset.trigger;
    const paneOneTrigger = chat('pane-1').dataset.trigger;

    act(() => {
      state().sidebar.sidebarSharedProps.onNewSession(PROJECT_A);
    });
    await waitFor(() => assert.notEqual(chat('pane-1').dataset.trigger, paneOneTrigger));
    await waitFor(() => assert.equal(chat('pane-1').dataset.session, ''));
    assert.equal(chat('pane-2').dataset.trigger, paneTwoTrigger);

    fireEvent.click(within(chat('pane-2')).getByText('activate'));
    await waitFor(() => assert.equal(state().pathname, '/session/b-1'));
    assert.equal(chat('pane-2').dataset.trigger, paneTwoTrigger);
  });

  test('an on-disk change to an unfocused pane\'s session reloads it without a new session object', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'b-1'));
    const before = (chats.props['pane-2'] as ChatStubProps).selectedSession;
    assert.equal(chat('pane-2').dataset.external, '0');

    act(() => {
      emit({
        kind: 'session_upserted',
        sessionId: 'b-1',
        provider: 'claude',
        session: { id: 'b-1', summary: 'B one', messageCount: 5, lastActivity: '2026-12-10T01:00:00.000Z' },
        project: { projectId: 'proj-b', path: '/proj-b', fullPath: '/proj-b', displayName: 'PROJ-B', isStarred: false },
        timestamp: '2026-12-10T01:00:00.000Z',
      });
    });
    await waitFor(() => assert.equal(chat('pane-2').dataset.external, '1'));
    assert.equal((chats.props['pane-2'] as ChatStubProps).selectedSession, before, 'same object: no resubscribe');
    assert.equal(state().sidebar.sidebarSharedProps.attentionSessionIds.has('b-1'), false);
  });

  test('a permission prompt waiting in an unfocused pane shows a badge in its header', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'b-1'));
    assert.equal(within(paneOf('pane-2')).queryByRole('img', { name: 'Waiting for approval' }), null);

    act(() => {
      pending.bySession['b-1'] = [{ requestId: 'r1', toolName: 'Bash' } as PendingPermissionRequest];
      for (const listener of pending.listeners) listener();
    });
    assert.ok(within(paneOf('pane-2')).getByRole('img', { name: 'Waiting for approval' }));
    assert.equal(within(paneOf('pane-1')).queryByRole('img', { name: 'Waiting for approval' }), null);
  });

  test('the first new chat of a project keeps the plain draft; a second one gets its own', async () => {
    seedLayout({
      ...TWO_PANES,
      panes: [
        { id: 'pane-1', projectId: 'proj-a', sessionId: null },
        { id: 'pane-2', projectId: 'proj-a', sessionId: null },
      ],
    });
    await renderWorkspace('/');
    await waitFor(() => assert.ok(chats.props['pane-2']));
    assert.equal((chats.props['pane-1'] as ChatStubProps).draftPaneId, null);
    assert.equal((chats.props['pane-2'] as ChatStubProps).draftPaneId, 'pane-2');
  });

  test('closing the focused pane leaves the other pane\'s chat in the single layout', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'b-1'));

    fireEvent.click(within(paneOf('pane-1')).getByRole('button', { name: 'Close pane' }));
    await waitFor(() => assert.equal(state().layout.preset, 'single'));
    await waitFor(() => assert.equal(state().pathname, '/session/b-1'));
    await waitFor(() => assert.equal(state().main.selectedSession?.id, 'b-1'));
    assert.deepEqual(state().layout.panes, [{ id: 'pane-2', projectId: 'proj-b', sessionId: 'b-1' }]);
    assert.equal(chat('single').dataset.session, 'b-1');
    assert.equal(chats.unmounts['pane-2'], undefined, 'the remaining chat is not remounted');
    assert.ok(!chats.history['pane-2']!.includes('a-1'), 'the closed session never reaches the remaining chat');
  });

  test('closing the focused pane when the other is a new chat leaves that new chat', async () => {
    seedLayout({ ...TWO_PANES, panes: [TWO_PANES.panes[0]!, { id: 'pane-2', projectId: 'proj-b', sessionId: null }] });
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('pane-2').dataset.project, 'proj-b'));

    fireEvent.click(within(paneOf('pane-1')).getByRole('button', { name: 'Close pane' }));
    await waitFor(() => assert.equal(state().layout.preset, 'single'));
    await waitFor(() => assert.equal(state().main.selectedProject?.projectId, 'proj-b'));
    assert.equal(state().main.selectedSession, null);
    assert.deepEqual(state().layout.panes, [{ id: 'pane-2', projectId: 'proj-b', sessionId: null }]);
    assert.ok(!chats.history['pane-2']!.includes('a-1'), 'the closed session never reaches the remaining chat');
  });

  test('a failed lookup can be retried from the pane', async () => {
    seedLayout({ ...TWO_PANES, panes: [TWO_PANES.panes[0]!, { id: 'pane-2', projectId: 'proj-b', sessionId: 'old-b' }] });
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.ok(within(paneOf('pane-2')).getByText('Session not found')));

    sessionDetails.mockImplementation(async (id: string) => (id === 'old-b' ? detailsFor('old-b', 'proj-b') : { ok: false }));
    fireEvent.click(within(paneOf('pane-2')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => assert.equal(chat('pane-2').dataset.session, 'old-b'));
  });

  test('a second new chat keeps its own draft when the first one starts a session', async () => {
    seedLayout({
      ...TWO_PANES,
      panes: [
        { id: 'pane-1', projectId: 'proj-a', sessionId: null },
        { id: 'pane-2', projectId: 'proj-a', sessionId: null },
      ],
    });
    await renderWorkspace('/');
    await waitFor(() => assert.equal((chats.props['pane-2'] as ChatStubProps | undefined)?.draftPaneId, 'pane-2'));

    chats.nextSessionId = 'new-a';
    fireEvent.click(within(chat('pane-1')).getByText('establish'));
    await waitFor(() => assert.equal(chat('pane-1').dataset.session, 'new-a'));
    assert.equal((chats.props['pane-2'] as ChatStubProps).draftPaneId, 'pane-2', 'not moved to the plain draft');
  });

  test('a pane dropped by a smaller layout takes its own draft with it', async () => {
    seedLayout({
      preset: 'cols3',
      panes: [
        { id: 'pane-1', projectId: 'proj-a', sessionId: 'a-1' },
        { id: 'pane-2', projectId: 'proj-b', sessionId: 'b-1' },
        { id: 'pane-3', projectId: 'proj-a', sessionId: null },
      ],
      focusedPaneId: 'pane-1',
      colSizes: [1 / 3, 1 / 3, 1 / 3],
    });
    writeDraftText('project:proj-a#pane-3', 'left behind');
    writeDraftText('project:proj-a', 'plain');
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.ok(chats.props['pane-3']));

    fireEvent.click(screen.getByRole('radio', { name: 'Two columns' }));
    await waitFor(() => assert.equal(state().layout.preset, 'cols2'));
    assert.equal(readDraftText('project:proj-a#pane-3'), '');
    assert.equal(readDraftText('project:proj-a'), 'plain');
  });
});

describe('opening a session in a new pane', () => {
  test('from one chat it adds a pane, focuses it and moves the URL there', async () => {
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('single').dataset.session, 'a-1'));
    act(() => {
      state().dispatch({ type: 'openInNewPane', projectId: 'proj-b', sessionId: 'b-1' });
    });
    await waitFor(() => assert.equal(state().pathname, '/session/b-1'));
    assert.equal(state().layout.focusedPaneId, 'pane-2', 'the URL session does not take focus back');
    assert.equal(chat('pane-2').dataset.session, 'b-1');
    assert.equal(chat('pane-1').dataset.session, 'a-1');
  });
});

describe('empty pane', () => {
  test('starts a new chat in the chosen project, defaulting to the selected one', async () => {
    seedLayout({ ...TWO_PANES, panes: [TWO_PANES.panes[0]!, { id: 'pane-2', projectId: null, sessionId: null }] });
    await renderWorkspace('/session/a-1');
    const pane = await waitFor(() => paneOf('pane-2'));
    const select = within(pane).getByRole('combobox', { name: 'Project' }) as HTMLSelectElement;
    await waitFor(() => assert.equal(select.value, 'proj-a'));

    fireEvent.change(select, { target: { value: 'proj-b' } });
    fireEvent.click(within(pane).getByRole('button', { name: 'Start new chat' }));
    await waitFor(() => assert.equal(chat('pane-2').dataset.project, 'proj-b'));
    assert.equal(chat('pane-2').dataset.session, '');
    assert.equal(state().layout.focusedPaneId, 'pane-2');
  });

  test('its Close button closes the pane', async () => {
    seedLayout({ ...TWO_PANES, panes: [TWO_PANES.panes[0]!, { id: 'pane-2', projectId: null, sessionId: null }] });
    await renderWorkspace('/session/a-1');
    const pane = await waitFor(() => paneOf('pane-2'));
    const closeButtons = within(pane).getAllByRole('button', { name: 'Close pane' });
    fireEvent.click(closeButtons.at(-1)!);
    await waitFor(() => assert.equal(state().layout.preset, 'single'));
  });
});

describe('compact mode', () => {
  test('on a phone only the focused pane shows, with a chip per pane; the others stay mounted', async () => {
    harness.isMobile = true;
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(state().isCompact, true));
    assert.equal(paneOf('pane-1').classList.contains('hidden'), false);
    assert.equal(paneOf('pane-2').classList.contains('hidden'), true);
    assert.equal(chat('pane-2').dataset.session, 'b-1', 'hidden, not unmounted');
    assert.equal(screen.queryByRole('button', { name: 'Close pane' }), null, 'no pane headers');

    const chips = chipButtons();
    assert.deepEqual(chips.map((chip) => chip.textContent?.trim().slice(0, 1)), ['1', '2']);
    assert.equal(chips[0]!.getAttribute('aria-current'), 'true');

    fireEvent.click(chips[1]!);
    await waitFor(() => assert.equal(paneOf('pane-2').classList.contains('hidden'), false));
    assert.equal(paneOf('pane-1').classList.contains('hidden'), true);
    assert.deepEqual(chats.mounts, { 'pane-1': 1, 'pane-2': 1 });
    assert.deepEqual(chats.unmounts, {});
  });

  test('a hidden pane waiting for approval shows ⚠ on its chip', async () => {
    harness.isMobile = true;
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(state().isCompact, true));
    act(() => {
      pending.bySession['b-1'] = [{ requestId: 'r1', toolName: 'Bash' } as PendingPermissionRequest];
      for (const listener of pending.listeners) listener();
    });
    const chips = chipButtons();
    assert.ok(within(chips[1]!).getByRole('img', { name: 'Waiting for approval' }));
    assert.equal(within(chips[0]!).queryByRole('img', { name: 'Waiting for approval' }), null);
  });

  test('narrow panes go compact; wide ones stay side by side', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.ok(chats.props['pane-2']));
    resizeTo(700);
    await waitFor(() => assert.equal(state().isCompact, true));
    resizeTo(1400);
    await waitFor(() => assert.equal(state().isCompact, false));
    act(() => {
      state().dispatch({ type: 'setPreset', preset: 'cols3' });
    });
    assert.equal(state().isCompact, false, '1400 / 3 panes is wide enough');
    assert.equal(screen.queryByRole('group', { name: 'Open chats' }), null);
  });

  test('one chat is never compact', async () => {
    harness.isMobile = true;
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(chat('single').dataset.session, 'a-1'));
    assert.equal(state().isCompact, false);
    assert.equal(screen.queryByRole('group', { name: 'Open chats' }), null);
  });

  test('a chip\'s close button closes its pane', async () => {
    harness.isMobile = true;
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.equal(state().isCompact, true));
    fireEvent.click(screen.getByRole('button', { name: 'Close pane 2' }));
    await waitFor(() => assert.equal(state().layout.preset, 'single'));
    assert.equal(state().isCompact, false);
  });

  test('a hidden tab reporting zero width does not leave compact mode', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-1');
    await waitFor(() => assert.ok(chats.props['pane-2']));
    resizeTo(700);
    await waitFor(() => assert.equal(state().isCompact, true));
    resizeTo(0);
    assert.equal(state().isCompact, true);
  });
});

describe('deep links into a saved split', () => {
  test('a session URL not in any pane still fills the focused pane', async () => {
    seedLayout(TWO_PANES);
    await renderWorkspace('/session/a-2');
    await waitFor(() => assert.equal(chat('pane-1').dataset.session, 'a-2'));
    assert.equal(chat('pane-2').dataset.session, 'b-1');
    assert.equal(state().pathname, '/session/a-2');
  });
});
