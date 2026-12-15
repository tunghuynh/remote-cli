import { readdir, readlink } from 'node:fs/promises';
import path from 'node:path';

/** `<…>/tasks/<task id>.output`, the file a backgrounded Bash of the Claude CLI writes to (a deleted file reads `… (deleted)`). */
const TASK_OUTPUT_PATTERN = /\/tasks\/([A-Za-z0-9_-]+)\.output(?: \(deleted\))?$/;

/**
 * Used by the Claude runtime to tell which backgrounded commands are really still running. The shell of a backgrounded
 * Bash and every command it runs hold the task's output file as stdout and stderr, and nothing holds it once the command
 * is over, so the task ids named by open file descriptors are the live ones. Only processes this user may inspect are
 * seen, which covers the CLI's own children.
 *
 * Resolves `null` when the process table cannot be read at all (no procfs: macOS, Windows), so a caller never takes
 * "unknown" for "nothing running".
 */
export async function readOpenTaskOutputIds(procRoot = '/proc'): Promise<Set<string> | null> {
  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch {
    return null;
  }
  const ids = new Set<string>();
  await Promise.all(entries.filter((entry) => /^\d+$/.test(entry)).map(async (pid) => {
    const fdDirectory = path.join(procRoot, pid, 'fd');
    let fds: string[];
    try {
      fds = await readdir(fdDirectory);
    } catch {
      // Gone, or another user's process.
      return;
    }
    await Promise.all(fds.map(async (fd) => {
      const target = await readlink(path.join(fdDirectory, fd)).catch(() => null);
      const match = target ? TASK_OUTPUT_PATTERN.exec(target) : null;
      if (match) ids.add(match[1]);
    }));
  }));
  return ids;
}
