// @vitest-environment jsdom
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const effectsState = vi.hoisted(() => ({
  openSettings: vi.fn(),
  refreshProjectsSilently: vi.fn(async () => {}),
  setActiveTab: vi.fn(),
  setSidebarOpen: vi.fn(),
  openNewChat: vi.fn(),
}));
const resolveToken = vi.hoisted(() => vi.fn());
const writeSelectedProvider = vi.hoisted(() => vi.fn());

vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: vi.fn() }));
vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({
  useProjectEffectsState: () => effectsState,
}));
vi.mock('@/shared/api', () => ({ api: { notifications: { resolve: resolveToken } } }));
vi.mock('@/shared/selectedProvider', () => ({ writeSelectedProvider }));

import ProjectEffects from '@/modules/project-workspace/controllers/ProjectEffects';
import {
  readPendingNotificationToken,
  storePendingNotificationToken,
} from '@/shared/notificationDeepLink';

const jsonResponse = (status: number, body: unknown = {}) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe('ProjectEffects notification token', () => {
  const navigate = vi.fn();
  const dismissMessage = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        ready: Promise.resolve({ active: { postMessage: dismissMessage } }),
      },
    });
  });

  it('opens the session for a token parked before the workspace mounted', async () => {
    storePendingNotificationToken('tok_1');
    resolveToken.mockResolvedValue(jsonResponse(200, { sessionId: 's-1', provider: 'claude', sessionKey: '0123456789ab' }));

    render(<ProjectEffects navigate={navigate} />);
    await flush();

    expect(resolveToken).toHaveBeenCalledWith('tok_1');
    expect(navigate).toHaveBeenCalledWith('/session/s-1');
    expect(writeSelectedProvider).toHaveBeenCalledWith('claude');
    expect(effectsState.setActiveTab).toHaveBeenCalledWith('chat');
    expect(effectsState.setSidebarOpen).toHaveBeenCalledWith(false);
    expect(readPendingNotificationToken()).toBeNull();
    expect(dismissMessage).toHaveBeenCalledWith({ type: 'notification:dismiss', sessionKey: '0123456789ab' });
  });

  it('resolves a token that arrives while the workspace is open', async () => {
    resolveToken.mockResolvedValue(jsonResponse(200, { sessionId: 's-2', provider: 'codex', sessionKey: 'ba9876543210' }));

    render(<ProjectEffects navigate={navigate} />);
    await flush();
    expect(resolveToken).not.toHaveBeenCalled();

    await act(async () => { storePendingNotificationToken('tok_2'); });
    await flush();

    expect(navigate).toHaveBeenCalledWith('/session/s-2');
  });

  it('opens the home page and drops the token when the server answers 404', async () => {
    storePendingNotificationToken('tok_old');
    resolveToken.mockResolvedValue(jsonResponse(404));

    render(<ProjectEffects navigate={navigate} />);
    await flush();

    expect(navigate).toHaveBeenCalledWith('/');
    expect(readPendingNotificationToken()).toBeNull();
    expect(dismissMessage).not.toHaveBeenCalled();
  });

  it('keeps the token when the answer says nothing about it', async () => {
    storePendingNotificationToken('tok_keep');

    resolveToken.mockResolvedValue(jsonResponse(401));
    const first = render(<ProjectEffects navigate={navigate} />);
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    expect(readPendingNotificationToken()).toBe('tok_keep');
    first.unmount();

    resolveToken.mockRejectedValue(new Error('offline'));
    render(<ProjectEffects navigate={navigate} />);
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    expect(readPendingNotificationToken()).toBe('tok_keep');
  });

  it('does nothing without a parked token', async () => {
    render(<ProjectEffects navigate={navigate} />);
    await flush();
    expect(resolveToken).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });
});
