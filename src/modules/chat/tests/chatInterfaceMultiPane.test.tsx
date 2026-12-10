import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useImperativeHandle, type Ref } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import '@/modules/i18n';
import { PaletteOpsProvider, usePaletteOps } from '@/modules/command-palette';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { RealtimeIngestionContext } from '@/modules/chat/realtime/RealtimeIngestionContext';
import { useRealtimeIngestion } from '@/modules/chat/realtime/useRealtimeIngestion';
import {
  SessionProtectionProvider,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import type { Project, ProjectSession, ServerEvent } from '@/shared/types';
import { readDraftText, resetChatDrafts } from '@/shared/chatDrafts';
import { readSelectedProvider, writeSelectedProvider } from '@/shared/selectedProvider';

/**
 * Several ChatInterface instances side by side, as split panes mount them.
 * The hooks under test are real: ChatInterface's own state hooks, the
 * ingestion core and session store, the palette registry and the protection
 * provider. Only REST, the socket (a fake that hands each frame to every
 * subscriber), and the two heavy renderers are stand-ins.
 */

const socket = vi.hoisted(() => {
  const listeners = new Set<(event: unknown) => void>();
  const sent: Array<Record<string, unknown>> = [];
  return {
    listeners,
    sent,
    subscribe: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sendMessage: (message: unknown) => {
      sent.push(message as Record<string, unknown>);
    },
  };
});

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: socket.subscribe, sendMessage: socket.sendMessage, ws: {} }),
}));

const failedResponse = vi.hoisted(() => () => Promise.resolve({ ok: false, status: 404, json: async () => ({}) }));
// Every REST call, at any depth (`api.providers.models(...)`), answers 404.
const restApi = vi.hoisted(() => {
  const make = (): unknown =>
    new Proxy(() => {}, {
      get: (_target, key) => (key === 'then' ? undefined : make()),
      apply: () => Promise.resolve({ ok: false, status: 404, json: async () => ({}) }),
    });
  return make();
});
vi.mock('@/shared/api', () => ({ api: restApi, authenticatedFetch: failedResponse }));
vi.mock('@/modules/task-master', () => ({
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({ default: () => null }));
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: () => null }));

/** The composer's textarea and what this test reads from it; the real composer UI is heavy. */
vi.mock('@/modules/chat/composer/ChatComposer', () => ({
  default: (props: {
    input: string;
    textareaRef: Ref<HTMLTextAreaElement>;
    onInputChange: (event: unknown) => void;
    permissionMode: string;
    limitProvider: string;
    isLoading: boolean;
    tokenBudget: { used?: number } | null;
    onSelectPermissionMode: (mode: string) => void;
    onSubmit: (event: unknown) => void;
  }) => (
    <div
      data-testid="composer"
      data-permission-mode={props.permissionMode}
      data-provider={props.limitProvider}
      data-loading={String(props.isLoading)}
      data-token-used={props.tokenBudget?.used ?? ''}
    >
      <textarea
        aria-label="message"
        ref={props.textareaRef}
        value={props.input}
        onChange={props.onInputChange}
      />
      <button type="button" onClick={() => props.onSelectPermissionMode('bypassPermissions')}>bypass</button>
      <button type="button" onClick={(event) => props.onSubmit(event)}>send</button>
    </div>
  ),
}));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const FAKE_WS = {} as WebSocket;
const projectA: Project = { projectId: 'proj-a', displayName: 'A', fullPath: '/a', path: '/a' };
const projectB: Project = { projectId: 'proj-b', displayName: 'B', fullPath: '/b', path: '/b' };

type PaneSpec = {
  key: string;
  project: Project;
  session: ProjectSession | null;
  isFocusedPane?: boolean;
  paneId?: string;
  draftPaneId?: string | null;
  onActivatePane?: () => void;
  newSessionTrigger?: number;
};

const paletteProbe: { current: ReturnType<typeof usePaletteOps> | null } = { current: null };

function PaletteProbe({ handle }: { handle: Ref<ReturnType<typeof usePaletteOps>> }) {
  const ops = usePaletteOps();
  useImperativeHandle(handle, () => ops, [ops]);
  return null;
}

const storeProbe: { current: ReturnType<typeof useSessionStore> | null } = { current: null };

/** What WorkspaceMain provides: one session store and one ingestion core for every chat view. */
function Workspace({ panes }: { panes: PaneSpec[] }) {
  const sessionStore = useSessionStore();
  storeProbe.current = sessionStore;
  const actions = useSessionProtectionActions();
  const ingestion = useRealtimeIngestion({
    subscribe: socket.subscribe as (listener: (event: ServerEvent) => void) => () => void,
    sessionStore,
    onSessionProcessing: actions.markSessionProcessing,
    onSessionIdle: actions.markSessionIdle,
    onSessionBackground: actions.markSessionBackground,
    getSessionActivity: actions.getSessionActivity,
  });
  return (
    <RealtimeIngestionContext.Provider value={ingestion}>
      {panes.map((pane) => (
        <div key={pane.key} data-testid={`pane-${pane.key}`}>
          <ChatInterface
            isActive
            selectedProject={pane.project}
            selectedSession={pane.session}
            ws={FAKE_WS}
            sendMessage={socket.sendMessage}
            sessionStore={sessionStore}
            isFocusedPane={pane.isFocusedPane}
            paneId={pane.paneId}
            draftPaneId={pane.draftPaneId}
            onActivatePane={pane.onActivatePane}
            newSessionTrigger={pane.newSessionTrigger}
          />
        </div>
      ))}
    </RealtimeIngestionContext.Provider>
  );
}

function renderPanes(panes: PaneSpec[]) {
  const view = render(
    <SessionProtectionProvider>
      <PaletteOpsProvider>
        <PaletteProbe handle={paletteProbe as Ref<ReturnType<typeof usePaletteOps>>} />
        <Workspace panes={panes} />
      </PaletteOpsProvider>
    </SessionProtectionProvider>,
  );
  return {
    ...view,
    rerenderPanes: (next: PaneSpec[]) =>
      view.rerender(
        <SessionProtectionProvider>
          <PaletteOpsProvider>
            <PaletteProbe handle={paletteProbe as Ref<ReturnType<typeof usePaletteOps>>} />
            <Workspace panes={next} />
          </PaletteOpsProvider>
        </SessionProtectionProvider>,
      ),
  };
}

const composerIn = (key: string) =>
  screen.getByTestId(`pane-${key}`).querySelector('[data-testid="composer"]') as HTMLElement;

const emit = (frame: Record<string, unknown>) => {
  act(() => {
    for (const listener of [...socket.listeners]) listener(frame);
  });
};

/** Puts a session into an interruptible run through the real path: the subscribe ack. */
const startRun = (sessionId: string) => emit({ kind: 'chat_subscribed', sessionId, isProcessing: true });

const abortsFor = (sessionId: string) =>
  socket.sent.filter((message) => message.type === 'chat.abort' && message.sessionId === sessionId).length;

const pressEscape = () => {
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  });
};

const textareaIn = (key: string) =>
  screen.getByTestId(`pane-${key}`).querySelector('textarea') as HTMLTextAreaElement;

const subscribesFor = (sessionId: string) =>
  socket.sent.filter(
    (message) =>
      message.type === 'chat.subscribe'
      && (message.sessions as Array<{ sessionId: string }>).some((entry) => entry.sessionId === sessionId),
  ).length;

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(failedResponse));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  socket.sent.length = 0;
  socket.listeners.clear();
  localStorage.clear();
  resetChatDrafts();
  paletteProbe.current = null;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('one chat view (current behaviour)', () => {
  test('mount sends one chat.subscribe for the session', () => {
    renderPanes([{ key: 'a', project: projectA, session: { id: 'sa', __provider: 'claude' } }]);
    assert.equal(subscribesFor('sa'), 1);
  });

  test('a palette insert lands in the composer', () => {
    renderPanes([{ key: 'a', project: projectA, session: { id: 'sa', __provider: 'claude' } }]);
    act(() => {
      paletteProbe.current?.insertComposerText?.('hello');
    });
    assert.equal(textareaIn('a').value, 'hello');
  });

  test('Escape aborts an interruptible run once', () => {
    renderPanes([{ key: 'a', project: projectA, session: { id: 'sa', __provider: 'claude' } }]);
    startRun('sa');
    assert.equal(composerIn('a').dataset.loading, 'true');
    pressEscape();
    assert.equal(abortsFor('sa'), 1);
  });

  test('a newSessionTrigger bump resets the view to a new chat', () => {
    const pane = { key: 'a', project: projectA, session: { id: 'sa', __provider: 'claude' } as ProjectSession, newSessionTrigger: 0 };
    const view = renderPanes([pane]);
    emit({ kind: 'status', text: 'token_budget', sessionId: 'sa', tokenBudget: { used: 42, total: 100 } });
    assert.equal(composerIn('a').dataset.tokenUsed, '42');
    view.rerenderPanes([{ ...pane, newSessionTrigger: 1 }]);
    assert.equal(composerIn('a').dataset.tokenUsed, '');
  });

  test('a session of another provider becomes the global selected provider', () => {
    writeSelectedProvider('claude');
    renderPanes([{ key: 'a', project: projectA, session: { id: 'sa', __provider: 'codex' } }]);
    assert.equal(readSelectedProvider(), 'codex');
  });

  test('a sessionless chat keeps its draft under the project scope', () => {
    renderPanes([{ key: 'a', project: projectA, session: null }]);
    fireEvent.change(textareaIn('a'), { target: { value: 'draft text' } });
    assert.equal(readDraftText('project:proj-a'), 'draft text');
  });
});

describe('several chat views', () => {
  const sessionA = { id: 'sa', __provider: 'claude' } as ProjectSession;
  const sessionB = { id: 'sb', __provider: 'claude' } as ProjectSession;

  test('Escape aborts only the focused pane that holds DOM focus', () => {
    const panes: PaneSpec[] = [
      { key: 'a', project: projectA, session: sessionA, isFocusedPane: true, paneId: 'pane-1' },
      { key: 'b', project: projectB, session: sessionB, isFocusedPane: false, paneId: 'pane-2' },
    ];
    const view = renderPanes(panes);
    startRun('sa');
    startRun('sb');

    act(() => textareaIn('a').focus());
    pressEscape();
    assert.deepEqual([abortsFor('sa'), abortsFor('sb')], [1, 0]);

    view.rerenderPanes([{ ...panes[0]!, isFocusedPane: false }, { ...panes[1]!, isFocusedPane: true }]);
    act(() => textareaIn('b').focus());
    pressEscape();
    assert.deepEqual([abortsFor('sa'), abortsFor('sb')], [1, 1]);

    // Focus state says A, but the keyboard focus sits in B: nobody aborts.
    view.rerenderPanes(panes);
    act(() => textareaIn('b').focus());
    pressEscape();
    assert.deepEqual([abortsFor('sa'), abortsFor('sb')], [1, 1]);
  });

  test('a palette insert goes to the focused pane only', () => {
    // The focused pane registers first, so a later unfocused registration must not win.
    renderPanes([
      { key: 'a', project: projectA, session: sessionA, isFocusedPane: true, paneId: 'pane-1' },
      { key: 'b', project: projectB, session: sessionB, isFocusedPane: false, paneId: 'pane-2' },
    ]);
    act(() => {
      paletteProbe.current?.insertComposerText?.('to a');
    });
    assert.equal(textareaIn('a').value, 'to a');
    assert.equal(textareaIn('b').value, '');
  });

  test('a palette insert follows the focus when it moves to another pane', () => {
    const panes: PaneSpec[] = [
      { key: 'a', project: projectA, session: sessionA, isFocusedPane: true, paneId: 'pane-1' },
      { key: 'b', project: projectB, session: sessionB, isFocusedPane: false, paneId: 'pane-2' },
    ];
    const view = renderPanes(panes);
    view.rerenderPanes([{ ...panes[0]!, isFocusedPane: false }, { ...panes[1]!, isFocusedPane: true }]);
    act(() => {
      paletteProbe.current?.insertComposerText?.('to b');
    });
    assert.equal(textareaIn('b').value, 'to b');
    assert.equal(textareaIn('a').value, '');
  });

  test('an unfocused pane tags its own message with its own provider', async () => {
    writeSelectedProvider('claude');
    renderPanes([
      { key: 'a', project: projectA, session: sessionA, isFocusedPane: true, paneId: 'pane-1' },
      { key: 'b', project: projectB, session: { id: 'sb', __provider: 'codex' }, isFocusedPane: false, paneId: 'pane-2' },
    ]);
    fireEvent.change(textareaIn('b'), { target: { value: 'hi from b' } });
    await act(async () => {
      fireEvent.click(within(screen.getByTestId('pane-b')).getByText('send'));
    });
    const userRows = (storeProbe.current?.getMessages('sb') ?? []).filter((row) => row.kind === 'text');
    assert.ok(userRows.length > 0, 'the message is shown in B');
    assert.ok(userRows.every((row) => row.provider === 'codex'));
    assert.equal(readSelectedProvider(), 'claude');
  });

  test('a new session object with the same id does not subscribe again', () => {
    const view = renderPanes([{ key: 'a', project: projectA, session: sessionA }]);
    assert.equal(subscribesFor('sa'), 1);
    view.rerenderPanes([{ key: 'a', project: { ...projectA }, session: { ...sessionA, summary: 'renamed' } }]);
    assert.equal(subscribesFor('sa'), 1);
  });

  test('an unfocused pane of another provider leaves the global provider alone', () => {
    writeSelectedProvider('claude');
    renderPanes([
      { key: 'a', project: projectA, session: sessionA, isFocusedPane: true, paneId: 'pane-1' },
      { key: 'b', project: projectB, session: { id: 'sb', __provider: 'codex' }, isFocusedPane: false, paneId: 'pane-2' },
    ]);
    assert.equal(readSelectedProvider(), 'claude');
    assert.equal(composerIn('b').dataset.provider, 'codex');
  });

  test('two new chats in one project keep separate drafts', () => {
    renderPanes([
      { key: 'a', project: projectA, session: null, isFocusedPane: true, paneId: 'pane-1' },
      { key: 'b', project: projectA, session: null, isFocusedPane: false, paneId: 'pane-2' },
    ]);
    fireEvent.change(textareaIn('a'), { target: { value: 'first' } });
    fireEvent.change(textareaIn('b'), { target: { value: 'second' } });
    assert.equal(textareaIn('a').value, 'first');
    assert.equal(textareaIn('b').value, 'second');
    assert.equal(readDraftText('project:proj-a#pane-1'), 'first');
    assert.equal(readDraftText('project:proj-a#pane-2'), 'second');
  });

  test('a pane told to use the plain draft keeps the project\'s draft from before the split', () => {
    renderPanes([
      { key: 'a', project: projectA, session: null, isFocusedPane: true, paneId: 'pane-1', draftPaneId: null },
      { key: 'b', project: projectA, session: null, isFocusedPane: false, paneId: 'pane-2', draftPaneId: 'pane-2' },
    ]);
    fireEvent.change(textareaIn('a'), { target: { value: 'kept' } });
    fireEvent.change(textareaIn('b'), { target: { value: 'own' } });
    assert.equal(readDraftText('project:proj-a'), 'kept');
    assert.equal(readDraftText('project:proj-a#pane-2'), 'own');
  });

  test('sending from one new chat leaves the other pane\'s draft alone', async () => {
    renderPanes([
      { key: 'a', project: projectA, session: null, isFocusedPane: true, paneId: 'pane-1' },
      { key: 'b', project: projectA, session: null, isFocusedPane: false, paneId: 'pane-2' },
    ]);
    fireEvent.change(textareaIn('a'), { target: { value: 'first' } });
    fireEvent.change(textareaIn('b'), { target: { value: 'second' } });
    await act(async () => {
      fireEvent.click(within(screen.getByTestId('pane-a')).getByText('send'));
    });
    assert.equal(textareaIn('b').value, 'second');
    assert.equal(readDraftText('project:proj-a#pane-2'), 'second');
  });

  test('a new chat opened in a pane does not inherit bypass permissions', () => {
    localStorage.setItem('permissionMode-last-claude', 'bypassPermissions');
    writeSelectedProvider('claude');
    renderPanes([{ key: 'a', project: projectA, session: null, paneId: 'pane-1' }]);
    assert.equal(composerIn('a').dataset.permissionMode, 'default');
  });

  test('without a pane id a new chat still inherits the provider-wide mode', () => {
    localStorage.setItem('permissionMode-last-claude', 'bypassPermissions');
    writeSelectedProvider('claude');
    renderPanes([{ key: 'a', project: projectA, session: null }]);
    assert.equal(composerIn('a').dataset.permissionMode, 'bypassPermissions');
  });

  test('a mode picked in a pane\'s new chat sticks when its session arrives', () => {
    writeSelectedProvider('claude');
    const pane = { key: 'a', project: projectA, session: null, paneId: 'pane-1' } as PaneSpec;
    const view = renderPanes([pane]);
    fireEvent.click(screen.getByText('bypass'));
    assert.equal(composerIn('a').dataset.permissionMode, 'bypassPermissions');
    view.rerenderPanes([{ ...pane, session: { id: 'new-1', __provider: 'claude' } }]);
    assert.equal(composerIn('a').dataset.permissionMode, 'bypassPermissions');
  });

  test('pointer-down in a pane activates it', () => {
    const activateB = vi.fn();
    renderPanes([
      { key: 'a', project: projectA, session: sessionA, isFocusedPane: true, paneId: 'pane-1' },
      { key: 'b', project: projectB, session: sessionB, isFocusedPane: false, paneId: 'pane-2', onActivatePane: activateB },
    ]);
    fireEvent.pointerDown(textareaIn('b'));
    assert.equal(activateB.mock.calls.length, 1);
    fireEvent.keyDown(textareaIn('b'), { key: 'a' });
    assert.equal(activateB.mock.calls.length, 2);
  });

  test('focus moved into a pane by code does not activate it', () => {
    const activateB = vi.fn();
    renderPanes([
      { key: 'a', project: projectA, session: sessionA, isFocusedPane: true, paneId: 'pane-1' },
      { key: 'b', project: projectB, session: sessionB, isFocusedPane: false, paneId: 'pane-2', onActivatePane: activateB },
    ]);
    act(() => textareaIn('b').focus());
    assert.equal(activateB.mock.calls.length, 0);
  });

  test('an unfocused chat never aborts on Escape, with or without a pane id', () => {
    renderPanes([{ key: 'a', project: projectA, session: sessionA, isFocusedPane: false }]);
    startRun('sa');
    pressEscape();
    assert.equal(abortsFor('sa'), 0);
  });

  test('a mode picked in a pane\'s new chat is stored for its session', () => {
    writeSelectedProvider('claude');
    const pane = { key: 'a', project: projectA, session: null, paneId: 'pane-1' } as PaneSpec;
    const view = renderPanes([pane]);
    fireEvent.click(screen.getByText('bypass'));
    view.rerenderPanes([{ ...pane, session: { id: 'new-2', __provider: 'claude' } }]);
    assert.equal(localStorage.getItem('permissionMode-new-2'), 'bypassPermissions');
  });
});
