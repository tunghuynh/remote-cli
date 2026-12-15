import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, test, vi } from 'vitest';

import SessionMetaBadges from '@/shared/ui/SessionMetaBadges';
import { SESSION_COLOR_STRIPE } from '@/shared/session-meta';
import SidebarTagFilter from '@/modules/sidebar/SidebarTagFilter';
import SessionMetaDialog from '@/modules/sidebar/SessionMetaDialog';
import { api } from '@/shared/api';
import {
  SESSION_META_EVENT,
  hasSessionMeta,
  readSessionMeta,
  subscribeSessionMeta,
} from '@/shared/session-meta';

afterEach(() => vi.restoreAllMocks());

test('readSessionMeta tolerates missing and malformed fields', () => {
  assert.deepEqual(readSessionMeta({}), { color: null, tags: [], note: '' });
  assert.deepEqual(readSessionMeta({ color: 'chartreuse', tags: ['a', 3], note: 7 }), { color: null, tags: ['a'], note: '' });
  assert.equal(hasSessionMeta(readSessionMeta({ note: 'x' })), true);
});

test('badges render nothing for an empty meta, and cap visible tags at two', () => {
  const { container, rerender } = render(<SessionMetaBadges meta={{ color: null, tags: [], note: '' }} />);
  assert.equal(container.firstChild, null);

  rerender(<SessionMetaBadges meta={{ color: 'red', tags: ['a', 'b', 'c'], note: '' }} />);
  assert.ok(screen.getByText('a') && screen.getByText('b'));
  assert.equal(screen.queryByText('c'), null);
  assert.ok(screen.getByText('+1'));
});

test('colour shows only as the row\'s left border, not as a badge', () => {
  const { container } = render(<SessionMetaBadges meta={{ color: 'red', tags: [], note: '' }} />);
  assert.equal(container.firstChild, null);
  // A border on the rounded row, so it follows the row's corners.
  assert.match(SESSION_COLOR_STRIPE.red, /border-l-\[3px\]/);
  assert.match(SESSION_COLOR_STRIPE.red, /border-l-red-500/);
});

test('tag filter toggles the chosen tag and clears it on a second press', () => {
  const onChange = vi.fn();
  const { rerender } = render(<SidebarTagFilter tags={['x', 'y']} value={null} onChange={onChange} />);
  fireEvent.click(screen.getByText('x'));
  assert.deepEqual(onChange.mock.calls[0], ['x']);

  rerender(<SidebarTagFilter tags={['x', 'y']} value="x" onChange={onChange} />);
  fireEvent.click(screen.getByText('x'));
  assert.deepEqual(onChange.mock.calls[1], [null]);
});

test('saving the dialog sends the draft, announces the meta, and closes', async () => {
  vi.spyOn(api, 'updateSessionMeta').mockResolvedValue({
    ok: true,
    json: async () => ({ data: { tags: ['one'] } }),
  } as Response);
  const heard: unknown[] = [];
  const unsubscribe = subscribeSessionMeta((detail) => heard.push(detail));
  const onClose = vi.fn();

  render(<SessionMetaDialog sessionId="s1" sessionName="Session" meta={{ color: null, tags: [], note: '' }} onClose={onClose} />);
  fireEvent.click(screen.getByLabelText('blue'));
  fireEvent.change(screen.getByPlaceholderText('Add a tag, press Enter'), { target: { value: 'one' } });
  fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'remember' } });
  await act(async () => {
    fireEvent.click(screen.getByText('Save'));
  });

  await waitFor(() => assert.equal(onClose.mock.calls.length, 1));
  assert.deepEqual(vi.mocked(api.updateSessionMeta).mock.calls[0], ['s1', { color: 'blue', tags: ['one'], note: 'remember' }]);
  assert.deepEqual(heard, [{ sessionId: 's1', meta: { color: 'blue', tags: ['one'], note: 'remember' } }]);
  unsubscribe();
});

test('a refused save keeps the dialog open with an error', async () => {
  vi.spyOn(api, 'updateSessionMeta').mockResolvedValue({ ok: false } as Response);
  const onClose = vi.fn();
  render(<SessionMetaDialog sessionId="s1" sessionName="Session" meta={{ color: null, tags: [], note: '' }} onClose={onClose} />);
  await act(async () => {
    fireEvent.click(screen.getByText('Save'));
  });
  assert.ok(await screen.findByRole('alert'));
  assert.equal(onClose.mock.calls.length, 0);
});

test('the event name is stable for listeners', () => {
  assert.equal(SESSION_META_EVENT, 'remotecli:session-meta');
});
