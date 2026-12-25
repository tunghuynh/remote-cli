import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { reportInjectResult } from '@/modules/chat/utils/midTurnInject';
import { clearQueuedMessage, readQueuedMessage } from '@/shared/chatDrafts';
import type { ChatMessage, PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * Sending while the agent works: when the provider can read a message in the
 * running turn, the message goes there (`chat.inject`) and shows in the
 * conversation once the server accepts it. If the turn had just ended the
 * server refuses and the message is queued for the next turn instead, so it is
 * never lost. Providers without the capability, and slash commands, queue.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION: ProjectSession = { id: 'session-1' };

const render = (supportsMidTurnInject: boolean) => {
  const sent: Array<Record<string, unknown>> = [];
  const added: ChatMessage[] = [];
  const view = renderHook(() =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: SESSION,
      currentSessionId: SESSION.id,
      provider: 'claude',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading: true,
      supportsMidTurnInject,
      canAbortSession: true,
      tokenBudget: null,
      sendMessage: (message) => { sent.push(message as Record<string, unknown>); },
      scrollToBottom: () => undefined,
      addMessage: (message) => { added.push(message); },
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }),
  );
  return { view, sent, added, injects: () => sent.filter((message) => message.type === 'chat.inject') };
};

const submit = async (view: ReturnType<typeof render>['view'], text: string) => {
  await act(async () => { view.result.current.setInput(text); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });
};

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).includes('/api/user/drafts/queued-message') && init?.method === 'POST') {
      const { queuedMessage } = JSON.parse(String(init.body)) as { queuedMessage: unknown };
      return new Response(JSON.stringify({ success: true, queuedMessage, appended: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  clearQueuedMessage(SESSION.id);
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('a message sent while the agent works goes to the running turn and shows once accepted', async () => {
  const { view, sent, added, injects } = render(true);
  await submit(view, 'also check the tests');

  assert.equal(injects().length, 1);
  assert.equal(injects()[0].sessionId, SESSION.id);
  assert.equal(injects()[0].content, 'also check the tests');
  assert.equal(sent.filter((message) => message.type === 'chat.send').length, 0);
  assert.equal(view.result.current.input, '', 'the composer is cleared');
  assert.equal(view.result.current.queuedDraft, null, 'nothing is queued');
  assert.equal(added.length, 0, 'the message is not shown before the server accepts it');

  await act(async () => { reportInjectResult({ clientMessageId: String(injects()[0].clientMessageId), accepted: true }); });

  assert.equal(added.length, 1);
  assert.equal(added[0].type, 'user');
  assert.equal(added[0].content, 'also check the tests');
});

test('a refused message is queued for the next turn instead of being lost', async () => {
  const { view, added, injects } = render(true);
  await submit(view, 'just too late');

  await act(async () => { reportInjectResult({ clientMessageId: String(injects()[0].clientMessageId), accepted: false }); });

  assert.equal(added.length, 0);
  assert.equal(readQueuedMessage(SESSION.id)?.content, 'just too late');
  assert.equal(view.result.current.queuedDraft?.content, 'just too late');
});

test('a provider that cannot read mid-turn queues the message, as before', async () => {
  const { view, injects } = render(false);
  await submit(view, 'wait for the end');

  assert.equal(injects().length, 0);
  assert.equal(readQueuedMessage(SESSION.id)?.content, 'wait for the end');
});

test('a slash command is queued, not injected into the running turn', async () => {
  const { view, injects } = render(true);
  await submit(view, '/compact');

  assert.equal(injects().length, 0);
  assert.equal(readQueuedMessage(SESSION.id)?.content, '/compact');
});
