import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import type { ConversationSearchResults, Project } from '@/shared/types';

/** The project dropdown limits the conversation list to one project through the server, and its search results on the client. */

const recentConversations = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    recentConversations: (args: unknown) => recentConversations(args),
    archivedProjects: () => Promise.resolve({ ok: true, json: async () => ({ data: { projects: [] } }) }),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
  },
}));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');
const { filterConversationSearch } = await import('@/modules/sidebar/utils/providerFilter');

const t = ((key: string) => key) as unknown as TFunction;

const project = (projectId: string): Project => ({
  projectId,
  path: `/work/${projectId}`,
  fullPath: `/work/${projectId}`,
  displayName: projectId,
  isStarred: false,
  sessions: [],
  sessionMeta: { hasMore: false, total: 0 },
});

const page = () => Promise.resolve({
  ok: true,
  json: async () => ({ data: { conversations: [], total: 0, hasMore: false } }),
});

const renderController = (projects: Project[]) => renderHook(
  ({ projects: current }: { projects: Project[] }) => useSidebarController({
    projects: current,
    selectedProject: null,
    selectedSession: null,
    activeSessions: new Set<string>(),
    backgroundSessionIds: new Set<string>(),
    isLoading: false,
    isMobile: false,
    t,
    onRefresh: vi.fn(),
    onProjectSelect: vi.fn(),
    onSessionSelect: vi.fn(),
    setCurrentProject: vi.fn(),
    setSidebarVisible: vi.fn(),
    sidebarVisible: true,
  }),
  { initialProps: { projects } },
);

beforeEach(() => {
  recentConversations.mockReset();
  recentConversations.mockImplementation(page);
});

test('the conversation list opens on all projects and asks for one project once it is chosen', async () => {
  const { result } = renderController([project('a'), project('b')]);
  await waitFor(() => assert.equal(recentConversations.mock.calls.length, 1));
  assert.equal(result.current.projectFilter, null);
  assert.equal(recentConversations.mock.calls[0][0].projectId, undefined);

  act(() => result.current.setProjectFilter('b'));
  await waitFor(() => assert.equal(recentConversations.mock.calls.length, 2));
  assert.equal(result.current.projectFilter, 'b');
  assert.equal(recentConversations.mock.calls[1][0].projectId, 'b');

  act(() => result.current.setProjectFilter(null));
  await waitFor(() => assert.equal(recentConversations.mock.calls.length, 3));
  assert.equal(recentConversations.mock.calls[2][0].projectId, undefined);
});

test('the filter falls back to all projects when its project leaves the list', async () => {
  const { result, rerender } = renderController([project('a'), project('b')]);
  act(() => result.current.setProjectFilter('b'));
  assert.equal(result.current.projectFilter, 'b');

  rerender({ projects: [project('a')] });
  await waitFor(() => assert.equal(result.current.projectFilter, null));
});

test('search results are cut to the chosen project, and to the provider as well', () => {
  const results: ConversationSearchResults = {
    query: 'x',
    totalMatches: 2,
    titleResults: [
      { sessionId: 's1', provider: 'claude', projectId: 'a', projectDisplayName: 'a', sessionTitle: 'one', lastActivity: null },
      { sessionId: 's2', provider: 'codex', projectId: 'b', projectDisplayName: 'b', sessionTitle: 'two', lastActivity: null },
    ],
    results: [
      { projectId: 'a', projectName: 'a', projectDisplayName: 'a', sessions: [{ sessionId: 's1', provider: 'claude', sessionSummary: 'one', matches: [{ provider: 'claude' }] }] },
      { projectId: 'b', projectName: 'b', projectDisplayName: 'b', sessions: [{ sessionId: 's2', provider: 'codex', sessionSummary: 'two', matches: [{ provider: 'codex' }] }] },
    ],
  } as unknown as ConversationSearchResults;

  const onlyB = filterConversationSearch(results, 'all', 'b');
  assert.deepEqual(onlyB?.titleResults.map((row) => row.sessionId), ['s2']);
  assert.deepEqual(onlyB?.results.map((row) => row.projectId), ['b']);

  assert.equal(filterConversationSearch(results, 'all', null), results);
  const none = filterConversationSearch(results, 'claude', 'b');
  assert.deepEqual(none?.titleResults, []);
  assert.deepEqual(none?.results, []);
});
