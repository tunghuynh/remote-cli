// @vitest-environment node
import assert from 'node:assert/strict';

import { describe, test } from 'vitest';

import {
  createDefaultPaneLayout,
  MIN_COL_FRACTION,
  moveColumnBoundary,
  normalizeColSizes,
  paneLayoutReducer,
  selectFocusedPane,
  selectPaneSessionIds,
  type PaneLayoutState,
} from '@/modules/project-workspace/split/paneLayout';

function withSessions(state: PaneLayoutState, entries: Array<[string | null, string | null]>): PaneLayoutState {
  return {
    ...state,
    panes: state.panes.map((pane, index) => {
      const entry = entries[index];
      return entry ? { ...pane, projectId: entry[0], sessionId: entry[1] } : pane;
    }),
  };
}

function colSum(sizes: number[]): number {
  return sizes.reduce((total, size) => total + size, 0);
}

describe('preset pane counts', () => {
  test('each preset gives its pane count and column count', () => {
    let state = createDefaultPaneLayout();
    assert.equal(state.preset, 'single');
    assert.equal(state.panes.length, 1);
    assert.deepEqual(state.colSizes, [1]);

    state = paneLayoutReducer(state, { type: 'setPreset', preset: 'cols2' });
    assert.equal(state.panes.length, 2);
    assert.equal(state.colSizes.length, 2);

    state = paneLayoutReducer(state, { type: 'setPreset', preset: 'cols3' });
    assert.equal(state.panes.length, 3);
    assert.equal(state.colSizes.length, 3);

    state = paneLayoutReducer(state, { type: 'setPreset', preset: 'grid2x2' });
    assert.equal(state.panes.length, 4);
    assert.equal(state.colSizes.length, 2, '2x2 shares two columns across both rows');

    assert.equal(new Set(state.panes.map((pane) => pane.id)).size, 4, 'pane ids are unique');
  });

  test('growing appends empty panes and keeps existing ones', () => {
    const base = withSessions(createDefaultPaneLayout(), [['p1', 's1']]);
    const grown = paneLayoutReducer(base, { type: 'setPreset', preset: 'cols3' });
    assert.deepEqual(grown.panes[0], base.panes[0]);
    assert.deepEqual(
      grown.panes.slice(1).map(({ projectId, sessionId }) => ({ projectId, sessionId })),
      [{ projectId: null, sessionId: null }, { projectId: null, sessionId: null }],
    );
    assert.equal(grown.focusedPaneId, base.focusedPaneId);
  });

  test('shrinking keeps the focused pane and drops trailing other panes', () => {
    let state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'grid2x2' });
    state = withSessions(state, [['p', 'a'], ['p', 'b'], ['p', 'c'], ['p', 'd']]);
    const fourth = state.panes[3]!.id;
    state = paneLayoutReducer(state, { type: 'focusPane', paneId: fourth });

    const shrunk = paneLayoutReducer(state, { type: 'setPreset', preset: 'cols2' });
    assert.deepEqual(shrunk.panes.map((pane) => pane.sessionId), ['a', 'd']);
    assert.equal(shrunk.focusedPaneId, fourth);

    const single = paneLayoutReducer(shrunk, { type: 'setPreset', preset: 'single' });
    assert.deepEqual(single.panes.map((pane) => pane.sessionId), ['d']);
    assert.equal(single.focusedPaneId, fourth);
  });

  test('setting the current preset returns the same state', () => {
    const state = createDefaultPaneLayout();
    assert.equal(paneLayoutReducer(state, { type: 'setPreset', preset: 'single' }), state);
  });
});

describe('openSession', () => {
  test('fills the focused pane', () => {
    const state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols2' });
    const next = paneLayoutReducer(state, { type: 'openSession', projectId: 'p1', sessionId: 's1' });
    assert.deepEqual(selectFocusedPane(next), { ...selectFocusedPane(state), projectId: 'p1', sessionId: 's1' });
    assert.equal(next.panes[1]!.sessionId, null);
  });

  test('a session already shown focuses that pane instead of duplicating it', () => {
    let state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols2' });
    state = withSessions(state, [['p1', 's1'], ['p2', 's2']]);
    const next = paneLayoutReducer(state, { type: 'openSession', projectId: 'p2', sessionId: 's2' });
    assert.equal(next.focusedPaneId, state.panes[1]!.id);
    assert.deepEqual(next.panes, state.panes);
  });

  test('opening the session the focused pane already shows is a no-op', () => {
    const state = withSessions(createDefaultPaneLayout(), [['p1', 's1']]);
    assert.equal(paneLayoutReducer(state, { type: 'openSession', projectId: 'p1', sessionId: 's1' }), state);
  });
});

describe('focus and close', () => {
  test('focusPane ignores unknown ids', () => {
    const state = createDefaultPaneLayout();
    assert.equal(paneLayoutReducer(state, { type: 'focusPane', paneId: 'nope' }), state);
  });

  test('closing the focused pane moves focus to its neighbour and shrinks the preset', () => {
    let state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols3' });
    state = withSessions(state, [['p', 'a'], ['p', 'b'], ['p', 'c']]);
    const [first, second, third] = state.panes.map((pane) => pane.id);

    let next = paneLayoutReducer({ ...state, focusedPaneId: second! }, { type: 'closePane', paneId: second! });
    assert.equal(next.preset, 'cols2');
    assert.deepEqual(next.panes.map((pane) => pane.sessionId), ['a', 'c']);
    assert.equal(next.focusedPaneId, third, 'the next pane takes focus');
    assert.equal(next.colSizes.length, 2);

    next = paneLayoutReducer({ ...state, focusedPaneId: third! }, { type: 'closePane', paneId: third! });
    assert.equal(next.focusedPaneId, second, 'closing the last pane in order focuses the previous one');

    next = paneLayoutReducer({ ...state, focusedPaneId: first! }, { type: 'closePane', paneId: second! });
    assert.equal(next.focusedPaneId, first, 'closing an unfocused pane keeps focus');
  });

  test('closing a pane of a 2x2 gives three columns', () => {
    const state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'grid2x2' });
    const next = paneLayoutReducer(state, { type: 'closePane', paneId: state.panes[2]!.id });
    assert.equal(next.preset, 'cols3');
    assert.equal(next.panes.length, 3);
  });

  test('closing the last pane resets to a new chat in its project', () => {
    const state = withSessions(createDefaultPaneLayout(), [['p1', 's1']]);
    const next = paneLayoutReducer(state, { type: 'closePane', paneId: state.panes[0]!.id });
    assert.equal(next.preset, 'single');
    assert.equal(next.panes.length, 1);
    assert.equal(next.panes[0]!.projectId, 'p1');
    assert.equal(next.panes[0]!.sessionId, null);
    assert.equal(next.focusedPaneId, next.panes[0]!.id);
  });
});

describe('external changes', () => {
  function twoPanes(): PaneLayoutState {
    const state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols2' });
    return withSessions(state, [['p1', 's1'], ['p2', 's2']]);
  }

  test('sessionRemoved turns that pane into a new chat in its project', () => {
    const next = paneLayoutReducer(twoPanes(), { type: 'sessionRemoved', sessionId: 's2' });
    assert.deepEqual(next.panes.map(({ projectId, sessionId }) => [projectId, sessionId]), [['p1', 's1'], ['p2', null]]);
  });

  test('sessionRemoved for a session not in any pane returns the same state', () => {
    const state = twoPanes();
    assert.equal(paneLayoutReducer(state, { type: 'sessionRemoved', sessionId: 'zzz' }), state);
  });

  test('projectRemoved empties every pane of that project', () => {
    const next = paneLayoutReducer(twoPanes(), { type: 'projectRemoved', projectId: 'p1' });
    assert.deepEqual(next.panes.map(({ projectId, sessionId }) => [projectId, sessionId]), [[null, null], ['p2', 's2']]);
    assert.equal(next.panes.length, 2, 'the other panes stay');
  });

  test('sessionReplaced sets the new session on that pane only', () => {
    const state = twoPanes();
    const next = paneLayoutReducer(state, { type: 'sessionReplaced', paneId: state.panes[1]!.id, sessionId: 's3' });
    assert.deepEqual(next.panes.map((pane) => pane.sessionId), ['s1', 's3']);
    assert.equal(next.focusedPaneId, state.focusedPaneId);
  });

  test('sessionReplaced with a session another pane holds keeps it in one pane only', () => {
    const state = twoPanes();
    const next = paneLayoutReducer(state, { type: 'sessionReplaced', paneId: state.panes[1]!.id, sessionId: 's1' });
    assert.deepEqual(next.panes.map((pane) => pane.sessionId), [null, 's1']);
    assert.equal(next.panes[0]!.projectId, 'p1', 'the other pane becomes a new chat in its project');
  });

  test('sessionReplaced on an empty pane is ignored, so the saved layout stays valid', () => {
    const state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols2' });
    assert.equal(paneLayoutReducer(state, { type: 'sessionReplaced', paneId: state.panes[0]!.id, sessionId: 'abc' }), state);
  });

  test('selectionCleared turns the focused pane into a new chat in that project', () => {
    const state = twoPanes();
    const next = paneLayoutReducer(state, { type: 'selectionCleared', projectId: 'p9' });
    assert.deepEqual(next.panes.map(({ projectId, sessionId }) => [projectId, sessionId]), [['p9', null], ['p2', 's2']]);
  });
});

describe('column sizes', () => {
  test('setColSizes keeps the sizes normalised', () => {
    const state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols3' });
    const next = paneLayoutReducer(state, { type: 'setColSizes', colSizes: [5, 0, 5] });
    assert.ok(Math.abs(colSum(next.colSizes) - 1) < 1e-9);
    for (const size of next.colSizes) assert.ok(size >= MIN_COL_FRACTION - 1e-9);
  });

  test('normalizeColSizes falls back to equal columns on a length mismatch or bad numbers', () => {
    assert.deepEqual(normalizeColSizes([0.5], 2), [0.5, 0.5]);
    assert.deepEqual(normalizeColSizes([Number.NaN, 1], 2), [0.5, 0.5]);
    assert.deepEqual(normalizeColSizes([0.25, 0.75], 2), [0.25, 0.75]);
    assert.deepEqual(normalizeColSizes([1e308, 1e308], 2), [0.5, 0.5]);
  });

  test('setColSizes with the current sizes returns the same state', () => {
    const state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols2' });
    assert.equal(paneLayoutReducer(state, { type: 'setColSizes', colSizes: [0.5, 0.5] }), state);
  });

  test('a preset change resets the columns to equal widths', () => {
    let state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols2' });
    state = paneLayoutReducer(state, { type: 'setColSizes', colSizes: [0.3, 0.7] });
    const next = paneLayoutReducer(state, { type: 'setPreset', preset: 'grid2x2' });
    assert.deepEqual(next.colSizes, [0.5, 0.5]);
  });
});

test('selectPaneSessionIds lists the non-null sessions', () => {
  let state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols3' });
  state = withSessions(state, [['p', 'a'], ['p', null], ['p', 'c']]);
  assert.deepEqual([...selectPaneSessionIds(state)].sort(), ['a', 'c']);
});

describe('moveColumnBoundary', () => {
  test('moves only the two neighbouring columns', () => {
    const next = moveColumnBoundary([0.3, 0.4, 0.3], 0, 0.5);
    assert.ok(Math.abs(next[0]! - 0.5) < 1e-9);
    assert.ok(Math.abs(next[1]! - 0.2) < 1e-9);
    assert.equal(next[2], 0.3);
  });

  test('keeps both columns at least the minimum width', () => {
    const left = moveColumnBoundary([0.5, 0.5], 0, 0);
    assert.ok(Math.abs(left[0]! - MIN_COL_FRACTION) < 1e-9);
    const right = moveColumnBoundary([0.5, 0.5], 0, 1);
    assert.ok(Math.abs(right[1]! - MIN_COL_FRACTION) < 1e-9);
    assert.ok(Math.abs(right[0]! + right[1]! - 1) < 1e-9);
  });
});

describe('openInNewPane', () => {
  test('grows the layout by one pane and focuses the new pane', () => {
    const base = withSessions(createDefaultPaneLayout(), [['p1', 's1']]);
    const two = paneLayoutReducer(base, { type: 'openInNewPane', projectId: 'p2', sessionId: 's2' });
    assert.equal(two.preset, 'cols2');
    assert.deepEqual(two.panes.map(({ projectId, sessionId }) => [projectId, sessionId]), [['p1', 's1'], ['p2', 's2']]);
    assert.equal(two.focusedPaneId, two.panes[1]!.id);

    const three = paneLayoutReducer(two, { type: 'openInNewPane', projectId: 'p3', sessionId: 's3' });
    assert.equal(three.preset, 'cols3');
    const four = paneLayoutReducer(three, { type: 'openInNewPane', projectId: 'p4', sessionId: 's4' });
    assert.equal(four.preset, 'grid2x2');
    assert.equal(four.panes.length, 4);
  });

  test('with four panes it replaces the focused pane', () => {
    const full = withSessions(paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'grid2x2' }), [
      ['p1', 's1'], ['p2', 's2'], ['p3', 's3'], ['p4', 's4'],
    ]);
    const focused = paneLayoutReducer(full, { type: 'focusPane', paneId: full.panes[2]!.id });
    const next = paneLayoutReducer(focused, { type: 'openInNewPane', projectId: 'p9', sessionId: 's9' });
    assert.equal(next.panes.length, 4);
    assert.deepEqual([next.panes[2]!.projectId, next.panes[2]!.sessionId], ['p9', 's9']);
    assert.equal(next.focusedPaneId, next.panes[2]!.id);
  });

  test('fills an empty pane before growing', () => {
    const two = withSessions(paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols2' }), [['p1', 's1']]);
    const next = paneLayoutReducer(two, { type: 'openInNewPane', projectId: 'p2', sessionId: 's2' });
    assert.equal(next.preset, 'cols2');
    assert.deepEqual([next.panes[1]!.projectId, next.panes[1]!.sessionId], ['p2', 's2']);
    assert.equal(next.focusedPaneId, next.panes[1]!.id);
  });

  test('an empty single pane is not filled: the layout grows so the session shows', () => {
    const next = paneLayoutReducer(createDefaultPaneLayout(), { type: 'openInNewPane', projectId: 'p2', sessionId: 's2' });
    assert.equal(next.preset, 'cols2');
    assert.deepEqual([next.panes[1]!.projectId, next.panes[1]!.sessionId], ['p2', 's2']);
    assert.equal(next.focusedPaneId, next.panes[1]!.id);
  });

  test('a session already on screen is focused, not opened twice', () => {
    const two = withSessions(paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols2' }), [['p1', 's1'], ['p2', 's2']]);
    const next = paneLayoutReducer(two, { type: 'openInNewPane', projectId: 'p1', sessionId: 's1' });
    assert.equal(next.panes.length, 2);
    assert.equal(next.focusedPaneId, two.panes[0]!.id);
  });
});

describe('startNewChat', () => {
  test('makes the pane a new chat of the project and focuses it', () => {
    const two = withSessions(paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols2' }), [['p1', 's1']]);
    const next = paneLayoutReducer(two, { type: 'startNewChat', paneId: two.panes[1]!.id, projectId: 'p2' });
    assert.deepEqual([next.panes[1]!.projectId, next.panes[1]!.sessionId], ['p2', null]);
    assert.equal(next.focusedPaneId, two.panes[1]!.id);
    assert.equal(paneLayoutReducer(next, { type: 'startNewChat', paneId: 'nope', projectId: 'p2' }), next);
  });
});
