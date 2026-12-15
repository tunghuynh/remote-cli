import type { Project } from '@/shared/types';
import { isSameFolder, projectPathOf } from '@/modules/sidebar/utils/projectMenuItems';

type StartInFolderDeps = {
  projects: readonly Project[];
  /** Makes the folder a project on the server; resolves to the project record. */
  createProject: (path: string) => Promise<Record<string, unknown> | undefined>;
  refreshProjects: () => Promise<unknown> | void;
  startConversation: (project: Project) => void;
  failureMessage: string;
};

/**
 * Starts a conversation in a folder, like `cd <folder>` then `claude`: a folder that is already a project is used as it is,
 * any other becomes a project first (no git needed) and the list is refreshed so the new project shows in the menus.
 */
export async function startConversationInFolder(path: string, deps: StartInFolderDeps): Promise<void> {
  const existing = deps.projects.find((project) => isSameFolder(projectPathOf(project), path));
  if (existing) {
    deps.startConversation(existing);
    return;
  }
  const created = await deps.createProject(path);
  if (!created) throw new Error(deps.failureMessage);
  await deps.refreshProjects();
  deps.startConversation(created as Project);
}
