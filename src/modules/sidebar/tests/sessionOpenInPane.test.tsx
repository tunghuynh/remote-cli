import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { test, vi } from 'vitest';

import { SplitPaneActionsContext } from '@/shared/context/SplitPaneActionsContext';
import type { SidebarProjectListProps } from '@/shared/types';

/**
 * A session's options menu offers "Open in new pane" where the workspace can
 * split (it provides the action), and keeps its other items everywhere else.
 */

vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useSessionForkingProviders: () => new Set<string>(),
}));

const { default: SessionOptions } = await import('@/modules/sidebar/SessionOptions');

const t = ((key: string) => key) as unknown as SidebarProjectListProps['t'];
const noop = () => {};

function renderOptions(wrapper?: (children: ReactNode) => ReactNode, projectId: string | null = 'proj-a') {
  const element = (
    <SessionOptions
      sessionId="s-1"
      sessionName="First session"
      provider="claude"
      projectId={projectId}
      isProcessing={false}
      isEditing={false}
      renameDraft=""
      onRenameDraftChange={noop}
      onStartEditingSession={noop}
      onCancelEditingSession={noop}
      onSaveEditingSession={noop}
      onDeleteSession={noop}
      t={t}
    />
  );
  render(<>{wrapper ? wrapper(element) : element}</>);
  fireEvent.click(screen.getByRole('button', { name: 'Session options for First session' }));
}

test('without the split workspace the menu keeps its current items and no pane item', () => {
  renderOptions();
  assert.ok(screen.getByText('Rename session'));
  assert.ok(screen.getByText('Tags, colour & note'));
  assert.ok(screen.getByText('Archive or delete session'));
  assert.equal(screen.queryByText('Open in new pane'), null);
});

test('with the split workspace "Open in new pane" opens the session with its project', () => {
  const openInNewPane = vi.fn();
  renderOptions((children) => (
    <SplitPaneActionsContext.Provider value={{ openInNewPane }}>{children}</SplitPaneActionsContext.Provider>
  ));
  fireEvent.click(screen.getByText('Open in new pane'));
  assert.deepEqual(openInNewPane.mock.calls, [['proj-a', 's-1']]);
});

test('a row that does not know its project offers no pane item', () => {
  renderOptions((children) => (
    <SplitPaneActionsContext.Provider value={{ openInNewPane: vi.fn() }}>{children}</SplitPaneActionsContext.Provider>
  ), null);
  assert.equal(screen.queryByText('Open in new pane'), null);
});
