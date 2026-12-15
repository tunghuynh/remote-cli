import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readOpenTaskOutputIds } from '@/modules/process-control/index.js';

// A backgrounded Bash of the Claude CLI writes to `<tmp>/…/tasks/<task id>.output`: the shell and every command it runs
// hold that file as stdout and stderr (checked on a live session), and nothing holds it once the command is over. So the
// open stdout/stderr descriptors under /proc say which backgrounded commands are still running.
async function fakeProc(build: (fdLink: (pid: string, fd: string, target: string) => Promise<void>) => Promise<void>, withSelf = true) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fake-proc-'));
  const fdLink = async (pid: string, fd: string, target: string) => {
    await mkdir(path.join(root, pid, 'fd'), { recursive: true });
    await symlink(target, path.join(root, pid, 'fd', fd));
  };
  if (withSelf) await mkdir(path.join(root, 'self', 'fd'), { recursive: true });
  await build(fdLink);
  return root;
}

test('the task ids whose output file some process holds as stdout or stderr are read from the fd links', async () => {
  const root = await fakeProc(async (fdLink) => {
    await fdLink('101', '1', '/tmp/claude-1001/proj/sess/tasks/alive1.output');
    await fdLink('101', '2', '/tmp/claude-1001/proj/sess/tasks/alive1.output');
    await fdLink('202', '2', '/tmp/claude-1001/proj/sess/tasks/alive2.output (deleted)');
    await fdLink('303', '1', '/dev/pts/3');
    await fdLink('404', '1', '/home/user/notes/tasks/readme.md');
    // Only stdout and stderr are read: another descriptor on a task file is not a holder.
    await fdLink('505', '7', '/tmp/claude-1001/proj/sess/tasks/other.output');
  });
  try {
    // Not a process directory, and a process whose fds cannot be read: both skipped.
    await writeFile(path.join(root, 'uptime'), '1 1');
    await mkdir(path.join(root, '606'));
    const ids = await readOpenTaskOutputIds(root);
    assert.deepEqual([...(ids ?? [])].sort(), ['alive1', 'alive2']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing proc directory reads as unknown, not as nothing running', async () => {
  assert.equal(await readOpenTaskOutputIds('/definitely/not/a/proc/root'), null);
});

test('a proc whose own fd directory cannot be read reads as unknown', async () => {
  // Some sandboxes list /proc but deny every fd directory; an empty answer there would hide every running command.
  const root = await fakeProc(async (fdLink) => {
    await fdLink('101', '1', '/tmp/claude-1001/proj/sess/tasks/alive1.output');
  }, false);
  try {
    assert.equal(await readOpenTaskOutputIds(root), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
