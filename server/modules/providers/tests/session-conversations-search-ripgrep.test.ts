import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { resolveRipgrepCommand } from '../services/session-conversations-search.service.js';

test('the bundled ripgrep is used when it is installed, rg from PATH otherwise', () => {
  assert.equal(resolveRipgrepCommand('/bundled/rg', () => true), '/bundled/rg');
  assert.equal(resolveRipgrepCommand('/bundled/rg', () => false), 'rg');
});

// The conversation search shells out to ripgrep. Without it the search tests fail on a bare assertion, so the
// real cause is checked here, with the fix in the message.
test('a ripgrep binary is available to the conversation search', () => {
  const command = resolveRipgrepCommand();
  const run = spawnSync(command, ['--version'], { encoding: 'utf8' });
  assert.equal(
    run.status,
    0,
    `ripgrep cannot run ("${command}": ${run.error?.message ?? `exit ${String(run.status)}`}). Install ripgrep, or link it at `
      + 'node_modules/@vscode/ripgrep/bin/rg (the Docker image links /usr/bin/rg there).',
  );
});
