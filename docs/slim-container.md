# Slim container: build, deploy, rollback, host CLIs

The RemoteCLI container is the published npm package (`@tunghuynh/remotecli@VER`) on `node:22-bookworm-slim`. It has no
source build, and no real `gh`, `glab`, `docker` or `wrangler`. Those run on the host through a broker, reached with
`hostexec` and shims (see `docs/host-broker.md` for the host side). Files live in `deploy/slim/`.

## Honest threat statement (read first)

- **Anyone who can log in to RemoteCLI, or take over its agent, is root on this host.** The agent controls docker
  through the broker, which is root-equivalent, and holds the ssh key that reaches the broker. The broker grammar, audit
  log and shims add friction and a trail; they are not a sandbox.
- The front door is unchanged by decision (public through nginx, app login only; no VPN, mTLS or IP allowlist). The login
  page is the only barrier against strangers. TOTP is opt-in; enforcing it is strongly recommended.
- Agent shell and server share uid `node`: the agent can read the app's secrets (master key, `auth.db`) and the mounted
  ssh key. Mitigations: key id in the audit log, rotation on suspicion, key path outside every bind allowlist.
- **The shared live `~/.claude` bind (a user decision, kept) lets the agent plant `settings.json` hooks, `statusLine`,
  custom commands and plugins that run as `dev` the next time `dev` runs Claude Code on the host.** Treat `~/.claude`
  as agent-writable input when you use Claude on the host.
- Anything the agent can write and root or `dev` later runs is a path to root. Therefore the control scripts run from a
  root-owned copy (`/opt/remotecli/deploy`), the scripts refuse to run from anything else, and only command-line flags
  (never environment variables) can change what they trust.
- Shims are a convenience, not enforcement. Enforcement is that the container has neither the real binaries nor the
  credentials.

### Existing host-root path: the docker data root under `/u01`

On this host the docker data root is `/u01/app/docker`, and `/u01` is mounted whole into the container (a user decision:
the container keeps `/u01` as today). Whoever can write inside a docker data root can plant files that the docker daemon
(root) later uses, so **an agent-writable data root is already a host-root path, independent of this plan.** The deploy
script therefore refuses a bind source that equals or contains the data root (symlinks resolved) and your deploy will stop
with that message until one of these is done:

1. Host-side remediation (recommended): `chown root:root /u01/app/docker && chmod 0710 /u01/app/docker` (and check that
   nothing under it is group/other-writable), or
2. narrow the container's `/u01` mount to the project directories (`--project-dir` takes one directory; edit `MOUNTS` for
   several), or
3. consciously accept it: `deploy-container.sh VERSION --allow-docker-root-mount` (command-line flag only, off by
   default, prints a loud warning). Use this only until the remediation is done.

## Files

| File | Purpose |
|---|---|
| `Dockerfile` | slim image; `REMOTECLI_VERSION` and `CLAUDE_CODE_VERSION` build args are required (exact versions) |
| `build-image.sh` | build from npm, measure disk, self-check, smoke test on a copy of `auth.db` |
| `deploy-container.sh` | the only way to recreate the live container; also `rollback` |
| `install-deploy.sh` | copy scripts + image files to `/opt/remotecli/deploy` and write the sha256 file |
| `hostexec` | bridge client (Node ESM, no dependencies) |
| `PATH-matrix-check.sh` | prints `command -v` for `gh glab wrangler docker` (installed as `path-matrix-check`) |
| `tests/` | `bash tests/run.sh` (stub docker, runs the hostexec `node --test` too) |

## Trust model of the control scripts

- `PATH` is pinned to `/usr/sbin:/usr/bin:/sbin:/bin` as the first statement of `deploy-container.sh`,
  `build-image.sh` and `install-deploy.sh` (interpreter `/bin/bash`); `docker` is resolved once to an absolute path and
  refused if it lives under `/u01` or `/home`.
- **Environment variables are ignored.** Settings (`--name --claude-home --project-dir --home-volume --data-volume
  --key-src --known-hosts-src --backup-root --sha-file --min-free-gb --health-tries --rx-host --rx-user --rx-port
  --docker ...`) change only by command-line flags that `dev` types. Run with a clean environment: `sudo` resets it, or use
  `env -i /opt/remotecli/deploy/deploy-container.sh ...` (bash reads `$BASH_ENV` before any script line can run).
- **Trust check** (skipped only by the explicit `--no-verify`, for development): the script, `/etc/remotecli/deploy.sha256`
  and every parent directory of both must be owned by root and not group/other-writable (a sticky shared directory such as
  `/tmp` is tolerated only as a distant ancestor), and the script's sha256 must match the file. `build-image.sh` applies the
  same rules to its image files. Ownership is the real protection: a copy edited to delete the check cannot refuse itself,
  so `dev` must only run the installed root-owned copy. `--trusted-uid N` exists for the test-suite only (it also accepts
  files owned by uid N) and prints a warning.
- `install-deploy.sh` refuses a `--prefix` or `--sha-file` under `/u01` or `/home`, refuses a source directory that is
  group/other-writable unless `--force-source`, and prints the sha256 of every source file before it installs anything.
  Compare the printed hashes with the verified tarball (see "Get the tooling from npm"), then install.

### Cutover audit (once, before the first protected deploy)

The whole `/home/dev` has been writable by the agent until now. Before trusting anything run from there, `dev` reviews
for agent edits: `~/.bashrc`, `~/.profile`, `~/.bash_profile`, `~/.local/bin`, `~/.ssh/authorized_keys`, `~/backups`
(including old backup directories and anything that is executed from them), `~/.npmrc`, `~/.gitconfig`, and `crontab -l`.
Restore from a known-good source anything suspicious, and rotate credentials that were readable from there.

### Retire the old control scripts

After `install-deploy.sh`, the old control scripts under `/u01/workspace/claudecodeui-remote`
(`deploy-container.sh`, `build-image.sh`, `deploy-now.sh`, `switchover.sh`, and any other wrapper that calls docker as `dev`)
must be removed or renamed **by `dev`**, otherwise the protected path protects nothing: the agent can still edit them and
`dev` can still run them. This work does not delete them for you.

## Image

- Entry point: `npm root -g` is `/usr/local/lib/node_modules` in the node image; `package.json` has
  `main = dist-server/server/index.js`, the same file the old image started from `/app`. `CMD` is
  `node /usr/local/lib/node_modules/@tunghuynh/remotecli/dist-server/server/index.js`; `/app` is a symlink to the
  package directory. The build fails if the file is not there.
- Install order: `npm install -g --ignore-scripts`, link `@vscode/ripgrep/bin/rg` to `/usr/bin/rg` (its postinstall
  downloads from GitHub), then `npm rebuild` and the package's `fix-node-pty.js`. No compiler is installed; node-pty
  and sharp come as prebuilds and bcryptjs is pure JS.
- Reproducibility: `@anthropic-ai/claude-code` is pinned by the `CLAUDE_CODE_VERSION` build arg (exact version, no default;
  `build-image.sh` takes `--claude-code-version` or reads it from the live container). The published RemoteCLI package has no
  `npm-shrinkwrap.json`, so its own dependency tree is still resolved at build time; shipping a shrinkwrap in the package
  would make builds fully reproducible (follow-up, not done here).
- Environment: `HOST=127.0.0.1`, `SERVER_PORT=3001`, `REMOTECLI_DISABLE_SELF_UPDATE=1` (the in-app update would
  install into the container layer and be lost), `RX_KEY=/run/rx/rx-key`, `RX_KNOWN_HOSTS=/run/rx/rx-known_hosts`.
- `PATH` starts with `/usr/local/shims` in the image `ENV`, `/etc/profile.d/00-hostexec-shims.sh` and
  `/etc/bash.bashrc`. User `node`. The code is root-owned.
- `.dockerignore` excludes only what the image does not COPY (`tests`, the three control scripts, `*.md`); the test-suite
  checks that every `COPY` source of the Dockerfile stays in the context.
- Home volume: `/home/node` is the named volume `remotecli-home` (no `VOLUME` instruction, so no anonymous volumes). The
  deploy script seeds it with a one-shot root container (`chown 1000:1000`) and verifies `stat -c %u` is `1000`.
  `~/.remotecli` is the data volume `cloudcli-remote-data` (the live volume, shared, never copied).
  `~/.claude` and `~/.claude.json` are bind mounts from the host's `/home/dev`, shared live with no copy. The whole
  `/home/dev` is not mounted.

## Get the tooling from npm (the only supported source)

The app and the tooling that deploys it are one published package, `@tunghuynh/remotecli@VERSION`: the image installs the
app from npm, and this package also carries `deploy/broker`, `deploy/slim` and the three docs. Do not clone the repository
to set a host up: one pinned version gives a matching app and tooling, and the published tarball is what you verify.
The tooling ships from the first release whose tarball contains `deploy/` (check with `tar tzf` below); older releases
do not have it.

On the host, as root, in a root-owned directory (the install scripts refuse a source that group or other can write):

```bash
V=<version>                                   # the release to deploy
D=/root/remotecli-$V; install -d -m 700 $D; cd $D
npm pack @tunghuynh/remotecli@$V               # npm checks the download against the registry integrity itself
npm view @tunghuynh/remotecli@$V dist.integrity
echo "sha512-$(openssl dgst -sha512 -binary tunghuynh-remotecli-$V.tgz | base64 -w0)"   # must be identical
tar tzf tunghuynh-remotecli-$V.tgz | grep -c "^package/deploy/"            # > 0: this release ships the tooling
tar xzf tunghuynh-remotecli-$V.tgz            # unpacks to ./package (root-owned, mode 644/755)
cd package                                    # every path below is relative to this directory
```

Upgrade flow for every new release `V2`: repeat the block above for `V2` in a new directory, then
`sudo deploy/slim/install-deploy.sh --dry-run` (compare the printed hashes with that tarball), `sudo deploy/slim/install-deploy.sh`,
and, only if the broker changed, `sudo deploy/broker/install-broker.sh` (idempotent; it never overwrites `broker.json` or
the policy files). Then build and deploy `V2` as below. The previous directory is the rollback source for the tooling.

## Build

```bash
sudo deploy/slim/install-deploy.sh --dry-run   # review what it would do (run from the unpacked package)
sudo deploy/slim/install-deploy.sh             # /opt/remotecli/deploy + /etc/remotecli/deploy.sha256
/opt/remotecli/deploy/build-image.sh $V --dry-run
/opt/remotecli/deploy/build-image.sh $V [--claude-code-version X.Y.Z]
```

The build refuses under 3 GB free on the docker root. The unpacked package is more than 1.4 GB, the layer sits next to the
npm download and the build cache grows on top. A watchdog stops the build under 512 MB free. Free space before/after and
image size are printed (record them: this is the measured build cost). Nothing is pruned automatically: `--prune` opts in to
`docker image prune -f` and `docker builder prune -f`, which are **host-wide** (all dangling images and all unused build
cache, also other projects').

## Deploy

```bash
/opt/remotecli/deploy/deploy-container.sh 1.3.3 --dry-run   # exact docker commands, nothing executed
/opt/remotecli/deploy/deploy-container.sh 1.3.3
```

Order: checks (trust, disk, old env, `HOST`, mounts, busy), backup, create new (not started), seed volume, migrate layer
state, bridge ping, busy check again, stop old, rename old to `<old>-prev-<UTC yyyymmddThhmmssZ>`, start new, wait up to 90 s
for `/health`.

- Mounts are the `mounts_def` array at the top of the script, explicit and re-added on every recreate. Every bind source is
  resolved with `realpath` before it is judged. The script refuses a list that contains `/`, a whole home (`/home`,
  `/home/dev`), `/etc`, `/etc/remotecli` or any file in it other than the key and known_hosts files, `/opt/remotecli`, the
  docker socket, anything inside the docker data root, anything that equals or contains the data root (see above,
  `--allow-docker-root-mount`), or a directory holding the scripts.
- Secrets (setup token, master key) reach the container through a private env file (`--env-file`, mode 600, removed after),
  never on a command line and never in `--dry-run` output; this includes the recreate path used by rollback. Carried from the
  old container: `REMOTECLI_*`, `CLOUDCLI_*`, `TRUST_PROXY`, `CLAUDE_CLI_PATH`. Never `ANTHROPIC_*`. An old container whose env
  cannot be read or is empty is refused (it would drop the setup token and master key).
- `HOST`: the script refuses when the old container or the image has `HOST` other than `127.0.0.1`.
- Layer migration (first cutover): the old container's writable layer holds tool state that the volume does not. Only when the
  home volume is empty (or `--migrate-layer` forces it) the script copies this allowlist with `docker cp`:
  `.claude-code-ui .codex .cursor .local .config .fonts .agent-browser .codegraph`, sets ownership to uid 1000 and verifies it.
  It never copies `.npmrc .ssh .bashrc .bash_profile .gitconfig`, and prints what was and was not migrated. Anything else in
  that layer is not copied either (`docker diff <old>` shows it). The `-prev` container holds the only copy of the unmigrated
  state, so the script no longer prints a `docker rm` hint: review `docker diff` first and remove it only after that.
- Ping: `hostexec --ping` runs from the new image with the same key mounts on `--network host`. A failed ping stops the
  deploy before the old container is touched (`--skip-bridge-check` overrides).
- Busy check: `docker top` minus init (`docker-init`/`tini`), the server process and the healthcheck probe. Any other
  process (claude, shells, MCP servers) is treated as a live session; `--yes` is required to continue. It can over-count.
  It runs at the start and again right before the stop.
- Backup before stop: `VACUUM INTO` copy of `auth.db`, the master key env lines and `remote-master.key` if present, in
  `BACKUP_ROOT/pre-<UTC stamp>-<version>` (mode 700, files 600; they contain secrets). The newest is chosen by stamp, never
  by version string.
- Stop-then-start only (`--network host`, port 3001): never two containers side by side. Every stopped `-prev`, `-failed`
  and `-rolledback` container gets `docker update --restart=no`, so the daemon never brings it back on its own.
- Automatic rollback applies only inside the 90 s health window, before the new container counts as live. If any step
  fails while production is down (a rename, the restart of the old container, the automatic rollback itself), the script
  prints `NO CONTAINER RUNNING: ...` with the exact commands to run by hand; an unexpected exit in that window prints the same.
- The rollback target (previous container, backup directory, old image) is recorded in labels on the new container
  (`remotecli.rollback.prev`, `remotecli.rollback.backup`, `remotecli.rollback.image`).

## Rollback rule

The repo has no schema version: `server/modules/database/migrations.ts` rebuilds tables at boot, so an older release
may not read an `auth.db` the new release migrated.

- Inside the 90 s window the script starts the old container again by itself. If the old one is then unhealthy, the
  new release migrated the database: run the rollback below.
- After the new container has been live, rollback means restoring the pre-deploy backup and losing everything written
  since (users, sessions, settings):

```bash
/opt/remotecli/deploy/deploy-container.sh rollback --accept-data-loss [--prev NAME] [--backup DIR] [--yes] [--dry-run]
```

  Without `--accept-data-loss` it only prints this explanation. `--backup` is made absolute and must be a directory with an
  `auth.db`; this is checked before anything is stopped. Backup default: the label on the current container, else the newest
  by stamp. It stops the current container, copies the current `auth.db` to `auth.db.before-rollback-<time>` in the data
  volume, restores the backup, renames the current container to `<name>-rolledback-<time>` and starts the previous one. An old
  container created without `HOST=127.0.0.1` is recreated from its image with `HOST=127.0.0.1` forced through an env file.
  **When no `-prev` container exists** (for example after a failed automatic rollback) it restores the backup into the volume
  and restarts the CURRENT container.
- Failure handling: if anything fails after the stop, the script undoes its renames, restarts the current container and prints
  `ROLLBACK FAILED, <name> restarted` (or `stopped`) with the exact manual commands. It never leaves production stopped silently.
- Keep a `-prev` container until you are happy with the migration (see above), then `docker rm` it.

## Host CLIs through the bridge

`hostexec <cmd> args...` sends one JSON object on ssh's stdin (`{"v":1,"argv":[...],"cwd":"..."}`; never an `env` key)
to the forced command on the host. ssh options: `BatchMode=yes ConnectTimeout=5 ServerAliveInterval=5
ServerAliveCountMax=2 StrictHostKeyChecking=yes`, pinned `UserKnownHostsFile`, `IdentitiesOnly`, `-F /dev/null`, no tty, and the
host after `--` so a hostile `RX_HOST` cannot become an option. The last bytes of stdout are a trailer
(`\n@@RX-EXIT@@{"code":..,"denied":..,"truncated":..,"reason":..,"v":1}\n`); only the final one counts. The last 64 KiB of
stdout are held back, so a long denial reason still parses. The trailer is stripped and its `code` becomes the exit status.
Denials print the reason on stderr; truncation is marked on stderr.

| Exit | Meaning |
|---|---|
| command's code | normal |
| 126 | denied and the broker sent code 0 |
| 70 | bridge error: ssh 255, no trailer, missing key/known_hosts: "host broker unreachable or answered without a result" |
| 124 | local deadline (`RX_DEADLINE`, default 600 s) hit; the host call may still be running |

Config (env, inside the container): `RX_HOST` (127.0.0.1), `RX_USER` (rxuser), `RX_PORT` (22), `RX_KEY`, `RX_KNOWN_HOSTS`,
`RX_DEADLINE`, `RX_CONTROL=0` to switch ssh connection sharing off. By default `ControlMaster=auto, ControlPersist=10` in
`${XDG_RUNTIME_DIR:-/tmp}/rx-ctl-<uid>` shares one connection so parallel shim calls do not hit sshd `MaxStartups`
and `MaxSessions`; the short persist time keeps a revoked key from lingering. The control directory must be a plain
directory owned by the caller (mode 0700); a symlink or foreign directory is refused. A key that is group/other readable
is used through a 0600 copy in that directory (temp file in the same directory, then rename; rewritten only when the
content changes); the key must be readable by uid 1000.

Shims: `hostexec --install-shim <cmd>` writes `/usr/local/shims/<cmd>`: `exec /usr/local/bin/hostexec <cmd> "$@"`. It
refuses names like `ssh`, `sh`, `node` and files that are not shims. The image installs `gh glab wrangler docker`.

### Known limits

- No tty and no interactive prompts (`gh auth login`, `docker run -it`, editors).
- Container-only paths (`/tmp`, the container home) are invisible to host commands. Paths must exist with the same path on
  both sides (the `PROJECT_DIR` mount); the broker decides which `cwd` values it accepts.
- Stdin is not forwarded by default: the request is all that goes over the wire. `--stdin` appends up to
  `RX_FORWARD_STDIN_MAX` (1 MiB) after the request line and only works if the broker accepts it.
- Long output is truncated by the broker with a marker on stderr.
- Absolute paths (`/usr/bin/docker`) and `npx wrangler` are not covered by shims.

### PATH test matrix

Inside the container run `path-matrix-check` (or `command -v gh glab wrangler docker`) from each spawn path. Expected:
`/usr/local/shims/<cmd>` for all four.

| Spawn path | How to run it | Expected |
|---|---|---|
| terminal PTY (shell tab) | type `path-matrix-check` | shims; the PTY code puts `~/.npm-global/bin` first (`prioritizeUserNpmGlobalBin` in `server/modules/websocket/services/shell-websocket.service.ts`), so a user-installed `wrangler` there would win |
| Claude Bash tool (SDK) | ask the agent to run `path-matrix-check` | shims |
| plugin process | `plugin-process.service.ts` passes a reduced env: check what PATH it carries | shims if PATH is inherited, otherwise not covered |
| MCP stdio server | a server command `path-matrix-check` | shims if the server inherits PATH |

Record the results per release. Where a path misses the shim, the real binaries being absent is what holds.

## Key rotation and revocation runbook

1. On the host generate a new key pair with a new key id in the comment (host-side procedure: `docs/host-broker.md`),
   add its public line to the root-owned `authorized_keys` of `rxuser` next to the old one.
2. Put the private key at `--key-src` (default `/etc/remotecli/rx-key`) by writing into the same file
   (`cat new > rx-key`). A single-file bind mount keeps pointing at the old inode after `mv`; or recreate the container
   with `deploy-container.sh`.
3. Check: `docker exec remotecli hostexec --ping` must succeed with the new key id in the audit log.
4. Remove the old public line from `authorized_keys`. **Removing the line does not close connections that are already
   established.** Cut them on the host: `pkill -KILL -u rxuser` (or `loginctl terminate-user rxuser`). Then close the
   container's shared master: `docker exec remotecli sh -c 'for s in /tmp/rx-ctl-*/*; do ssh -O exit -S "$s" x 2>/dev/null; done'`
   (or `docker exec remotecli pkill -u node -x ssh`); it would also expire 10 s after its last use.
5. On suspicion of takeover do steps 4's host-side kill and the line removal first and rotate afterwards. The host key pin
   (`rx-known_hosts`) changes only when sshd's host key does.

## Tests

These tests live in the repository only (the published package does not ship `tests/`). From a checkout:

```bash
bash deploy/slim/tests/run.sh          # shell assertions with a stub docker + node --test for hostexec
node --test deploy/slim/tests/hostexec.test.mjs
npx tsx --tsconfig server/tsconfig.json --test server/modules/system/tests/package-tooling.test.ts   # packs the real package and runs the tooling from the unpacked layout
```

The stub cannot prove real docker, sshd or key-permission behaviour; see the checklist in the delivery report for what to
verify on the host once.
