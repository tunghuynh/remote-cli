import assert from 'node:assert/strict';

import { afterEach, describe, test, vi } from 'vitest';

import { createDefaultPaneLayout, paneLayoutReducer } from '@/modules/project-workspace/split/paneLayout';
import {
  loadPaneLayout,
  PANE_LAYOUT_STORAGE_KEY,
  parsePaneLayout,
  savePaneLayout,
} from '@/modules/project-workspace/split/paneLayoutStorage';

function validTwoPaneJson() {
  return {
    version: 1,
    preset: 'cols2',
    panes: [
      { id: 'pane-1', projectId: 'proj-a', sessionId: 'sess-1' },
      { id: 'pane-2', projectId: 'proj-b', sessionId: null },
    ],
    focusedPaneId: 'pane-2',
    colSizes: [0.4, 0.6],
  };
}

afterEach(() => {
  window.localStorage.clear();
});

describe('parsePaneLayout', () => {
  test('accepts a valid layout', () => {
    const parsed = parsePaneLayout(validTwoPaneJson());
    assert.equal(parsed.preset, 'cols2');
    assert.equal(parsed.focusedPaneId, 'pane-2');
    assert.deepEqual(parsed.colSizes, [0.4, 0.6]);
    assert.equal(parsed.panes[0]!.sessionId, 'sess-1');
  });

  const invalidCases: Array<[string, (value: ReturnType<typeof validTwoPaneJson>) => unknown]> = [
    ['not an object', () => 'nope'],
    ['wrong version', (value) => ({ ...value, version: 2 })],
    ['unknown preset', (value) => ({ ...value, preset: 'cols5' })],
    ['pane count does not match the preset', (value) => ({ ...value, preset: 'cols3' })],
    [
      'more than 4 panes',
      (value) => ({
        ...value,
        preset: 'grid2x2',
        panes: [1, 2, 3, 4, 5].map((n) => ({ id: `pane-${n}`, projectId: null, sessionId: null })),
      }),
    ],
    [
      'duplicate sessions',
      (value) => ({
        ...value,
        panes: [
          { id: 'pane-1', projectId: 'proj-a', sessionId: 'same' },
          { id: 'pane-2', projectId: 'proj-a', sessionId: 'same' },
        ],
      }),
    ],
    [
      'duplicate pane ids',
      (value) => ({ ...value, panes: [value.panes[0], { ...value.panes[1], id: 'pane-1' }], focusedPaneId: 'pane-1' }),
    ],
    ['bad session id', (value) => ({ ...value, panes: [{ ...value.panes[0], sessionId: '../etc' }, value.panes[1]] })],
    ['bad project id', (value) => ({ ...value, panes: [{ ...value.panes[0], projectId: 'a b' }, value.panes[1]] })],
    ['bad pane id', (value) => ({ ...value, panes: [{ ...value.panes[0], id: '<x>' }, value.panes[1]] })],
    ['a session without a project', (value) => ({ ...value, panes: [{ ...value.panes[0], projectId: null }, value.panes[1]] })],
    ['unknown focusedPaneId', (value) => ({ ...value, focusedPaneId: 'pane-9' })],
  ];

  for (const [name, mutate] of invalidCases) {
    test(`falls back to the default for ${name}`, () => {
      assert.deepEqual(parsePaneLayout(mutate(validTwoPaneJson())), createDefaultPaneLayout());
    });
  }

  test('normalises column sizes instead of rejecting them', () => {
    const parsed = parsePaneLayout({ ...validTwoPaneJson(), colSizes: [3, 1] });
    assert.deepEqual(parsed.colSizes, [0.75, 0.25]);
    const missing = parsePaneLayout({ ...validTwoPaneJson(), colSizes: 'x' });
    assert.deepEqual(missing.colSizes, [0.5, 0.5]);
  });
});

describe('load and save', () => {
  test('round trips through localStorage', () => {
    let state = paneLayoutReducer(createDefaultPaneLayout(), { type: 'setPreset', preset: 'cols3' });
    state = paneLayoutReducer(state, { type: 'openSession', projectId: 'proj-a', sessionId: 'sess-1' });
    savePaneLayout(state);
    assert.deepEqual(loadPaneLayout(), state);
  });

  test('corrupt JSON gives the default', () => {
    window.localStorage.setItem(PANE_LAYOUT_STORAGE_KEY, '{not json');
    assert.deepEqual(loadPaneLayout(), createDefaultPaneLayout());
  });

  test('nothing stored gives the default', () => {
    assert.deepEqual(loadPaneLayout(), createDefaultPaneLayout());
  });

  test('a throwing localStorage gives the default and saving does not throw', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    assert.deepEqual(loadPaneLayout(), createDefaultPaneLayout());
    assert.doesNotThrow(() => savePaneLayout(createDefaultPaneLayout()));
  });
});
