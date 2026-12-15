import { useCallback, useState } from 'react';

import { api, authenticatedFetch } from '@/shared/api';

export type RestartState = 'idle' | 'restarting' | 'failed';

type HealthReading = { up: boolean; startedAt: string | null };

type WaitDeps = {
  fetchHealth: () => Promise<HealthReading>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  pollMs: number;
  giveUpMs: number;
};

/** Timing of the wait for the restarted server. Exported only so tests can shorten it. */
export const RESTART_TIMING = { firstDelayMs: 1500, pollMs: 1000, giveUpMs: 90_000 };

/**
 * One reading of the server: is it answering, and which process is it. Read from the logged-in version endpoint:
 * the public health check reports nothing about the process. A refused session still means a server answered; a
 * gateway error or a failed connection means it is down.
 */
export async function readServerProcess(): Promise<HealthReading> {
  try {
    const response = await authenticatedFetch('/api/auth/version', { cache: 'no-store' });
    if (response.status === 401 || response.status === 403) return { up: true, startedAt: null };
    if (!response.ok) return { up: false, startedAt: null };
    const body = await response.json();
    return { up: true, startedAt: typeof body?.startedAt === 'string' ? body.startedAt : null };
  } catch {
    return { up: false, startedAt: null };
  }
}

/**
 * Resolves once a restarted server answers: a process with another `startedAt` than `before`, or, when either side
 * does not report one, a server that was seen down and is up again. Rejects when nothing answers in time, so the
 * page is never reloaded into a dead server and never reloaded while the old process is still the one answering.
 */
export async function waitForRestart(before: string | null, deps: WaitDeps): Promise<void> {
  const startedWaitingAt = deps.now();
  let sawDown = false;
  while (deps.now() - startedWaitingAt < deps.giveUpMs) {
    const reading = await deps.fetchHealth();
    if (!reading.up) {
      sawDown = true;
    } else if (sawDown || (before !== null && reading.startedAt !== null && reading.startedAt !== before)) {
      return;
    }
    await deps.sleep(deps.pollMs);
  }
  throw new Error('The server did not come back in time');
}

/**
 * Restarts the server through its supervisor (POST /api/system/restart), waits for the new process and reloads the
 * page. Used after an update so no ssh session is needed to restart.
 */
export function useRestartServer() {
  const [state, setState] = useState<RestartState>('idle');
  const [error, setError] = useState<string | null>(null);

  const restart = useCallback(async () => {
    setState('restarting');
    setError(null);
    try {
      const before = (await readServerProcess()).startedAt;
      const response = await api.system.restart();
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const body = await response.json();
          if (typeof body?.error === 'string') message = body.error;
        } catch {
          // keep the status line
        }
        throw new Error(message);
      }
      await new Promise((resolve) => setTimeout(resolve, RESTART_TIMING.firstDelayMs));
      await waitForRestart(before, {
        fetchHealth: readServerProcess,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
        pollMs: RESTART_TIMING.pollMs,
        giveUpMs: RESTART_TIMING.giveUpMs,
      });
      window.location.reload();
    } catch (cause) {
      setState('failed');
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  return { state, error, restart };
}
