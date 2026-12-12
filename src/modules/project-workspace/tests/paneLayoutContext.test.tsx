import assert from 'node:assert/strict';

import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  PaneLayoutProvider,
  useOptionalPaneLayout,
  usePaneLayout,
  type PaneLayoutContextValue,
} from '@/modules/project-workspace/split/PaneLayoutContext';
import { PANE_LAYOUT_STORAGE_KEY } from '@/modules/project-workspace/split/paneLayoutStorage';

const probe: { current: PaneLayoutContextValue | null } = { current: null };

function Probe() {
  probe.current = usePaneLayout();
  return <span data-testid="count">{probe.current.state.panes.length}</span>;
}

beforeEach(() => {
  vi.useFakeTimers();
  probe.current = null;
});

afterEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
});

test('a dispatch is saved after the debounce and restored on remount', () => {
  const first = render(
    <PaneLayoutProvider>
      <Probe />
    </PaneLayoutProvider>,
  );
  assert.equal(first.getByTestId('count').textContent, '1');

  act(() => {
    probe.current!.dispatch({ type: 'setPreset', preset: 'cols3' });
  });
  assert.equal(first.getByTestId('count').textContent, '3');
  assert.equal(window.localStorage.getItem(PANE_LAYOUT_STORAGE_KEY), null, 'not saved before the debounce');

  act(() => {
    vi.advanceTimersByTime(1000);
  });
  const stored = JSON.parse(window.localStorage.getItem(PANE_LAYOUT_STORAGE_KEY) ?? 'null');
  assert.equal(stored.preset, 'cols3');

  first.unmount();
  const second = render(
    <PaneLayoutProvider>
      <Probe />
    </PaneLayoutProvider>,
  );
  assert.equal(second.getByTestId('count').textContent, '3');
});

test('a pending save is flushed on unmount', () => {
  const view = render(
    <PaneLayoutProvider>
      <Probe />
    </PaneLayoutProvider>,
  );
  act(() => {
    probe.current!.dispatch({ type: 'setPreset', preset: 'cols2' });
  });
  view.unmount();
  const stored = JSON.parse(window.localStorage.getItem(PANE_LAYOUT_STORAGE_KEY) ?? 'null');
  assert.equal(stored.preset, 'cols2');
});

test('useOptionalPaneLayout returns null outside the provider; usePaneLayout throws', () => {
  const optional: { current: PaneLayoutContextValue | null | undefined } = { current: undefined };
  function OptionalProbe() {
    optional.current = useOptionalPaneLayout();
    return null;
  }
  render(<OptionalProbe />);
  assert.equal(optional.current, null);

  vi.spyOn(console, 'error').mockImplementation(() => {});
  assert.throws(() => render(<Probe />));
});
