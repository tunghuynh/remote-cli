import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Each synchronizer resolves `os.homedir()` once, when it is constructed, and the
// provider registry constructs them on import. HOME has to point at the fixture first.
const fixtureHome = await mkdtemp(path.join(os.tmpdir(), 'session-names-home-'));
process.env.HOME = fixtureHome;
process.env.USERPROFILE = fixtureHome;

const { closeConnection, getConnection, initializeDatabase, scanStateDb, sessionsDb } = await import(
  '@/modules/database/index.js'
);
const { ClaudeSessionSynchronizer } = await import(
  '@/modules/providers/list/claude/claude-session-synchronizer.provider.js'
);
const { CodexSessionSynchronizer } = await import(
  '@/modules/providers/list/codex/codex-session-synchronizer.provider.js'
);
const { sessionSynchronizerService } = await import(
  '@/modules/providers/services/session-synchronizer.service.js'
);

const WORKSPACE = path.join(fixtureHome, 'workspace');
const CLAUDE_PROJECT = path.join(fixtureHome, '.claude', 'projects', 'project');
const CODEX_SESSIONS = path.join(fixtureHome, '.codex', 'sessions');
const CODEX_INDEX = path.join(fixtureHome, '.codex', 'session_index.jsonl');

async function withFreshFixture(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const databaseDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-names-db-'));
  await rm(path.join(fixtureHome, '.claude'), { recursive: true, force: true });
  await rm(path.join(fixtureHome, '.codex'), { recursive: true, force: true });
  await mkdir(CLAUDE_PROJECT, { recursive: true });
  await mkdir(CODEX_SESSIONS, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = path.join(databaseDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(databaseDirectory, { recursive: true, force: true });
  }
}

const toJsonl = (rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');

const userRow = (sessionId: string, content: string) => (
  { type: 'user', sessionId, cwd: WORKSPACE, message: { role: 'user', content } }
);
const aiTitle = (sessionId: string, title: string) => ({ type: 'ai-title', sessionId, aiTitle: title });
const customTitle = (sessionId: string, title: string) => ({ type: 'custom-title', sessionId, customTitle: title });
const lastPrompt = (sessionId: string, prompt: string) => ({ type: 'last-prompt', sessionId, lastPrompt: prompt });

async function writeClaudeTranscript(sessionId: string, rows: object[]): Promise<string> {
  const filePath = path.join(CLAUDE_PROJECT, `${sessionId}.jsonl`);
  await writeFile(filePath, toJsonl(rows), 'utf8');
  return filePath;
}

async function writeCodexRollout(threadId: string, prompt: string, lastReply: string): Promise<string> {
  const filePath = path.join(CODEX_SESSIONS, `rollout-${threadId}.jsonl`);
  await writeFile(filePath, toJsonl([
    { type: 'session_meta', payload: { id: threadId, cwd: WORKSPACE, source: 'cli', thread_source: 'user' } },
    { type: 'event_msg', payload: { type: 'user_message', message: prompt, kind: 'plain' } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: lastReply } },
  ]), 'utf8');
  return filePath;
}

const nameThread = (threadId: string, name: string) => (
  appendFile(CODEX_INDEX, toJsonl([{ id: threadId, thread_name: name }]), 'utf8')
);

const nameOf = (sessionId: string) => sessionsDb.getSessionById(sessionId)?.custom_name;
const sourceOf = (sessionId: string) => sessionsDb.getSessionById(sessionId)?.name_source;

/** Rows as an earlier release left them: nothing records who chose the name. */
const forgetNameSources = () => getConnection().prepare('UPDATE sessions SET name_source = NULL').run();

test('a chat started in RemoteCLI takes Claude\'s title once written, then follows a CLI rename', async () => {
  await withFreshFixture(async () => {
    const synchronizer = new ClaudeSessionSynchronizer();
    sessionsDb.createAppSession('app-1', 'claude', WORKSPACE, 'please fix the session');
    sessionsDb.assignProviderSessionId('app-1', 'provider-1');
    const transcript = await writeClaudeTranscript('provider-1', [
      userRow('provider-1', 'please fix the session list names'),
    ]);

    await synchronizer.synchronizeFile(transcript);
    assert.equal(nameOf('app-1'), 'please fix the session');

    await appendFile(transcript, toJsonl([aiTitle('provider-1', 'Session list names')]));
    await synchronizer.synchronizeFile(transcript);
    assert.equal(nameOf('app-1'), 'Session list names');

    await appendFile(transcript, toJsonl([customTitle('provider-1', 'Renamed in the CLI')]));
    await synchronizer.synchronizeFile(transcript);
    assert.equal(nameOf('app-1'), 'Renamed in the CLI');

    await appendFile(transcript, toJsonl([aiTitle('provider-1', 'A later generated title')]));
    await synchronizer.synchronizeFile(transcript);
    assert.equal(nameOf('app-1'), 'Renamed in the CLI');
  });
});

test('a rename made in RemoteCLI is never replaced by a title from the transcript', async () => {
  await withFreshFixture(async () => {
    const synchronizer = new ClaudeSessionSynchronizer();
    const transcript = await writeClaudeTranscript('disk-1', [userRow('disk-1', 'hello there')]);
    await synchronizer.synchronizeFile(transcript);

    sessionsDb.updateSessionCustomName('disk-1', 'My own name');
    await appendFile(transcript, toJsonl([aiTitle('disk-1', 'Generated'), customTitle('disk-1', 'From the CLI')]));
    await synchronizer.synchronizeFile(transcript);

    assert.equal(nameOf('disk-1'), 'My own name');
  });
});

test('without a title a session is named after its first message, never the latest', async () => {
  await withFreshFixture(async () => {
    const synchronizer = new ClaudeSessionSynchronizer();
    const transcript = await writeClaudeTranscript('disk-1', [
      userRow('disk-1', 'first question'),
      userRow('disk-1', 'latest question'),
      lastPrompt('disk-1', 'latest question'),
    ]);
    const command = await writeClaudeTranscript('disk-2', [
      userRow('disk-2', '<command-message>plan</command-message>\n<command-name>/plan</command-name>\n<command-args>split the chat</command-args>'),
    ]);
    const silent = await writeClaudeTranscript('disk-3', [
      { type: 'assistant', sessionId: 'disk-3', cwd: WORKSPACE, message: { role: 'assistant', content: 'done' } },
    ]);

    await synchronizer.synchronizeFile(transcript);
    await synchronizer.synchronizeFile(command);
    await synchronizer.synchronizeFile(silent);

    assert.equal(nameOf('disk-1'), 'first question');
    assert.equal(nameOf('disk-2'), '/plan split the chat');
    assert.equal(nameOf('disk-3'), 'Untitled Claude Session');
  });
});

test('the first message is the one typed, not a command without arguments or a later CLI input', async () => {
  await withFreshFixture(async () => {
    const synchronizer = new ClaudeSessionSynchronizer();
    const command = (name: string, args = '') => (
      `<command-name>${name}</command-name>\n<command-args>${args}</command-args>`
    );
    // The history log only knows what was typed into the terminal after a resume.
    await writeFile(
      path.join(fixtureHome, '.claude', 'history.jsonl'),
      toJsonl([{ sessionId: 'sdk', display: 'a message typed much later' }]),
      'utf8',
    );
    // A session driven by the SDK: the typed words are queued before the command row.
    const sdk = await writeClaudeTranscript('sdk', [
      { type: 'queue-operation', operation: 'enqueue', sessionId: 'sdk', content: '/ck:ship merge the branch' },
      userRow('sdk', command('/ship', 'merge the branch')),
      userRow('sdk', 'now release it'),
    ]);
    const afterModel = await writeClaudeTranscript('cli', [
      userRow('cli', command('/model')),
      userRow('cli', 'explain the release script'),
    ]);
    const onlyCommand = await writeClaudeTranscript('bare', [userRow('bare', command('/login'))]);

    for (const transcript of [sdk, afterModel, onlyCommand]) {
      await synchronizer.synchronizeFile(transcript);
    }

    assert.equal(nameOf('sdk'), '/ck:ship merge the branch');
    assert.equal(nameOf('cli'), 'explain the release script');
    assert.equal(nameOf('bare'), '/login');

    // A chat started here keeps the name it has until Claude titles it, even
    // when that name matches only a later row of the transcript.
    sessionsDb.createAppSession('app', 'claude', WORKSPACE, '/ship merge the branch');
    sessionsDb.assignProviderSessionId('app', 'sdk');
    forgetNameSources();
    await synchronizer.refreshSessionName('app');
    assert.equal(nameOf('app'), '/ship merge the branch');
    assert.equal(sourceOf('app'), 'auto');
  });
});

test('rows from before name_source are classified from their transcripts, renames kept', async () => {
  await withFreshFixture(async () => {
    const rows = [
      // Named by RemoteCLI from the first words of the first message.
      { id: 'derived', stored: 'please fix the session', expected: 'Generated title', source: 'auto' },
      // Nothing in the transcript could have produced this: the user typed it.
      { id: 'renamed', stored: 'show quota', expected: 'show quota', source: 'user' },
    ];
    for (const { id, stored } of rows) {
      const transcript = await writeClaudeTranscript(`p-${id}`, [
        userRow(`p-${id}`, 'please fix the session list names'),
        aiTitle(`p-${id}`, 'Generated title'),
      ]);
      sessionsDb.createAppSession(id, 'claude', WORKSPACE, stored);
      sessionsDb.assignProviderSessionId(id, `p-${id}`);
      sessionsDb.createSession(`p-${id}`, 'claude', WORKSPACE, stored, undefined, undefined, transcript);
    }
    // Indexed from the latest message, and Claude never titled it.
    const untitled = await writeClaudeTranscript('latest', [
      userRow('latest', 'first question'),
      lastPrompt('latest', 'and one more thing'),
    ]);
    sessionsDb.createSession('latest', 'claude', WORKSPACE, 'and one more thing', undefined, undefined, untitled);
    forgetNameSources();
    // No transcript is new to the incremental scan, so only the classification can rename.
    scanStateDb.updateLastScannedAt(new Date(Date.now() + 60_000));

    await sessionSynchronizerService.synchronizeSessions();

    for (const { id, expected, source } of rows) {
      assert.equal(nameOf(id), expected, id);
      assert.equal(sourceOf(id), source, id);
    }
    assert.equal(nameOf('latest'), 'first question');
    assert.deepEqual(sessionsDb.getSessionsWithUnclassifiedName(), []);
  });
});

test('the latest Codex thread name wins, also for a thread indexed earlier', async () => {
  await withFreshFixture(async () => {
    const synchronizer = new CodexSessionSynchronizer();
    const rollout = await writeCodexRollout('thread-1', 'first message', 'the reply');
    await nameThread('thread-1', 'Old name');
    await nameThread('thread-1', 'Current name');
    await synchronizer.synchronizeFile(rollout);
    assert.equal(nameOf('thread-1'), 'Current name');

    // A rename in the Codex CLI touches only the index, not the rollout.
    await nameThread('thread-1', 'Renamed later');
    await synchronizer.synchronize(new Date(Date.now() + 60_000));
    assert.equal(nameOf('thread-1'), 'Renamed later');

    sessionsDb.updateSessionCustomName('thread-1', 'My own name');
    await nameThread('thread-1', 'Renamed again');
    await synchronizer.synchronize(new Date(Date.now() + 60_000));
    assert.equal(nameOf('thread-1'), 'My own name');
  });
});

test('an unnamed Codex thread is named after its first message, not the last reply', async () => {
  await withFreshFixture(async () => {
    const synchronizer = new CodexSessionSynchronizer();
    const rollout = await writeCodexRollout('thread-1', 'first message', 'the last reply');
    await synchronizer.synchronizeFile(rollout);
    assert.equal(nameOf('thread-1'), 'first message');

    // What an earlier release stored for such a thread.
    sessionsDb.setDerivedSessionName('thread-1', 'the last reply');
    forgetNameSources();
    await synchronizer.refreshSessionName('thread-1');
    assert.equal(nameOf('thread-1'), 'first message');
  });
});

test('a fork keeps the name it was given although Codex copies the source\'s thread name', async () => {
  await withFreshFixture(async () => {
    const synchronizer = new CodexSessionSynchronizer();
    const rollout = await writeCodexRollout('thread-fork', 'first message', 'the reply');
    await nameThread('thread-fork', 'Parser work');
    sessionsDb.createForkedSession({
      sessionId: 'app-fork',
      provider: 'codex',
      projectPath: WORKSPACE,
      customName: 'Parser work (fork)',
      providerSessionId: 'thread-fork',
      jsonlPath: rollout,
      forkedFromSessionId: 'app-source',
      model: null,
      effort: null,
    });

    await synchronizer.synchronizeFile(rollout);
    await synchronizer.synchronize(new Date(Date.now() + 60_000));

    assert.equal(nameOf('app-fork'), 'Parser work (fork)');
  });
});
