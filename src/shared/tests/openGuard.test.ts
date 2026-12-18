import { beforeEach, describe, expect, it } from 'vitest';

import {
  armOpenGuard,
  getBootSkippedSessions,
  OPEN_GUARD_MAX_AGE_MS,
  OPEN_GUARD_STORAGE_KEY,
  releaseSkippedSession,
  resetBootSkippedSessionsForTests,
  settleOpenGuard,
  takeUnsettledOpens,
} from '@/shared/openGuard';
import { LONG_TASK_LOG_KEY, recordLongTask } from '@/shared/longTaskLog';
import { applyResetRequest } from '@/safe-boot';
import { PANE_LAYOUT_STORAGE_KEY } from '@/modules/project-workspace/split/paneLayoutStorage';
import { paneLayoutReducer, createDefaultPaneLayout } from '@/modules/project-workspace/split/paneLayout';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetBootSkippedSessionsForTests();
});

describe('open guard', () => {
  it('reports a conversation that was armed and never settled, once', () => {
    armOpenGuard('s1', 1_000);
    expect(takeUnsettledOpens(2_000)).toEqual(['s1']);
    expect(takeUnsettledOpens(3_000)).toEqual([]);
    expect(localStorage.getItem(OPEN_GUARD_STORAGE_KEY)).toBeNull();
  });

  it('reports nothing for a conversation that settled', () => {
    armOpenGuard('s1', 1_000);
    armOpenGuard('s2', 1_000);
    settleOpenGuard('s1');
    expect(takeUnsettledOpens(2_000)).toEqual(['s2']);
  });

  it('drops a stale record instead of reporting it', () => {
    armOpenGuard('s1', 1_000);
    expect(takeUnsettledOpens(1_000 + OPEN_GUARD_MAX_AGE_MS + 1)).toEqual([]);
    expect(localStorage.getItem(OPEN_GUARD_STORAGE_KEY)).toBeNull();
  });

  it('survives garbage in storage', () => {
    localStorage.setItem(OPEN_GUARD_STORAGE_KEY, '[1,2');
    expect(takeUnsettledOpens()).toEqual([]);
    localStorage.setItem(OPEN_GUARD_STORAGE_KEY, JSON.stringify({ a: 'x', b: 5 }));
    armOpenGuard('c', 10);
    expect(takeUnsettledOpens(20).sort()).toEqual(['b', 'c']);
  });

  it('computes the boot set once per load and lets the user release an id', () => {
    armOpenGuard('s1');
    expect([...getBootSkippedSessions()]).toEqual(['s1']);
    armOpenGuard('s2'); // armed after boot: belongs to the next load
    expect([...getBootSkippedSessions()]).toEqual(['s1']);
    releaseSkippedSession('s1');
    expect(getBootSkippedSessions().has('s1')).toBe(false);
  });

  it('a pane holding a skipped conversation keeps its project and becomes a new chat', () => {
    const base = createDefaultPaneLayout();
    const opened = paneLayoutReducer(base, { type: 'openSession', projectId: 'p1', sessionId: 's1' });
    const cleared = paneLayoutReducer(opened, { type: 'sessionRemoved', sessionId: 's1' });
    expect(cleared.panes[0]).toMatchObject({ projectId: 'p1', sessionId: null });
  });
});

describe('reset request', () => {
  it('does nothing without ?reset', () => {
    localStorage.setItem(PANE_LAYOUT_STORAGE_KEY, '{}');
    expect(applyResetRequest()).toBe(false);
    expect(localStorage.getItem(PANE_LAYOUT_STORAGE_KEY)).toBe('{}');
  });

  it('drops the remembered layout, guard, and Remote tabs\' layouts, keeping everything else', () => {
    window.history.replaceState(null, '', '/session/abc?reset=1&x=2');
    localStorage.setItem(PANE_LAYOUT_STORAGE_KEY, '{}');
    localStorage.setItem(OPEN_GUARD_STORAGE_KEY, '{"a":1}');
    localStorage.setItem(`remote:peer_a:local:${PANE_LAYOUT_STORAGE_KEY}`, '{}');
    localStorage.setItem('remote:peer_a:local:draft', 'keep me');
    localStorage.setItem('theme', 'dark');
    sessionStorage.setItem('remotecli:selected-host', 'peer_a');

    expect(applyResetRequest()).toBe(true);

    expect(localStorage.getItem(PANE_LAYOUT_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(OPEN_GUARD_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(`remote:peer_a:local:${PANE_LAYOUT_STORAGE_KEY}`)).toBeNull();
    expect(localStorage.getItem('remote:peer_a:local:draft')).toBe('keep me');
    expect(localStorage.getItem('theme')).toBe('dark');
    expect(sessionStorage.getItem('remotecli:selected-host')).toBeNull();
    expect(window.location.pathname + window.location.search).toBe('/?x=2');
  });
});

describe('long task log', () => {
  it('keeps only the most recent entries', () => {
    for (let i = 0; i < 20; i += 1) recordLongTask({ at: i, ms: 1500, path: '/' }, localStorage);
    const entries = JSON.parse(localStorage.getItem(LONG_TASK_LOG_KEY) as string) as Array<{ at: number }>;
    expect(entries).toHaveLength(12);
    expect(entries[11]?.at).toBe(19);
  });
});
