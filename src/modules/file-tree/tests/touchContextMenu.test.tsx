import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import FileContextMenu from '@/modules/file-tree/FileContextMenu';

/**
 * Phones have no right-click: a touch held on a row opens its menu (and the tap that ends the hold does not open the
 * row), moving the finger first cancels it so scrolling is safe, and a render-prop child can open it from a button.
 */

// jsdom has no PointerEvent, so fireEvent would drop `pointerType` and `isPrimary`; this keeps them.
class TestPointerEvent extends MouseEvent {
  pointerType: string;
  isPrimary: boolean;
  constructor(type: string, init: MouseEventInit & { pointerType?: string; isPrimary?: boolean } = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? 'mouse';
    this.isPrimary = init.isPrimary ?? true;
  }
}
vi.stubGlobal('PointerEvent', TestPointerEvent);

const file = { type: 'file' as const, name: 'a.ts', path: '/work/a.ts' };
const touch = { pointerType: 'touch', isPrimary: true, clientX: 40, clientY: 60 };

const renderRow = (onRowClick = vi.fn(), onRename = vi.fn()) => {
  render(
    <FileContextMenu item={file} onRename={onRename}>
      <div data-testid="row" onClick={onRowClick}>a.ts</div>
    </FileContextMenu>,
  );
  return { row: screen.getByTestId('row'), onRowClick, onRename };
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('a held touch opens the menu and the release does not click the row', () => {
  const { row, onRowClick } = renderRow();

  fireEvent.pointerDown(row, touch);
  assert.equal(screen.queryByRole('menu'), null);
  act(() => { vi.advanceTimersByTime(450); });
  assert.ok(screen.getByRole('menu'));

  fireEvent.pointerUp(row, touch);
  fireEvent.click(row);
  assert.equal(onRowClick.mock.calls.length, 0);

  // The swallowed click is one-shot: the next plain tap reaches the row again.
  fireEvent.click(row);
  assert.equal(onRowClick.mock.calls.length, 1);
});

test('a short tap or a moving finger never opens the menu', () => {
  const { row } = renderRow();

  fireEvent.pointerDown(row, touch);
  act(() => { vi.advanceTimersByTime(200); });
  fireEvent.pointerUp(row, touch);
  act(() => { vi.advanceTimersByTime(500); });
  assert.equal(screen.queryByRole('menu'), null);

  fireEvent.pointerDown(row, touch);
  fireEvent.pointerMove(row, { ...touch, clientY: 90 });
  act(() => { vi.advanceTimersByTime(600); });
  assert.equal(screen.queryByRole('menu'), null);
});

test('a mouse press is left to right-click', () => {
  const { row } = renderRow();
  fireEvent.pointerDown(row, { ...touch, pointerType: 'mouse' });
  act(() => { vi.advanceTimersByTime(600); });
  assert.equal(screen.queryByRole('menu'), null);
});

test('the render-prop child opens the menu from a button and an action runs', () => {
  const onRename = vi.fn();
  render(
    <FileContextMenu item={file} onRename={onRename}>
      {(openMenuAt) => <button type="button" onClick={() => openMenuAt(10, 10)}>more</button>}
    </FileContextMenu>,
  );

  fireEvent.click(screen.getByText('more'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
  assert.equal(onRename.mock.calls.length, 1);
  assert.equal(screen.queryByRole('menu'), null);
});
