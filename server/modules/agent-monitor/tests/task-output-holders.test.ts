import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readOpenTaskOutputIds } from '@/modules/process-control/index.js';

// A backgrounded Bash of the Claude CLI writes to `<tmp>/…/tasks/<task id>.output`: the shell and every command it runs
// hold that file as stdout and stderr (checked on a live session), and nothing holds it once the command is over. So the
// open file descriptors under /proc say which backgrounded commands are still running.
test('the task ids whose output file some process still holds are read from the fd links', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fake-proc-'));
  try {
    const fdLink = async (pid: string, fd: string, target: string) => {
      await mkdir(path.join(root, pid, 'fd'), { recursive: true });
      await symlink(target, path.join(root, pid, 'fd', fd));
    };
    await fdLink('101', '1', '/tmp/claude-1001/proj/sess/tasks/alive1.output');
    await fdLink('101', '2', '/tmp/claude-1001/proj/sess/tasks/alive1.output');
    await fdLink('202', '1', '/tmp/claude-1001/proj/sess/tasks/alive2.output (deleted)');
    await fdLink('303', '1', '/dev/pts/3');
    await fdLink('404', '5', '/home/user/notes/tasks/readme.md');
    // Not a process directory, and a process whose fds cannot be read: both skipped.
    await writeFile(path.join(root, 'uptime'), '1 1');
    await mkdir(path.join(root, '505'));

    const ids = await readOpenTaskOutputIds(root);
    assert.deepEqual([...ids].sort(), ['alive1', 'alive2']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing proc directory reads as unknown, not as nothing running', async () => {
  assert.equal(await readOpenTaskOutputIds('/definitely/not/a/proc/root'), null);
});
