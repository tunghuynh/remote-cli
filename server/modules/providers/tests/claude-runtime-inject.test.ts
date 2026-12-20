import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  injectClaudeSDKMessage,
  isClaudeSDKSessionActive,
  queryClaudeSDK,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * A message sent while a turn is running is handed to that turn's open prompt
 * stream with priority `next`, so Claude reads it after the tool calls in
 * progress. Once the turn's `result` is reported the stream is released and a
 * message pushed then would be lost, so the runtime refuses it and the caller
 * queues it instead. The SDK stream is scripted (`context.createQuery`).
 */

let previousHome: { HOME?: string; USERPROFILE?: string } = {};
let isolatedHome = '';
before(async () => {
  isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'claude-inject-home-'));
  previousHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
});
after(async () => {
  for (const key of ['HOME', 'USERPROFILE'] as const) {
    if (previousHome[key] === undefined) delete process.env[key];
    else process.env[key] = previousHome[key];
  }
  await rm(isolatedHome, { recursive: true, force: true });
});

const SESSION_ID = 'app-inject-session';
const NATIVE_ID = 'native-inject-session';

type Scripted = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  /** Everything the CLI would have read from its stdin, in order. */
  prompts: Array<Record<string, unknown>>;
  started: Promise<void>;
};

function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let released = false;
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const prompts: Array<Record<string, unknown>> = [];

  const script: Scripted = {
    emit: (message) => { queue.push(message); wake?.(); },
    end: () => { queue.push(null); wake?.(); },
    released: () => released,
    prompts,
    started,
  };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    markStarted();
    void (async () => {
      for await (const message of prompt) prompts.push(message as Record<string, unknown>);
      released = true;
    })();

    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) return;
        yield next;
      }
    })();

    return Object.assign(iterator, { interrupt: async () => {}, stopTask: async () => {} });
  };

  return { createQuery, script };
}

async function withRun(runTest: (context: { script: Scripted; sent: NormalizedMessage[]; cwd: string }) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-inject-'));
  const { createQuery, script } = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };

  try {
    const done = queryClaudeSDK('first', { sessionId: SESSION_ID, cwd }, writer as never, context);
    await script.started;
    await waitFor(() => isClaudeSDKSessionActive(SESSION_ID));
    await runTest({ script, sent, cwd });
    script.end();
    await done;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await settle();
  assert.ok(condition(), 'condition never became true');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'done', duration_ms: 1, num_turns: 1 });
const textOf = (message: Record<string, unknown>) => (message.message as { content: unknown }).content;

test('a message sent mid-turn reaches the running turn with priority next', async () => {
  await withRun(async ({ script, cwd }) => {
    script.emit(init());
    await settle();

    assert.equal(await injectClaudeSDKMessage(SESSION_ID, { content: 'also do this', cwd }), true);
    await waitFor(() => script.prompts.length === 2);

    assert.equal(textOf(script.prompts[0]), 'first');
    assert.equal(textOf(script.prompts[1]), 'also do this');
    assert.equal(script.prompts[1].priority, 'next');
    assert.equal(typeof script.prompts[1].uuid, 'string');
    assert.equal(script.released(), false, 'the turn keeps its stdin open');
  });
});

test('a message sent after the turn reported its result is refused, not lost', async () => {
  await withRun(async ({ script, sent, cwd }) => {
    script.emit(init());
    script.emit(result());
    await waitFor(() => script.released());
    assert.ok(sent.some((message) => message.kind === 'complete'));

    assert.equal(await injectClaudeSDKMessage(SESSION_ID, { content: 'too late', cwd }), false);
    assert.equal(script.prompts.length, 1, 'nothing was written to the closed stream');
  });
});

test('a session that is not running refuses a mid-turn message', async () => {
  assert.equal(await injectClaudeSDKMessage('no-such-session', { content: 'hello' }), false);
});
