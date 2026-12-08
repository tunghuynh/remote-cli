import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * The host tooling (broker, slim image, deploy scripts) must ship inside the published npm package, so that one
 * pinned version gives the app and the tooling that deploys it. This packs the real package (no network, no
 * lifecycle scripts), checks what is in the tarball, and runs the tooling from the unpacked layout.
 */

const SKIP = process.platform === 'win32' ? 'the tooling targets POSIX hosts (bash, tar)' : false;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

type PackedFile = { path: string; mode: number };

let workDir = '';
let unpacked = '';
let packed: PackedFile[] = [];

const walk = (dir: string, skip: RegExp): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (skip.test(entry.name)) return [];
    return entry.isDirectory() ? walk(full, skip) : [full];
  });

before(() => {
  if (SKIP) return;
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-tooling-'));
  const out = execFileSync(
    'npm',
    ['pack', '--json', '--ignore-scripts', '--pack-destination', workDir],
    { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const info = JSON.parse(out)[0] as { filename: string; files: PackedFile[] };
  packed = info.files;
  unpacked = path.join(workDir, 'unpacked');
  fs.mkdirSync(unpacked);
  execFileSync('tar', ['-xzf', path.join(workDir, info.filename), '-C', unpacked]);
});

after(() => {
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
});

test('every tooling file of the repo is in the tarball, and no tests or bytecode are', { skip: SKIP }, () => {
  const inPackage = new Set(packed.map((f) => f.path));
  for (const dir of ['deploy/broker', 'deploy/slim']) {
    const expected = walk(path.join(REPO_ROOT, dir), /^(tests|__pycache__|\.git)$|\.pyc$/)
      .map((f) => path.relative(REPO_ROOT, f).split(path.sep).join('/'));
    assert.ok(expected.length > 5, `${dir} should contain files`);
    for (const file of expected) assert.ok(inPackage.has(file), `${file} is missing from the package`);
  }
  for (const doc of ['docs/host-broker.md', 'docs/slim-container.md', 'docs/front-door-and-threat-statement.md']) {
    assert.ok(inPackage.has(doc), `${doc} is missing from the package`);
  }
  assert.ok(inPackage.has('deploy/slim/.dockerignore'), 'the .dockerignore of the slim build context must ship');
  const unwanted = [...inPackage].filter((f) => /\/tests\/|__pycache__|\.pyc$|(^|\/)\.env/.test(f));
  assert.deepEqual(unwanted, []);
  assert.ok(![...inPackage].some((f) => f.startsWith('deploy/vps/')), 'the old source-build deploy files are not part of this change');
});

test('executable scripts keep their executable bit in the tarball', { skip: SKIP }, () => {
  const executables = [
    'deploy/broker/rx',
    'deploy/broker/rx-docker',
    'deploy/broker/rx-policy',
    'deploy/broker/install-broker.sh',
    'deploy/slim/hostexec',
    'deploy/slim/build-image.sh',
    'deploy/slim/deploy-container.sh',
    'deploy/slim/install-deploy.sh',
    'deploy/slim/PATH-matrix-check.sh',
  ];
  for (const file of executables) {
    const entry = packed.find((f) => f.path === file);
    assert.ok(entry, `${file} is missing`);
    assert.equal(entry.mode & 0o111, 0o111, `${file} lost its executable bit (mode ${entry.mode.toString(8)})`);
  }
  for (const entry of packed.filter((f) => f.path.startsWith('deploy/'))) {
    assert.equal(entry.mode & 0o022, 0, `${entry.path} is group/other-writable in the tarball`);
  }
});

test('the shell scripts parse from the unpacked layout', { skip: SKIP }, () => {
  const scripts = walk(path.join(unpacked, 'package/deploy'), /^$/).filter((f) => f.endsWith('.sh'));
  assert.ok(scripts.length >= 4);
  for (const script of scripts) {
    const result = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${script}: ${result.stderr}`);
  }
});

test('install-broker.sh and install-deploy.sh run their dry-run from the unpacked package', { skip: SKIP }, () => {
  const root = path.join(unpacked, 'package/deploy');
  const prefix = fs.mkdtempSync(path.join(workDir, 'prefix-'));
  const broker = spawnSync(
    'bash',
    [path.join(root, 'broker/install-broker.sh'), '--dry-run', '--prefix', prefix, '--skip-validate'],
    { encoding: 'utf8', env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } },
  );
  assert.equal(broker.status, 0, `${broker.stdout}\n${broker.stderr}`);
  const deploy = spawnSync(
    'bash',
    [path.join(root, 'slim/install-deploy.sh'), '--dry-run', '--prefix', prefix],
    { encoding: 'utf8', env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } },
  );
  assert.equal(deploy.status, 0, `${deploy.stdout}\n${deploy.stderr}`);
  // Nothing may be written outside the prefix by a dry run.
  assert.deepEqual(fs.readdirSync(prefix), []);
});

test('hostexec answers --help from the unpacked package', { skip: SKIP }, () => {
  const copy = path.join(workDir, 'hostexec.mjs');
  fs.copyFileSync(path.join(unpacked, 'package/deploy/slim/hostexec'), copy);
  const result = spawnSync(process.execPath, [copy, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(`${result.stdout}${result.stderr}`, /hostexec/);
});

test('the broker imports from the unpacked package layout when python3 is available', { skip: SKIP }, (t) => {
  const python = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (python.status !== 0) {
    t.skip('python3 is not installed here');
    return;
  }
  const brokerDir = path.join(unpacked, 'package/deploy/broker');
  const result = spawnSync(
    'python3',
    ['-B', '-I', '-S', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(brokerDir)}); import rxlib.broker, rxlib.dockerd`],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
});
