import { expect, it, vi } from 'vitest';

import type { Project } from '@/shared/types';
import { startConversationInFolder } from '@/modules/sidebar/utils/startConversationInFolder';

const existing: Project = { projectId: 'p1', displayName: 'app', fullPath: '/work/app', path: '/work/app' };

const deps = (overrides: Partial<Parameters<typeof startConversationInFolder>[1]> = {}) => ({
  projects: [existing],
  createProject: vi.fn(async () => ({ projectId: 'p2', displayName: 'new', fullPath: '/work/new', path: '/work/new' })),
  refreshProjects: vi.fn(async () => undefined),
  startConversation: vi.fn(),
  failureMessage: 'nope',
  ...overrides,
});

it('uses a folder that already is a project as it is, however its path is written', async () => {
  const d = deps();
  await startConversationInFolder('/work/app/', d);
  expect(d.createProject).not.toHaveBeenCalled();
  expect(d.startConversation).toHaveBeenCalledWith(existing);
});

it('makes any other folder a project first, refreshes the list, then starts the conversation in it', async () => {
  const d = deps();
  await startConversationInFolder('/work/new', d);
  expect(d.createProject).toHaveBeenCalledWith('/work/new');
  expect(d.refreshProjects).toHaveBeenCalled();
  expect(d.startConversation).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p2' }));
});

it('does not start anything when the folder cannot be made a project', async () => {
  const failing = deps({ createProject: vi.fn(async () => { throw new Error('Invalid project path'); }) });
  await expect(startConversationInFolder('/bad', failing)).rejects.toThrow('Invalid project path');
  expect(failing.startConversation).not.toHaveBeenCalled();

  const empty = deps({ createProject: vi.fn(async () => undefined) });
  await expect(startConversationInFolder('/bad', empty)).rejects.toThrow('nope');
  expect(empty.startConversation).not.toHaveBeenCalled();
});
