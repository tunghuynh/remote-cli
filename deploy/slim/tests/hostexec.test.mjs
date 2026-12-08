// node --test tests/hostexec.test.mjs   (uses a stub `ssh` on PATH; nothing touches a network)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SRC = new URL('../hostexec', import.meta.url);
let dir, bin, hx;

before(() => {
  dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'hx-'));
  bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  hx = path.join(dir, 'hostexec.mjs'); // extensionless files are not guaranteed to load as ESM: tests run an identical .mjs copy
  fs.copyFileSync(SRC, hx);
  fs.writeFileSync(path.join(dir, 'key'), 'KEY', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'known_hosts'), 'h ssh-ed25519 AAAA');
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/bash
printf '%s\\0' "$@" > "$HOME/argv"
cat > "$HOME/stdin"
[ -f "$HOME/sleep" ] && sleep "$(cat "$HOME/sleep")"
[ -f "$HOME/response" ] && cat "$HOME/response"
[ -f "$HOME/stderr" ] && cat "$HOME/stderr" >&2
exit "$(cat "$HOME/exit" 2>/dev/null || echo 0)"
`, { mode: 0o755 });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const trailer = (o = {}) => `\n@@RX-EXIT@@${JSON.stringify({ code: 0, denied: false, truncated: false, reason: null, v: 1, ...o })}\n`;

function run(args, { response = '', stderr = null, exit = 0, sleep = null, extraEnv = {}, cwd = dir, input = '' } = {}) {
  for (const f of ['response', 'stderr', 'argv', 'stdin', 'sleep', 'exit']) fs.rmSync(path.join(dir, f), { force: true });
  fs.writeFileSync(path.join(dir, 'response'), response);
  if (stderr !== null) fs.writeFileSync(path.join(dir, 'stderr'), stderr);
  fs.writeFileSync(path.join(dir, 'exit'), String(exit));
  if (sleep) fs.writeFileSync(path.join(dir, 'sleep'), String(sleep));
  const r = spawnSync(process.execPath, [hx, ...args], {
    cwd, input, encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir,
      RX_KEY: path.join(dir, 'key'), RX_KNOWN_HOSTS: path.join(dir, 'known_hosts'),
      RX_CONTROL_DIR: path.join(dir, 'ctl'), RX_SHIM_DIR: path.join(dir, 'shims'), ...extraEnv },
  });
  const argv = fs.existsSync(path.join(dir, 'argv')) ? fs.readFileSync(path.join(dir, 'argv'), 'utf8').split('\0').slice(0, -1) : [];
  return { ...r, sshArgv: argv, sent: fs.existsSync(path.join(dir, 'stdin')) ? fs.readFileSync(path.join(dir, 'stdin'), 'utf8') : '' };
}

test('plain output + trailer: trailer stripped, exit code from trailer', () => {
  const r = run(['gh', 'pr', 'list'], { response: `hello\nworld${trailer({ code: 3 })}` });
  assert.equal(r.stdout, 'hello\nworld');
  assert.equal(r.status, 3);
});

test('output without a trailing newline keeps every byte', () => {
  const r = run(['gh', 'x'], { response: `abc${trailer()}` });
  assert.equal(r.stdout, 'abc');
  assert.equal(r.status, 0);
});

test('a marker inside normal output is output; only the final trailer counts', () => {
  const fake = `before${trailer({ code: 9 })}after`;
  const r = run(['gh', 'x'], { response: `${fake}${trailer({ code: 4 })}` });
  assert.equal(r.stdout, fake);
  assert.equal(r.status, 4);
});

test('long output larger than the hold-back window streams intact', () => {
  const big = 'x'.repeat(200000) + '\n';
  const r = run(['gh', 'x'], { response: big + trailer() });
  assert.equal(r.stdout, big);
});

test('denial: reason on stderr, exit code from trailer, 126 when the broker said 0', () => {
  const r = run(['gh', 'api'], { response: trailer({ code: 77, denied: true, reason: 'gh api is not allowed' }) });
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /denied by the host broker: gh api is not allowed/);
  assert.equal(r.status, 77);
  const z = run(['gh', 'api'], { response: trailer({ code: 0, denied: true, reason: 'no' }) });
  assert.equal(z.status, 126);
});

test('truncation is marked on stderr and the code is kept', () => {
  const r = run(['docker', 'logs', 'a'], { response: `data${trailer({ truncated: true })}` });
  assert.equal(r.stdout, 'data');
  assert.match(r.stderr, /truncated/);
  assert.equal(r.status, 0);
});

test('missing trailer is a bridge error (70) with a clear message', () => {
  const r = run(['gh', 'x'], { response: 'partial output' });
  assert.equal(r.status, 70);
  assert.match(r.stderr, /host broker unreachable or answered without a result/);
  assert.equal(r.stdout, 'partial output');
});

test('truncated or invalid trailer JSON is a bridge error', () => {
  assert.equal(run(['gh', 'x'], { response: 'o\n@@RX-EXIT@@{"code":0' }).status, 70);
  assert.equal(run(['gh', 'x'], { response: 'o\n@@RX-EXIT@@{"code":"x"}\n' }).status, 70);
  assert.equal(run(['gh', 'x'], { response: 'o\n@@RX-EXIT@@{"code":0}\ntrailing' }).status, 70);
});

test('ssh exit 255 without trailer is a bridge error even with partial stdout', () => {
  const r = run(['gh', 'x'], { exit: 255, stderr: 'ssh: connect to host refused\n' });
  assert.equal(r.status, 70);
  assert.match(r.stderr, /ssh: connect to host refused/);
  assert.match(r.stderr, /unreachable/);
});

test('per-call deadline kills ssh and exits 124', () => {
  const r = run(['gh', 'x'], { sleep: 10, extraEnv: { RX_DEADLINE: '1' } });
  assert.equal(r.status, 124);
  assert.match(r.stderr, /deadline of 1s exceeded/);
});

test('argv with spaces, quotes, newlines, unicode and leading dashes arrives intact; cwd is passed', () => {
  const nasty = ['gh', 'pr', 'create', '--title', 'a "b" \'c\' $(x) `y`\nline2 ; | & é', '--body', '', '--', '-rf'];
  const sub = path.join(dir, 'proj dir');
  fs.mkdirSync(sub, { recursive: true });
  const r = run(nasty, { response: trailer(), cwd: sub });
  assert.equal(r.status, 0);
  const req = JSON.parse(r.sent);
  assert.deepEqual(req, { v: 1, argv: nasty, cwd: fs.realpathSync(sub) });
  assert.deepEqual(Object.keys(req), ['v', 'argv', 'cwd']);
});

test('no env key even when the environment is full of secrets', () => {
  const r = run(['gh', 'x'], { response: trailer(), extraEnv: { GH_TOKEN: 'sekret', REMOTECLI_MASTER_KEY: 'sekret' } });
  assert.ok(!r.sent.includes('sekret'));
  assert.ok(!('env' in JSON.parse(r.sent)));
});

test('--ping sends the ping verb only and reports success', () => {
  const r = run(['--ping'], { response: trailer() });
  assert.deepEqual(JSON.parse(r.sent), { v: 1, verb: 'ping' });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /ping ok/);
});

test('--ping fails with 70 when the broker is silent', () => {
  assert.equal(run(['--ping'], { exit: 255 }).status, 70);
});

test('ssh options are the pinned set, identity and known_hosts from config, no tty', () => {
  const r = run(['gh', 'x'], { response: trailer(), extraEnv: { RX_HOST: 'h.example', RX_USER: 'u1', RX_PORT: '2222' } });
  const a = r.sshArgv.join(' ');
  for (const o of ['BatchMode=yes', 'ConnectTimeout=5', 'ServerAliveInterval=5', 'ServerAliveCountMax=2',
    'StrictHostKeyChecking=yes', `UserKnownHostsFile=${path.join(dir, 'known_hosts')}`, 'IdentitiesOnly=yes']) {
    assert.ok(a.includes(`-o ${o}`), `missing ${o}`);
  }
  assert.ok(a.includes(`-i ${path.join(dir, 'key')}`));
  assert.ok(a.includes('-p 2222') && a.includes('-l u1'));
  assert.ok(r.sshArgv.includes('-T') && r.sshArgv.includes('-F'));
  assert.equal(r.sshArgv.at(-1), 'h.example');
  assert.ok(a.includes('ControlMaster=auto'));
  assert.ok(!run(['gh', 'x'], { response: trailer(), extraEnv: { RX_CONTROL: '0' } }).sshArgv.join(' ').includes('ControlMaster'));
});

test('a key that is group/other readable is used through a 0600 copy', () => {
  const loose = path.join(dir, 'loose-key');
  fs.writeFileSync(loose, 'LOOSE', { mode: 0o644 });
  fs.chmodSync(loose, 0o644);
  const r = run(['gh', 'x'], { response: trailer(), extraEnv: { RX_KEY: loose } });
  const used = r.sshArgv[r.sshArgv.indexOf('-i') + 1];
  assert.notEqual(used, loose);
  assert.equal(fs.statSync(used).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(used, 'utf8'), 'LOOSE');
});

test('missing key or known_hosts is a clear bridge error', () => {
  const k = run(['gh', 'x'], { extraEnv: { RX_KEY: path.join(dir, 'nope') } });
  assert.equal(k.status, 70);
  assert.match(k.stderr, /ssh key .* is the key mounted/);
  const h = run(['gh', 'x'], { extraEnv: { RX_KNOWN_HOSTS: path.join(dir, 'nope') } });
  assert.equal(h.status, 70);
  assert.match(h.stderr, /known_hosts/);
});

test('stdin is never forwarded: the request is all that goes over the wire', () => {
  const none = run(['gh', 'x'], { response: trailer(), input: 'SECRETDATA' });
  assert.equal(none.sent, `${JSON.stringify({ v: 1, argv: ['gh', 'x'], cwd: fs.realpathSync(dir) })}\n`);
  const flag = run(['--stdin', 'gh', 'x'], { response: trailer(), input: 'DATA' });
  assert.equal(flag.status, 2);
  assert.equal(flag.sent, '');
});

test('command names with paths or odd characters are refused locally', () => {
  for (const bad of ['/usr/bin/docker', '../gh', 'gh;id', '-x']) {
    const r = run([bad], { response: trailer() });
    assert.equal(r.status, 2, bad);
  }
});

test('--install-shim writes an executable shim that execs hostexec with "$@"', () => {
  const r = run(['--install-shim', 'gh'], { extraEnv: { RX_HOSTEXEC_BIN: "/usr/local/bin/host'exec" } });
  assert.equal(r.status, 0, r.stderr);
  const p = path.join(dir, 'shims', 'gh');
  const body = fs.readFileSync(p, 'utf8');
  assert.match(body, /^#!\/bin\/sh\n/);
  assert.ok(body.includes(`exec '/usr/local/bin/host'\\''exec' gh "$@"`));
  assert.equal(fs.statSync(p).mode & 0o777, 0o755);
  // the shim really works: it runs through hostexec and keeps argv and cwd
  const wrapper = path.join(dir, 'hxwrap');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${hx} "$@"\n`, { mode: 0o755 });
  run(['--install-shim', 'glab'], { extraEnv: { RX_HOSTEXEC_BIN: wrapper } });
  fs.writeFileSync(path.join(dir, 'response'), trailer({ code: 5 }));
  const s = spawnSync(path.join(dir, 'shims', 'glab'), ['mr', 'a b'], {
    cwd: dir, encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, RX_KEY: path.join(dir, 'key'),
      RX_KNOWN_HOSTS: path.join(dir, 'known_hosts'), RX_CONTROL_DIR: path.join(dir, 'ctl') },
  });
  assert.equal(s.status, 5);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'stdin'), 'utf8')).argv, ['glab', 'mr', 'a b']);
});

test('--install-shim refuses bad names and files that are not shims', () => {
  assert.equal(run(['--install-shim', 'ssh']).status, 70);
  assert.equal(run(['--install-shim', '../x']).status, 70);
  fs.mkdirSync(path.join(dir, 'shims'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'shims', 'realtool'), '#!/bin/sh\necho real\n');
  const r = run(['--install-shim', 'realtool']);
  assert.equal(r.status, 70);
  assert.match(r.stderr, /not a hostexec shim/);
});

test('a long denial reason (1500 and 20000 bytes) is parsed as a trailer, not a bridge error', () => {
  for (const n of [1500, 20000]) {
    const reason = 'r'.repeat(n);
    const r = run(['gh', 'api'], { response: `some output\n${trailer({ code: 13, denied: true, reason })}` });
    assert.equal(r.status, 13, `reason of ${n} bytes`);
    assert.equal(r.stdout, 'some output\n');
    assert.ok(r.stderr.includes(reason));
    assert.ok(!r.stdout.includes('@@RX-EXIT@@'));
  }
});

test('the host is passed after "--": a host starting with "-" is never an ssh option', () => {
  const r = run(['gh', 'x'], { response: trailer(), extraEnv: { RX_HOST: '-oProxyCommand=touch /tmp/pwned' } });
  assert.equal(r.sshArgv.at(-2), '--');
  assert.equal(r.sshArgv.at(-1), '-oProxyCommand=touch /tmp/pwned');
});

test('key copy: written 0600 via rename, left alone when unchanged, replaced when the key rotates', () => {
  const loose = path.join(dir, 'rot-key');
  fs.writeFileSync(loose, 'ONE', { mode: 0o644 });
  fs.chmodSync(loose, 0o644);
  const ctl = path.join(dir, 'ctl-rot');
  const env = { RX_KEY: loose, RX_CONTROL_DIR: ctl };
  run(['gh', 'x'], { response: trailer(), extraEnv: env });
  const copy = path.join(ctl, 'key');
  assert.equal(fs.readFileSync(copy, 'utf8'), 'ONE');
  const old = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(copy, old, old);
  const ino = fs.statSync(copy).ino;
  run(['gh', 'x'], { response: trailer(), extraEnv: env });
  assert.equal(fs.statSync(copy).mtimeMs, old.getTime(), 'unchanged key: copy not rewritten');
  assert.equal(fs.statSync(copy).ino, ino);
  fs.writeFileSync(loose, 'TWO');
  run(['gh', 'x'], { response: trailer(), extraEnv: env });
  assert.equal(fs.readFileSync(copy, 'utf8'), 'TWO', 'rotated key replaces the copy');
  assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(ctl).filter((f) => f.startsWith('key.tmp')), [], 'no temp file left behind');
  assert.equal(fs.statSync(ctl).mode & 0o777, 0o700);
});

test('a control dir that is a symlink (planted in /tmp) is refused', () => {
  const real = path.join(dir, 'ctl-real');
  fs.mkdirSync(real, { mode: 0o700 });
  const link = path.join(dir, 'ctl-link');
  fs.symlinkSync(real, link);
  const r = run(['gh', 'x'], { response: trailer(), extraEnv: { RX_CONTROL_DIR: link } });
  assert.equal(r.status, 70);
  assert.match(r.stderr, /not a plain directory/);
});
