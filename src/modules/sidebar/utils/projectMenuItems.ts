import type { Project } from '@/shared/types';

/** The folder name of a project path (what the dropdowns show as the project's name). */
export function folderNameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const name = trimmed.split(/[\\/]/).pop();
  return name || trimmed || path;
}

/** The path a project lives at, from whichever field the project record carries it in. */
export function projectPathOf(project: Project): string {
  return project.fullPath || project.path || '';
}

/**
 * Starred projects first, then by folder name: the order of the project dropdown, the new-conversation menu and the
 * workspace list. `isStarred` defaults to the flag on the project record; a list that shows a star the user has just
 * toggled passes the sidebar's own (optimistic) answer instead.
 */
export function sortProjectsForMenu(
  projects: readonly Project[],
  isStarred: (project: Project) => boolean = (project) => Boolean(project.isStarred),
): Project[] {
  return [...projects].sort((a, b) => {
    const starred = Number(isStarred(b)) - Number(isStarred(a));
    if (starred !== 0) return starred;
    return folderNameOf(projectPathOf(a)).localeCompare(folderNameOf(projectPathOf(b)), undefined, { sensitivity: 'base' });
  });
}

/** Two paths name the same folder when they only differ by case on Windows-style paths, slashes or a trailing slash. */
export function isSameFolder(a: string, b: string): boolean {
  const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
  const left = normalize(a);
  const right = normalize(b);
  return left === right || (/^[a-z]:/i.test(left) && left.toLowerCase() === right.toLowerCase());
}
