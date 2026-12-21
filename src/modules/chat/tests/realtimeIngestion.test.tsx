import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { onInjectResult, type InjectResult } from '@/modules/chat/utils/midTurnInject';
import {
  useIngestionPendingPermissions,
  useIngestionPendingPermissionTotal,
  useRealtimeIngestion,
  type RealtimeIngestion,
} from '@/modules/chat/realtime/useRealtimeIngestion';
import {
  SessionProtectionProvider,
  useProcessingSessions,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import type { ProjectSession, ServerEvent } from '@/shared/types';
import type * as SharedUtilsModule from '@/shared/utils';
import type * as TabChannelModule from '@/shared/transport/tab-channel';

/**
 * Locks how realtime frames reach the shared session store, the processing
 * map, the sounds and the pending-permission list. Runs the real handler, the
 * real store and the real protection provider against a fake socket that
 * hands every frame to every subscriber, as WebSocketContext does.
 */

const sounds = vi.hoisted(() => ({ notification: vi.fn(), completion: vi.fn() }));
vi.mock('@/shared/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof SharedUtilsModule>()),
  playNotificationSound: sounds.notification,
  playChatCompletionSound: sounds.completion,
}));
vi.mock('@/modules/chat/utils/pageTitleNotification', () => ({ showCompletionTitleIndicator: () => {} }));
const tabChannel = vi.hoisted(() => ({ reportPendingCount: vi.fn() }));
vi.mock('@/shared/transport/tab-channel', async (importOriginal) => ({
  ...(await importOriginal<typeof TabChannelModule>()),
  reportPendingCount: tabChannel.reportPendingCount,
}));

function createSocket() {
  const listeners = new Set<(event: ServerEvent) => void>();
  return {
    subscribe: (listener: (event: ServerEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (frame: Record<string, unknown>) => {
      act(() => {
        for (const listener of [...listeners]) listener(frame as unknown as ServerEvent);
      });
    },
  };
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <SessionProtectionProvider>{children}</SessionProtectionProvider>
);

/** One chat view of `sessionId`, wired the way ChatInterface wires the handler. */
function useView(ingestion: RealtimeIngestion, sessionId: string, isFocusedView: boolean) {
  useChatRealtimeHandlers({
    ingestion,
    isActive: true,
    isFocusedView,
    selectedSession: { id: sessionId, __provider: 'claude' } as ProjectSession,
    currentSessionId: sessionId,
    setTokenBudget: () => {},
    requestLatestMessages: async () => {},
  });
  return {
    pending: useIngestionPendingPermissions(ingestion, sessionId),
    noteSubscribe: (sid: string) => ingestion.statusCheckSentAtRef.current.set(sid, Date.now()),
  };
}

/** One ingestion core (as the workspace mounts it) and one view per session; the first view is focused. */
function mountViews(sessionIds: string[]) {
  const socket = createSocket();
  const view = renderHook(
    () => {
      const sessionStore = useSessionStore();
      const actions = useSessionProtectionActions();
      const ingestion = useRealtimeIngestion({
        subscribe: socket.subscribe,
        sessionStore,
        onSessionProcessing: actions.markSessionProcessing,
        onSessionIdle: actions.markSessionIdle,
        onSessionBackground: actions.markSessionBackground,
        getSessionActivity: actions.getSessionActivity,
      });
      const views = sessionIds.map((sessionId, index) => useView(ingestion, sessionId, index === 0));
      return {
        sessionStore,
        ingestion,
        chat: views[0]!,
        views,
        total: useIngestionPendingPermissionTotal(ingestion),
        processing: useProcessingSessions(),
        actions,
      };
    },
    { wrapper },
  );
  return { socket, result: view.result };
}

function mountSingleView(sessionId: string) {
  return mountViews([sessionId]);
}

const frame = (fields: Record<string, unknown>) => ({
  id: `f-${Math.random().toString(36).slice(2)}`,
  provider: 'claude',
  timestamp: '2026-12-10T10:00:00.000Z',
  ...fields,
});

beforeEach(() => {
  // The protection provider polls the running-sessions endpoint on mount.
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({}) })));
  sounds.notification.mockReset();
  sounds.completion.mockReset();
  tabChannel.reportPendingCount.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('mid-turn messages', () => {
  test('the server\'s answer reaches the composer and is never shown as a run error', () => {
    const results: InjectResult[] = [];
    const stop = onInjectResult((result) => results.push(result));
    const { socket, result } = mountSingleView('A');
    act(() => {
      result.current.actions.markSessionProcessing('A', { statusText: null, canInterrupt: true });
    });

    socket.emit(frame({ kind: 'inject_accepted', sessionId: 'A', clientMessageId: 'c1' }));
    socket.emit(frame({ kind: 'protocol_error', code: 'INJECT_REFUSED', error: 'turn ended', sessionId: 'A', clientMessageId: 'c2' }));
    stop();

    assert.deepEqual(results, [
      { clientMessageId: 'c1', accepted: true },
      { clientMessageId: 'c2', accepted: false },
    ]);
    // A refusal is not about the run: no error row, and the running turn keeps its spinner.
    assert.deepEqual(result.current.sessionStore.getMessages('A'), []);
    assert.ok(result.current.processing.has('A'));
  });
});

describe('one chat view', () => {
  test('text and tool_use frames are stored once each', () => {
    const { socket, result } = mountSingleView('A');
    socket.emit(frame({ kind: 'text', role: 'assistant', content: 'hello', sessionId: 'A' }));
    socket.emit(frame({ kind: 'tool_use', toolId: 't1', toolName: 'Bash', toolInput: {}, sessionId: 'A' }));
    const rows = result.current.sessionStore.getMessages('A');
    assert.equal(rows.filter((row) => row.kind === 'text').length, 1);
    assert.equal(rows.filter((row) => row.kind === 'tool_use').length, 1);
  });

  test('stream deltas build one streaming row that stream_end finalizes', () => {
    vi.useFakeTimers();
    const { socket, result } = mountSingleView('A');
    socket.emit(frame({ kind: 'stream_delta', content: 'Hel', sessionId: 'A' }));
    socket.emit(frame({ kind: 'stream_delta', content: 'lo', sessionId: 'A' }));
    act(() => {
      vi.advanceTimersByTime(150);
    });
    let rows = result.current.sessionStore.getMessages('A');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.content, 'Hello');

    socket.emit(frame({ kind: 'stream_end', sessionId: 'A' }));
    rows = result.current.sessionStore.getMessages('A');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.kind, 'text');
    assert.equal(rows[0]!.content, 'Hello');
  });

  test('a successful complete plays the completion sound once', () => {
    const { socket } = mountSingleView('A');
    socket.emit(frame({ kind: 'complete', success: true, sessionId: 'A' }));
    assert.equal(sounds.completion.mock.calls.length, 1);
  });

  test('a stale idle ack is ignored and a fresh one marks the session idle', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { socket, result } = mountSingleView('A');
    act(() => {
      result.current.chat.noteSubscribe('A');
    });
    vi.setSystemTime(2_000);
    act(() => {
      result.current.actions.markSessionProcessing('A');
    });
    socket.emit({ kind: 'chat_subscribed', sessionId: 'A', isProcessing: false });
    assert.ok(result.current.processing.has('A'), 'an ack older than the run is ignored');

    vi.setSystemTime(3_000);
    act(() => {
      result.current.chat.noteSubscribe('A');
    });
    socket.emit({ kind: 'chat_subscribed', sessionId: 'A', isProcessing: false });
    assert.equal(result.current.processing.has('A'), false);
  });

  test('a permission request is pending until it is resolved', () => {
    const { socket, result } = mountSingleView('A');
    socket.emit({ kind: 'permission_request', requestId: 'r1', toolName: 'Bash', input: {}, sessionId: 'A' });
    assert.deepEqual(result.current.chat.pending.map((request) => request.requestId), ['r1']);
    assert.equal(sounds.notification.mock.calls.length, 1);
    socket.emit({ kind: 'permission_resolved', requestId: 'r1', sessionId: 'A' });
    assert.deepEqual(result.current.chat.pending, []);
  });

  test('a frame for a session nobody views is still stored under that session', () => {
    const { socket, result } = mountSingleView('A');
    socket.emit(frame({ kind: 'text', role: 'assistant', content: 'background', sessionId: 'B' }));
    assert.equal(result.current.sessionStore.getMessages('B').length, 1);
    assert.equal(result.current.sessionStore.getMessages('A').length, 0);
  });
});

describe('two chat views over one ingestion core', () => {
  test('every frame is stored once and a completion plays one sound', () => {
    const { socket, result } = mountViews(['A', 'B']);
    socket.emit(frame({ kind: 'text', role: 'assistant', content: 'for A', sessionId: 'A' }));
    socket.emit(frame({ kind: 'text', role: 'assistant', content: 'for B', sessionId: 'B' }));
    socket.emit(frame({ kind: 'tool_use', toolId: 't1', toolName: 'Bash', toolInput: {}, sessionId: 'B' }));
    assert.deepEqual(result.current.sessionStore.getMessages('A').map((row) => row.content), ['for A']);
    assert.equal(result.current.sessionStore.getMessages('B').length, 2);

    socket.emit(frame({ kind: 'complete', success: true, sessionId: 'A' }));
    assert.equal(sounds.completion.mock.calls.length, 1);
  });

  test('interleaved streams keep each session\'s text apart', () => {
    vi.useFakeTimers();
    const { socket, result } = mountViews(['A', 'B']);
    socket.emit(frame({ kind: 'stream_delta', content: 'a1 ', sessionId: 'A' }));
    socket.emit(frame({ kind: 'stream_delta', content: 'b1 ', sessionId: 'B' }));
    socket.emit(frame({ kind: 'stream_delta', content: 'a2', sessionId: 'A' }));
    socket.emit(frame({ kind: 'stream_delta', content: 'b2', sessionId: 'B' }));
    act(() => {
      vi.advanceTimersByTime(150);
    });
    assert.deepEqual(result.current.sessionStore.getMessages('A').map((row) => row.content), ['a1 a2']);
    assert.deepEqual(result.current.sessionStore.getMessages('B').map((row) => row.content), ['b1 b2']);

    socket.emit(frame({ kind: 'stream_end', sessionId: 'A' }));
    socket.emit(frame({ kind: 'stream_delta', content: ' b3', sessionId: 'B' }));
    socket.emit(frame({ kind: 'complete', success: true, sessionId: 'B' }));
    assert.deepEqual(result.current.sessionStore.getMessages('A').map((row) => [row.kind, row.content]), [['text', 'a1 a2']]);
    assert.deepEqual(result.current.sessionStore.getMessages('B').map((row) => [row.kind, row.content]), [['text', 'b1 b2 b3']]);
  });

  test('a stale idle ack for A stays ignored while B is mounted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { socket, result } = mountViews(['A', 'B']);
    act(() => {
      result.current.chat.noteSubscribe('A');
      result.current.views[1]!.noteSubscribe('B');
    });
    vi.setSystemTime(2_000);
    act(() => {
      result.current.actions.markSessionProcessing('A');
    });
    socket.emit({ kind: 'chat_subscribed', sessionId: 'A', isProcessing: false });
    assert.ok(result.current.processing.has('A'));
  });

  test('a frame without a session id lands in the focused view only and idles no other session', () => {
    const { socket, result } = mountViews(['A', 'B']);
    act(() => {
      result.current.actions.markSessionProcessing('B');
    });
    socket.emit({ kind: 'protocol_error', code: 'BAD_REQUEST', error: 'nope' });
    assert.deepEqual(result.current.sessionStore.getMessages('A').map((row) => row.kind), ['error']);
    assert.equal(result.current.sessionStore.getMessages('B').length, 0);
    assert.ok(result.current.processing.has('B'), 'the other session keeps running');
  });

  test('a prompt for unfocused B is pending under B and counted in the total', () => {
    const { socket, result } = mountViews(['A', 'B']);
    socket.emit({ kind: 'permission_request', requestId: 'rb', toolName: 'Bash', input: {}, sessionId: 'B' });
    assert.equal(result.current.views[1]!.pending.length, 1);
    assert.equal(result.current.chat.pending.length, 0);
    assert.equal(result.current.total, 1);
    assert.equal(sounds.notification.mock.calls.length, 1);
    assert.equal(tabChannel.reportPendingCount.mock.calls.at(-1)?.[0], 1);

    socket.emit({ kind: 'complete', success: true, sessionId: 'B' });
    assert.equal(result.current.total, 0);
    assert.equal(tabChannel.reportPendingCount.mock.calls.at(-1)?.[0], 0);
  });
});

describe('stream and prompt lifetimes', () => {
  test('a partial stream whose end was missed is dropped by an idle ack, not glued onto the next reply', () => {
    vi.useFakeTimers();
    const { socket, result } = mountViews(['A']);
    socket.emit(frame({ kind: 'stream_delta', content: 'lost ', sessionId: 'A' }));
    act(() => {
      result.current.chat.noteSubscribe('A');
    });
    socket.emit({ kind: 'chat_subscribed', sessionId: 'A', isProcessing: false });
    socket.emit(frame({ kind: 'stream_delta', content: 'fresh', sessionId: 'A' }));
    socket.emit(frame({ kind: 'stream_end', sessionId: 'A' }));
    const texts = result.current.sessionStore.getMessages('A').map((row) => row.content);
    assert.equal(texts.at(-1), 'fresh');
  });

  test('a stale idle ack keeps the stream of the run in flight', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { socket, result } = mountViews(['A']);
    act(() => {
      result.current.chat.noteSubscribe('A');
    });
    vi.setSystemTime(2_000);
    act(() => {
      result.current.actions.markSessionProcessing('A');
    });
    socket.emit(frame({ kind: 'stream_delta', content: 'kept ', sessionId: 'A' }));
    socket.emit({ kind: 'chat_subscribed', sessionId: 'A', isProcessing: false });
    socket.emit(frame({ kind: 'stream_delta', content: 'going', sessionId: 'A' }));
    socket.emit(frame({ kind: 'stream_end', sessionId: 'A' }));
    assert.deepEqual(result.current.sessionStore.getMessages('A').map((row) => row.content), ['kept going']);
  });

  test('a background session\'s deltas make one streaming row in its slot', () => {
    vi.useFakeTimers();
    const { socket, result } = mountViews(['A']);
    socket.emit(frame({ kind: 'stream_delta', content: 'x', sessionId: 'B' }));
    socket.emit(frame({ kind: 'stream_delta', content: 'y', sessionId: 'B' }));
    act(() => {
      vi.advanceTimersByTime(150);
    });
    assert.deepEqual(result.current.sessionStore.getMessages('B').map((row) => row.content), ['xy']);
    assert.equal(result.current.sessionStore.getMessages('A').length, 0);
  });

  test('a reconnect drops prompts of sessions no view shows and keeps the viewed ones', () => {
    const { socket, result } = mountViews(['A']);
    socket.emit({ kind: 'permission_request', requestId: 'ra', toolName: 'Bash', input: {}, sessionId: 'A' });
    socket.emit({ kind: 'permission_request', requestId: 'rb', toolName: 'Bash', input: {}, sessionId: 'B' });
    assert.equal(result.current.total, 2);
    socket.emit({ kind: 'websocket_reconnected' });
    assert.equal(result.current.total, 1);
    assert.equal(result.current.chat.pending.length, 1);
  });

  test('views run after the store write, and a throwing view does not stop the next one', () => {
    const { socket, result } = mountViews(['A']);
    const seen: number[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    act(() => {
      result.current.ingestion.subscribe(() => {
        throw new Error('boom');
      });
      result.current.ingestion.subscribe(() => {
        seen.push(result.current.sessionStore.getMessages('A').length);
      });
    });
    socket.emit(frame({ kind: 'text', role: 'assistant', content: 'hi', sessionId: 'A' }));
    assert.deepEqual(seen, [1]);
  });
});
