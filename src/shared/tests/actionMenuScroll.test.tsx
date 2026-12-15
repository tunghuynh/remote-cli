import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { ActionMenu } from '@/shared/ui';

/** A portal menu used to close on every scroll, the swipe through its own long list included. */

afterEach(cleanup);

const items = Array.from({ length: 30 }, (_, index) => ({ key: `k${index}`, label: `Item ${index}`, onSelect: () => undefined }));

const open = () => {
  render(
    <div>
      <div data-testid="page" />
      <ActionMenu label="Pick" portal items={items} menuClassName="max-h-40 overflow-y-auto" />
    </div>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Pick' }));
  return screen.getByRole('menu');
};

it('stays open while its own list is scrolled', () => {
  const menu = open();
  fireEvent.scroll(menu);
  fireEvent.scroll(screen.getByRole('menuitem', { name: 'Item 3' }));
  expect(screen.queryByRole('menu')).not.toBeNull();
});

it('closes when the page behind it scrolls or the window is resized', () => {
  open();
  fireEvent.scroll(screen.getByTestId('page'));
  expect(screen.queryByRole('menu')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Pick' }));
  expect(screen.queryByRole('menu')).not.toBeNull();
  fireEvent(window, new Event('resize'));
  expect(screen.queryByRole('menu')).toBeNull();
});
