import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * The seams split chat panes need from the projects state: registering a
 * session without selecting it, resolving a session to its owning project
 * without touching the selection, and skipping attention marks for every
 * session that is on screen.
 */

const projectsResponse = vi.fn();
const sessionDetails = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: (id: string) => sessionDetails(id),
    projectSessions: () => Promise.resolve({ ok: false }),
  },
}));

const buildProject = (projectId: string, sessions: ProjectSession[]): Project => ({
  projectId,
  path: `/${projectId}`,
  fullPath: `/${projectId}`,
  displayName: projectId.toUpperCase(),
  isStarred: false,
  sessions,
  sessionMeta: { hasMore: true, total: sessions.length + 10 },
});

const PROJECT_A = buildProject('proj-a', [{ id: 'a-1', summary: 'A one', __provider: 'claude' } as ProjectSession]);
const PROJECT_B = buildProject('proj-b', [{ id: 'b-1', summary: 'B one', __provider: 'claude' } as ProjectSession]);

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

function upsertFor(sessionId: string, projectId: string) {
  return {
    kind: 'session_upserted',
    sessionId,
    provider: 'claude',
    session: { id: sessionId, summary: 'updated', messageCount: 1, lastActivity: '2026-12-10T00:00:00.000Z' },
    project: { projectId, path: `/${projectId}`, fullPath: `/${projectId}`, displayName: projectId, isStarred: false },
    timestamp: '2026-12-10T00:00:00.000Z',
  };
}

type RenderOptions = {
  sessionId?: string;
  visibleSessionIds?: ReadonlySet<string>;
  onSessionRemoved?: (sessionId: string) => void;
  onProjectRemoved?: (projectId: string) => void;
  isSessionProcessing?: (sessionId: string | null | undefined) => boolean;
};

async function renderProjectsState(options: RenderOptions = {}) {
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const navigate = vi.fn();
  const view = renderHook(
    (props: RenderOptions) =>
      useProjectsState({
        sessionId: props.sessionId,
        navigate: navigate as never,
        subscribe: (listener: ServerEventListener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        isMobile: false,
        isSessionProcessing: props.isSessionProcessing ?? (() => false),
        visibleSessionIds: props.visibleSessionIds,
        onSessionRemoved: props.onSessionRemoved,
        onProjectRemoved: props.onProjectRemoved,
      }),
    { initialProps: options },
  );
  await waitFor(() => assert.equal(view.result.current.projects.length, 2));
  return { ...view, navigate };
}

beforeEach(() => {
  localStorage.clear();
  listeners.clear();
  projectsResponse.mockReset();
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [PROJECT_A, PROJECT_B] });
  sessionDetails.mockReset();
  sessionDetails.mockResolvedValue({ ok: false });
});

afterEach(() => {
  vi.resetModules();
});

describe('current behaviour', () => {
  test('registerOptimisticSession adds the session and selects it', async () => {
    const { result } = await renderProjectsState();
    act(() => {
      result.current.registerOptimisticSession({ sessionId: 'new-1', provider: 'claude', project: PROJECT_A });
    });
    assert.ok(result.current.projects[0]!.sessions!.some((session) => session.id === 'new-1'));
    assert.equal(result.current.selectedSession?.id, 'new-1');
  });

  test('a deep link outside the loaded page resolves through sessionDetails and selects the owner', async () => {
    sessionDetails.mockResolvedValue(detailsFor('old-b', 'proj-b'));
    const { result } = await renderProjectsState({ sessionId: 'old-b' });
    await waitFor(() => assert.equal(result.current.selectedSession?.id, 'old-b'));
    assert.equal(result.current.selectedProject?.projectId, 'proj-b');
    assert.equal(result.current.selectedSession?.__projectId, 'proj-b');
    assert.deepEqual(sessionDetails.mock.calls, [['old-b']]);
  });

  test('an upsert marks attention for other sessions but not the selected one', async () => {
    const { result } = await renderProjectsState({ sessionId: 'a-1' });
    await waitFor(() => assert.equal(result.current.selectedSession?.id, 'a-1'));
    act(() => {
      emit(upsertFor('a-1', 'proj-a'));
      emit(upsertFor('b-1', 'proj-b'));
    });
    const attention = result.current.sidebarSharedProps.attentionSessionIds;
    assert.equal(attention.has('a-1'), false);
    assert.equal(attention.has('b-1'), true);
  });
});

describe('pane seams', () => {
  test('registerOptimisticSession with select:false adds the session without selecting it', async () => {
    // No URL session: nothing would re-assert the selection behind the call's back.
    const { result } = await renderProjectsState();
    act(() => {
      result.current.handleProjectSelect(PROJECT_A);
    });
    act(() => {
      result.current.registerOptimisticSession(
        { sessionId: 'new-b', provider: 'claude', project: PROJECT_B },
        { select: false },
      );
    });
    const projectB = result.current.projects.find((project) => project.projectId === 'proj-b');
    assert.ok(projectB?.sessions?.some((session) => session.id === 'new-b'));
    assert.equal(result.current.selectedSession, null);
    assert.equal(result.current.selectedProject?.projectId, 'proj-a');
  });

  test('resolveSession finds a loaded session without a request', async () => {
    const { result } = await renderProjectsState();
    const resolved = await result.current.resolveSession('b-1');
    assert.equal(resolved?.project.projectId, 'proj-b');
    assert.equal(resolved?.session.id, 'b-1');
    assert.equal(resolved?.session.__projectId, 'proj-b');
    assert.equal(sessionDetails.mock.calls.length, 0);
  });

  test('resolveSession shares one request for concurrent calls and caches the result', async () => {
    let release: (value: unknown) => void = () => {};
    sessionDetails.mockImplementation(
      () => new Promise((resolve) => {
        release = resolve;
      }),
    );
    const { result } = await renderProjectsState();
    const first = result.current.resolveSession('old-b');
    const second = result.current.resolveSession('old-b');
    release(detailsFor('old-b', 'proj-b'));
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one?.project.projectId, 'proj-b');
    assert.equal(two?.session.__projectId, 'proj-b');
    assert.equal(one?.session.__projectId, one?.project.projectId);

    const third = await result.current.resolveSession('old-b');
    assert.equal(third?.project.projectId, 'proj-b');
    assert.equal(sessionDetails.mock.calls.length, 1);
  });

  test('resolveSession returns null for an unknown owner and never selects anything', async () => {
    const { result } = await renderProjectsState({ sessionId: 'a-1' });
    await waitFor(() => assert.equal(result.current.selectedSession?.id, 'a-1'));
    const resolved = await result.current.resolveSession('ghost');
    assert.equal(resolved, null);
    assert.equal(result.current.selectedSession?.id, 'a-1');

    sessionDetails.mockResolvedValue({ ok: true, json: async () => ({ data: { sessionId: 'orphan', project: null } }) });
    assert.equal(await result.current.resolveSession('orphan'), null);
  });

  test('resolveSession returns the canonical id when the lookup reports an alias', async () => {
    sessionDetails.mockResolvedValue(detailsFor('canonical-1', 'proj-a'));
    const { result } = await renderProjectsState();
    const resolved = await result.current.resolveSession('native-alias');
    assert.equal(resolved?.session.id, 'canonical-1');
  });

  test('resolveSession returns the loaded session when the lookup reports an alias of it', async () => {
    sessionDetails.mockResolvedValue(detailsFor('b-1', 'proj-b'));
    const { result } = await renderProjectsState();
    const resolved = await result.current.resolveSession('native-of-b-1');
    assert.equal(resolved?.session.id, 'b-1');
    assert.equal(resolved?.session.summary, 'B one', 'the loaded object, not a stand-in');
  });

  test('deleting a session drops its cached lookup', async () => {
    sessionDetails.mockResolvedValue(detailsFor('old-b', 'proj-b'));
    const { result } = await renderProjectsState();
    await result.current.resolveSession('old-b');
    await result.current.resolveSession('old-b');
    assert.equal(sessionDetails.mock.calls.length, 1, 'cached');

    act(() => {
      result.current.handleSessionDelete('old-b');
    });
    sessionDetails.mockResolvedValue({ ok: false });
    assert.equal(await result.current.resolveSession('old-b'), null);
    assert.equal(sessionDetails.mock.calls.length, 2);
  });

  test('returning to a deep-linked session asks the server again', async () => {
    sessionDetails.mockResolvedValue(detailsFor('old-b', 'proj-b'));
    const { result, rerender } = await renderProjectsState({ sessionId: 'old-b' });
    await waitFor(() => assert.equal(result.current.selectedSession?.id, 'old-b'));
    rerender({ sessionId: 'a-1' });
    await waitFor(() => assert.equal(result.current.selectedSession?.id, 'a-1'));
    sessionDetails.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: { sessionId: 'old-b', summary: 'renamed', project: { projectId: 'proj-b', path: '/proj-b', fullPath: '/proj-b', displayName: 'proj-b' } },
      }),
    });
    rerender({ sessionId: 'old-b' });
    await waitFor(() => assert.equal(result.current.selectedSession?.summary, 'renamed'));
    assert.equal(sessionDetails.mock.calls.length, 2);
  });

  test('sessions shown in panes are not marked for attention', async () => {
    const visible = new Set(['b-1']);
    const { result } = await renderProjectsState({ sessionId: 'a-1', visibleSessionIds: visible });
    await waitFor(() => assert.equal(result.current.selectedSession?.id, 'a-1'));
    act(() => {
      emit(upsertFor('b-1', 'proj-b'));
    });
    assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has('b-1'), false);
  });

  test('a session that becomes visible loses its attention mark', async () => {
    const { result, rerender } = await renderProjectsState({ sessionId: 'a-1' });
    await waitFor(() => assert.equal(result.current.selectedSession?.id, 'a-1'));
    act(() => {
      emit(upsertFor('b-1', 'proj-b'));
    });
    assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has('b-1'), true);
    rerender({ sessionId: 'a-1', visibleSessionIds: new Set(['b-1']) });
    await waitFor(() => assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has('b-1'), false));
  });

  test('an on-disk change to a visible session bumps its transcript signal; others do not', async () => {
    const visible = new Set(['b-1']);
    const { result } = await renderProjectsState({ sessionId: 'a-1', visibleSessionIds: visible });
    await waitFor(() => assert.equal(result.current.selectedSession?.id, 'a-1'));
    assert.deepEqual(result.current.sessionTranscriptUpdates, {});
    act(() => {
      emit(upsertFor('b-1', 'proj-b'));
    });
    assert.equal(result.current.sessionTranscriptUpdates['b-1'], 1);
    act(() => {
      emit(upsertFor('b-1', 'proj-b'));
      emit(upsertFor('a-1', 'proj-a'));
      emit(upsertFor('hidden-1', 'proj-a'));
    });
    assert.equal(result.current.sessionTranscriptUpdates['b-1'], 2);
    assert.equal(result.current.sessionTranscriptUpdates['a-1'], 1, 'the selected session counts too');
    assert.equal(result.current.sessionTranscriptUpdates['hidden-1'], undefined);
  });

  test('a running visible session gets no transcript signal', async () => {
    const { result } = await renderProjectsState({
      sessionId: 'a-1',
      visibleSessionIds: new Set(['b-1']),
      isSessionProcessing: (id) => id === 'b-1',
    });
    await waitFor(() => assert.equal(result.current.selectedSession?.id, 'a-1'));
    act(() => {
      emit(upsertFor('b-1', 'proj-b'));
    });
    assert.equal(result.current.sessionTranscriptUpdates['b-1'], undefined);
  });

  test('deleting a session or a project reports it', async () => {
    const onSessionRemoved = vi.fn();
    const onProjectRemoved = vi.fn();
    const { result } = await renderProjectsState({ onSessionRemoved, onProjectRemoved });
    act(() => {
      result.current.handleSessionDelete('b-1');
    });
    assert.deepEqual(onSessionRemoved.mock.calls, [['b-1']]);
    act(() => {
      result.current.handleProjectDelete('proj-b');
    });
    assert.deepEqual(onProjectRemoved.mock.calls, [['proj-b']]);
  });
});

describe('findLoadedSession', () => {
  test('finds a session in its project with the provider and project stamped', async () => {
    const { findLoadedSession } = await import('@/modules/project-workspace/utils/loadedSessions');
    const session = findLoadedSession([PROJECT_A, PROJECT_B], 'proj-b', 'b-1');
    assert.equal(session?.id, 'b-1');
    assert.equal(session?.__projectId, 'proj-b');
    assert.equal(session?.__provider, 'claude');
    assert.equal(findLoadedSession([PROJECT_A, PROJECT_B], 'proj-a', 'b-1'), null, 'only in the named project');
    assert.equal(findLoadedSession([PROJECT_A], 'proj-a', 'nope'), null);
  });
});
