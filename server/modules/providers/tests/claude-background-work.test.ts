import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createBackgroundWorkTracker,
  createShellTaskReaper,
  needsShellTaskReconcile,
  reconcileShellTasks,
  startsBackgroundWork,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';

// Only turns that start work outliving the turn hold their CLI process open. A
// turn scored `false` here has its stdin released the moment `result` arrives,
// and the CLI reads that EOF as print wind-down — so anything still running dies.
const turn = (...blocks: Array<{ name: string; input?: Record<string, unknown> }>) => ({
  type: 'assistant',
  message: { content: blocks.map((block) => ({ type: 'tool_use', input: {}, ...block })) },
});

test('a backgrounded Bash holds the process open', () => {
  assert.equal(startsBackgroundWork(turn({ name: 'Bash', input: { run_in_background: true } })), true);
});

test('a foreground Bash does not', () => {
  assert.equal(startsBackgroundWork(turn({ name: 'Bash', input: { run_in_background: false } })), false);
});

test('a backgrounded Agent holds the process open', () => {
  // The gap this suite exists for: a background agent used to be scored as
  // nothing outstanding, so the CLI wound down and killed it mid-run.
  assert.equal(startsBackgroundWork(turn({ name: 'Agent', input: { run_in_background: true } })), true);
});

test('an Agent with no run_in_background holds the process open', () => {
  // `run_in_background` is optional on AgentInput and agents background by
  // default, so an omitted field means background, not foreground.
  assert.equal(startsBackgroundWork(turn({ name: 'Agent', input: { prompt: 'Investigate' } })), true);
});

test('a foreground Agent does not', () => {
  // It never pushes a follow-up turn, so holding for it would pin the process
  // for the full BG_WAIT_CEILING_MS.
  assert.equal(startsBackgroundWork(turn({ name: 'Agent', input: { run_in_background: false } })), false);
});

test('a Workflow holds the process open', () => {
  // WorkflowInput has no foreground option: every call returns a task id
  // immediately and reports back in a later turn.
  assert.equal(startsBackgroundWork(turn({ name: 'Workflow', input: { script: 'export const meta = {}' } })), true);
});

test('a deferred-work tool holds the process open', () => {
  assert.equal(startsBackgroundWork(turn({ name: 'Monitor' })), true);
});

test('a turn that starts nothing lasting does not', () => {
  assert.equal(startsBackgroundWork(turn({ name: 'Read' })), false);
});

test('one backgrounded agent among foreground calls is enough', () => {
  assert.equal(
    startsBackgroundWork(
      turn(
        { name: 'Read' },
        { name: 'Agent', input: { run_in_background: false } },
        { name: 'Agent', input: { run_in_background: true } },
      ),
    ),
    true,
  );
});

test('a message carrying no tool calls does not', () => {
  assert.equal(startsBackgroundWork({ type: 'result', message: { content: 'done' } }), false);
  assert.equal(startsBackgroundWork({ type: 'assistant', message: { content: [] } }), false);
  assert.equal(startsBackgroundWork({}), false);
});

// Once the turn's `result` is out, the tracker below is the only record of
// what the held process is still running: the running-sessions list reads it
// and a stop request is refused unless it names one of its tasks. The event
// shapes are the SDK's own, as a real query emits them.
const started = (taskId: string, extra: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'task_started',
  task_id: taskId,
  tool_use_id: `toolu_${taskId}`,
  description: `Task ${taskId}`,
  task_type: 'local_agent',
  ...extra,
});
const notified = (taskId: string, status: string) => ({
  type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: `toolu_${taskId}`, status, summary: '', output_file: '',
});
const updated = (taskId: string, patch: Record<string, unknown>) => ({
  type: 'system', subtype: 'task_updated', task_id: taskId, patch,
});

test('a task_started with a tool_use_id adds the task under its session', () => {
  const tracker = createBackgroundWorkTracker();
  const before = Date.now();
  // The session's own turn issued the call, so the task is its own work.
  tracker.apply('s1', {
    type: 'assistant',
    parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_t1', name: 'Workflow', input: {} }] },
  });
  tracker.apply('s1', started('t1', { task_type: 'local_workflow', workflow_name: 'spec' }));

  const [entry] = tracker.list();
  assert.equal(tracker.list().length, 1);
  assert.equal(entry.sessionId, 's1');
  assert.equal(entry.tasks.length, 1);
  const { startedAt, ...task } = entry.tasks[0];
  assert.deepEqual(task, {
    taskId: 't1',
    toolUseId: 'toolu_t1',
    taskType: 'local_workflow',
    description: 'Task t1',
    workflowName: 'spec',
  });
  assert.ok(startedAt >= before && startedAt <= Date.now());
  assert.equal(tracker.hasOutstanding('s1'), true);
  assert.equal(tracker.has('s1', 't1'), true);
});

test('a task started for a call the session itself made is its own; one from inside an agent is nested', () => {
  // Verified on a real run: a workflow agent that backgrounds `sleep 60` puts
  // a `task_started` on the parent's stream, with a tool_use_id from the
  // agent's transcript. The parent transcript has no card for it, and the
  // pill would otherwise read "3 tasks" for one workflow.
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', {
    type: 'assistant',
    parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_t1', name: 'Workflow', input: {} }] },
  });
  tracker.apply('s1', started('t1', { task_type: 'local_workflow', workflow_name: 'spec' }));
  tracker.apply('s1', started('t2', { task_type: 'local_bash', description: 'Sleep for 60 seconds' }));

  const [entry] = tracker.list();
  assert.deepEqual(entry.tasks.map((task) => [task.taskId, task.nested ?? false]), [['t1', false], ['t2', true]]);
  assert.equal(tracker.has('s1', 't2'), true, 'a nested task can still be stopped');

  // The set of own calls dies with the session, like the tasks.
  tracker.clear('s1');
  tracker.apply('s1', started('t1', { task_type: 'local_workflow' }));
  assert.equal(tracker.list()[0].tasks[0].nested, true);
});

test('a task_started without a tool_use_id is not tracked', () => {
  // Housekeeping tasks the CLI starts on its own have no launching call and
  // nothing in the transcript to show them under.
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', { type: 'system', subtype: 'task_started', task_id: 'ambient', description: 'x' });

  assert.deepEqual(tracker.list(), []);
  assert.equal(tracker.hasOutstanding('s1'), false);
});

test('a task_notification removes the task whatever its status', () => {
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', started('t1'));
  tracker.apply('s1', started('t2'));
  tracker.apply('s1', notified('t1', 'completed'));

  assert.equal(tracker.has('s1', 't1'), false);
  assert.equal(tracker.has('s1', 't2'), true);
  assert.equal(tracker.hasOutstanding('s1'), true);

  tracker.apply('s1', notified('t2', 'stopped'));
  assert.equal(tracker.hasOutstanding('s1'), false);
  assert.deepEqual(tracker.list(), []);
});

test('a terminal task_updated removes the task', () => {
  const tracker = createBackgroundWorkTracker();
  for (const [taskId, status] of [['a', 'completed'], ['b', 'failed'], ['c', 'killed']]) {
    tracker.apply('s1', started(taskId));
    tracker.apply('s1', updated(taskId, { status, end_time: 1 }));
    assert.equal(tracker.has('s1', taskId), false, `${status} settles the task`);
  }
  assert.equal(tracker.hasOutstanding('s1'), false);
});

test('a non-terminal task_updated keeps the task', () => {
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', started('t1'));
  tracker.apply('s1', updated('t1', { status: 'running' }));
  tracker.apply('s1', updated('t1', { is_backgrounded: true }));
  tracker.apply('s1', updated('t1', { status: 'paused' }));

  assert.equal(tracker.has('s1', 't1'), true);
  assert.equal(tracker.hasOutstanding('s1'), true);
});

test('clearing a session empties it and leaves the others alone', () => {
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', started('t1'));
  tracker.apply('s2', started('t2'));
  tracker.clear('s1');

  assert.equal(tracker.hasOutstanding('s1'), false);
  assert.equal(tracker.has('s1', 't1'), false);
  assert.deepEqual(tracker.list().map((entry) => entry.sessionId), ['s2']);
});

test('messages that are not task events leave the set untouched', () => {
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', started('t1'));
  tracker.apply('s1', { type: 'assistant', message: { content: [] } });
  tracker.apply('s1', { type: 'system', subtype: 'task_progress', task_id: 't1', description: 'x', usage: {} });
  tracker.apply('s1', { type: 'result', task_id: 't1' });

  assert.equal(tracker.has('s1', 't1'), true);
});

// A task the CLI settles while no turn is running reaches the stream as a
// queued user message rather than a `system` event: seen on a real session,
// where a foreground Bash interrupted by the user became a task and its
// `killed` notice arrived only as `<task-notification>` text.
const queuedNotice = (taskId: string, status: string, asBlocks = false) => {
  const text = `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>toolu_${taskId}</tool-use-id>\n<status>${status}</status>\n<summary>x</summary>\n</task-notification>`;
  return { type: 'user', message: { role: 'user', content: asBlocks ? [{ type: 'text', text }] : text } };
};

test('a queued task notification with a final status settles the task', () => {
  const tracker = createBackgroundWorkTracker();
  for (const [taskId, status] of [['a', 'killed'], ['b', 'completed'], ['c', 'failed'], ['d', 'stopped']]) {
    tracker.apply('s1', started(taskId, { task_type: 'local_bash' }));
    tracker.apply('s1', queuedNotice(taskId, status, taskId === 'b'));
    assert.equal(tracker.has('s1', taskId), false, `${status} settles the task`);
  }
  assert.equal(tracker.hasOutstanding('s1'), false);
});

test('a queued notice that is not final, or names another task, keeps the task', () => {
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', started('t1', { task_type: 'local_bash' }));
  tracker.apply('s1', queuedNotice('t1', 'running'));
  tracker.apply('s1', queuedNotice('other', 'killed'));
  tracker.apply('s1', { type: 'user', message: { role: 'user', content: 'please check t1' } });
  assert.equal(tracker.has('s1', 't1'), true);
});

test('a queued notice inside a prompt, or from a subagent, settles nothing', () => {
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', started('t1', { task_type: 'local_bash' }));
  const quoted = queuedNotice('t1', 'killed');
  tracker.apply('s1', { ...quoted, message: { role: 'user', content: `look at this:\n${quoted.message.content}` } });
  tracker.apply('s1', { ...queuedNotice('t1', 'killed'), parent_tool_use_id: 'toolu_agent' });
  assert.equal(tracker.has('s1', 't1'), true);
});

test('each queued notice is read on its own: one without a status does not borrow the next one\'s', () => {
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', started('a', { task_type: 'local_bash' }));
  tracker.apply('s1', started('b', { task_type: 'local_bash' }));
  const text = '<task-notification>\n<task-id>a</task-id>\n<summary>progress</summary>\n</task-notification>\n'
    + '<task-notification>\n<task-id>b</task-id>\n<status>killed</status>\n</task-notification>';
  tracker.apply('s1', { type: 'user', message: { role: 'user', content: text } });
  assert.equal(tracker.has('s1', 'a'), true);
  assert.equal(tracker.has('s1', 'b'), false);
});

// A task's own call decides whether its output file can be watched: a backgrounded Bash holds it, a Monitor (also
// `local_bash` on the wire) writes through a pipe and never does.
const ownCall = (toolUseId: string, name: string) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name, input: {} }] },
});

test('only tasks the session\'s own Bash calls started are checked against the process table', () => {
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', ownCall('toolu_cmd', 'Bash'));
  tracker.apply('s1', started('cmd', { task_type: 'local_bash' }));
  tracker.apply('s1', ownCall('toolu_mon', 'Monitor'));
  tracker.apply('s1', started('mon', { task_type: 'local_bash' }));
  tracker.apply('s1', ownCall('toolu_agent', 'Agent'));
  tracker.apply('s1', started('agent', { task_type: 'local_agent' }));
  // Started from inside an agent's transcript: no own call to read.
  tracker.apply('s1', started('nested', { task_type: 'local_bash' }));
  assert.deepEqual(tracker.shellCandidates().map(({ task }) => task.taskId), ['cmd']);
});

test('a task presumed over leaves the list but still holds and can still be stopped', () => {
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', ownCall('toolu_cmd', 'Bash'));
  tracker.apply('s1', started('cmd', { task_type: 'local_bash' }));
  tracker.markPresumedOver('s1', 'cmd');
  // The screen's list hides it; the busy checks still count it, so a queued turn waits instead of taking over.
  assert.deepEqual(tracker.list(), []);
  assert.deepEqual(tracker.list({ includePresumedOver: true }).map((entry) => entry.tasks.map((task) => task.taskId)), [['cmd']]);
  assert.deepEqual(tracker.shellCandidates(), []);
  // Holding the process and stopping read these: a wrong guess must not release or orphan a running command.
  assert.equal(tracker.hasOutstanding('s1'), true);
  assert.equal(tracker.has('s1', 'cmd'), true);
  assert.deepEqual(tracker.outstanding('s1').map((task) => task.taskId), ['cmd']);
  // The CLI's own word still settles it.
  tracker.apply('s1', notified('cmd', 'completed'));
  assert.equal(tracker.hasOutstanding('s1'), false);
});

test('a backgrounded command is presumed over only after two misses, confirmMs apart, past its grace period', () => {
  const reaper = createShellTaskReaper({ graceMs: 5_000, confirmMs: 10_000 });
  const task = (taskId: string, startedAt: number) => ({
    sessionId: 's1',
    task: { taskId, toolUseId: `toolu_${taskId}`, taskType: 'local_bash', description: taskId, startedAt },
  });
  const candidates = [task('gone', 0), task('alive', 0), task('young', 98_000)];
  const open = new Set(['alive']);

  assert.deepEqual(reaper.review(candidates, new Set(['gone', 'alive', 'young']), 90_000), [], 'all seen held once');
  assert.deepEqual(reaper.review(candidates, open, 100_000), [], 'a first miss only starts the clock');
  assert.deepEqual(reaper.review(candidates, open, 105_000), [], 'too soon after the first miss');
  assert.deepEqual(reaper.review(candidates, open, 110_000), [{ sessionId: 's1', taskId: 'gone' }]);

  // Seen again in between: the clock starts over.
  const flicker = createShellTaskReaper({ graceMs: 5_000, confirmMs: 10_000 });
  flicker.review([task('cmd', 0)], new Set(['cmd']), 90_000);
  flicker.review([task('cmd', 0)], new Set(), 100_000);
  flicker.review([task('cmd', 0)], new Set(['cmd']), 105_000);
  assert.deepEqual(flicker.review([task('cmd', 0)], new Set(), 111_000), []);
  assert.deepEqual(flicker.review([task('cmd', 0)], new Set(), 121_000), [{ sessionId: 's1', taskId: 'cmd' }]);
});

test('a command never seen holding its output file is never presumed over', () => {
  // How the CLI runs a backgrounded command could change; then no file is ever held and nothing may be hidden.
  const reaper = createShellTaskReaper({ graceMs: 0, confirmMs: 10_000 });
  const candidates = [{
    sessionId: 's1',
    task: { taskId: 'cmd', toolUseId: 'toolu_cmd', taskType: 'local_bash', description: 'cmd', startedAt: 0 },
  }];
  for (let now = 100_000; now <= 200_000; now += 10_000) {
    assert.deepEqual(reaper.review(candidates, new Set(), now), []);
  }
});

// One reading of the process table, end to end: tracker, reaper and the short window in which a guess can be undone.
const trackedCommand = (taskId: string) => {
  const tracker = createBackgroundWorkTracker();
  tracker.apply('s1', ownCall(`toolu_${taskId}`, 'Bash'));
  tracker.apply('s1', started(taskId, { task_type: 'local_bash' }));
  return tracker;
};
const changed = (changes: Array<{ task: { taskId: string }; over: boolean }>) =>
  changes.map(({ task, over }) => [task.taskId, over]);
const visible = (tracker: ReturnType<typeof createBackgroundWorkTracker>) =>
  tracker.list().flatMap((entry) => entry.tasks.map((task) => task.taskId));

test('a command whose output file nobody holds is hidden after two readings', () => {
  const tracker = trackedCommand('cmd');
  const reaper = createShellTaskReaper({ graceMs: 0, confirmMs: 10_000 });
  const t0 = Date.now() + 60_000;
  assert.deepEqual(reconcileShellTasks(tracker, reaper, new Set(['cmd']), t0 - 10_000), []);
  assert.deepEqual(reconcileShellTasks(tracker, reaper, new Set(), t0), []);
  assert.deepEqual(changed(reconcileShellTasks(tracker, reaper, new Set(), t0 + 10_000)), [['cmd', true]]);
  assert.deepEqual(visible(tracker), []);
});

test('a hidden command shows again when its output file is held again within the recheck window', () => {
  const tracker = trackedCommand('cmd');
  const reaper = createShellTaskReaper({ graceMs: 0, confirmMs: 10_000 });
  const t0 = Date.now() + 60_000;
  tracker.markPresumedOver('s1', 'cmd', t0);
  assert.equal(needsShellTaskReconcile(tracker, t0 + 60_000, 300_000), true);
  assert.deepEqual(changed(reconcileShellTasks(tracker, reaper, new Set(['cmd']), t0 + 60_000, 300_000)), [['cmd', false]]);
  assert.deepEqual(visible(tracker), ['cmd']);
  assert.deepEqual(tracker.shellCandidates().map(({ task }) => task.taskId), ['cmd']);
});

test('after the recheck window a hidden command stays hidden and is no longer checked', () => {
  const tracker = trackedCommand('cmd');
  const reaper = createShellTaskReaper({ graceMs: 0, confirmMs: 10_000 });
  const t0 = Date.now() + 60_000;
  tracker.markPresumedOver('s1', 'cmd', t0);
  assert.equal(needsShellTaskReconcile(tracker, t0 + 300_000, 300_000), false);
  assert.deepEqual(reconcileShellTasks(tracker, reaper, new Set(['cmd']), t0 + 300_000, 300_000), []);
  assert.deepEqual(visible(tracker), []);
  // Still outstanding: the CLI's own word can settle it at any time.
  assert.equal(tracker.has('s1', 'cmd'), true);
});
