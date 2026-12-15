import { readdir, readlink } from 'node:fs/promises';
import path from 'node:path';

/** `<…>/tasks/<task id>.output`, the file a backgrounded Bash of the Claude CLI writes to (a deleted file reads `… (deleted)`). */
const TASK_OUTPUT_PATTERN = /\/tasks\/([A-Za-z0-9_-]+)\.output(?: \(deleted\))?$/;

/**
 * Used by the providers module's Claude runtime to tell which backgrounded commands are really still running. The shell of a backgrounded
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
    // Some sandboxes list /proc but deny every fd directory: that must read as unknown, never as "nothing running".
    await readdir(path.join(procRoot, 'self', 'fd'));
    entries = await readdir(procRoot);
  } catch {
    return null;
  }
  const ids = new Set<string>();
  // Only stdout and stderr: that is where the command's shell and its children hold the file, and two reads per
  // process keep the scan cheap on a busy host.
  await Promise.all(entries.filter((entry) => /^\d+$/.test(entry)).flatMap((pid) => ['1', '2'].map(async (fd) => {
    // Gone, another user's process, or a closed descriptor.
    const target = await readlink(path.join(procRoot, pid, 'fd', fd)).catch(() => null);
    const match = target ? TASK_OUTPUT_PATTERN.exec(target) : null;
    if (match) ids.add(match[1]);
  })));
  return ids;
}
