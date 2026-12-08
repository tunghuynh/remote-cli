# Host broker (`rx`, `rx-docker`, `rx-policy`)

The RemoteCLI container has no `gh`, `glab`, `wrangler` or `docker` and none of their credentials. When the
agent needs one, the client (`hostexec`) opens an ssh session to the host user `rxuser`, whose key can run
exactly one thing: the broker `rx`. The broker checks the request against a positive grammar and a live
policy, runs the tool on the host with a clean environment, and streams the result back.

Code: `deploy/broker/` (Python 3.9, stdlib only, no third-party packages, no node on the host).

## Honest threat statement (read first)

- **Anyone who can log in to RemoteCLI, or take over its agent, is root on this host.** Docker is
  root-equivalent, the agent has full control of docker through the broker, and it holds the ssh key that
  reaches the broker. The grammar, the policy, the audit log and the front door lower the likelihood and add
  friction. They are not a sandbox.
- **Host-escape options cannot be fully prevented.** With full docker and project dirs the agent can write,
  a bind source is resolved by dockerd after the broker checked it, so a path swapped in between (a flipper
  alternating a directory and a symlink to `/` was measured at 1 hit in 30 requests against the first design)
  can still land. The grammar, the path rule and the post-start check are speed bumps that make this noisy and
  slower, not a wall. Treat the agent as root on this host; the user accepted that scope.
- The agent shell and the app server share one uid in the container, so the agent can read the mounted key.
  Mitigations: key id in the audit log, rotation on suspicion, the key directory excluded from every bind
  allowlist.
- Anything the agent can write and that root or `dev` later runs is a path to root. Keep control scripts
  (this broker, deploy scripts, policy) outside every agent-writable and every bindable path.
- Accepted residual risks: tools running agent-written files as `rxuser` (git config and hooks), `docker
  inspect` returning container env secrets (visible in the audit log), anything granted by ACL on project
  dirs.
- The front door (public through nginx, app login only) is unchanged by decision. The login page is the only
  barrier against strangers; enforcing TOTP is recommended.

## Request and response (wire protocol v1)

Request: exactly ONE JSON object on stdin, UTF-8, at most `max_request_bytes` (64 KiB). Nothing but
whitespace may follow it.

```json
{"v":1,"argv":["gh","pr","list"],"cwd":"/srv/app"}
{"v":1,"verb":"ping"}
```

Refused: unknown keys (including `env`), duplicate keys, NUL (raw or `\u0000`), invalid UTF-8, NaN, too many
or too long arguments (64 / 4096), a relative `cwd`, a body with bytes after the object. `SSH_ORIGINAL_COMMAND`
is never read.

Response: the tool's stdout goes to the broker's stdout and its stderr to the broker's stderr, streamed. The
LAST bytes of stdout are always a newline, then `@@RX-EXIT@@`, one JSON object and a newline:

```
@@RX-EXIT@@{"code":0,"denied":false,"truncated":false,"reason":null,"v":1}
```

- A refusal writes a human message to stderr, no stdout, and `code:126, denied:true, reason:<code>`.
  Reasons: `bad-request grammar refused-flag path-denied protected policy-denied policy-invalid config-invalid
  rate-limited not-installed compose-denied compose-unsupported-yaml compose-invalid dockerfile-denied docker-unavailable post-start-mismatch`.
- `ping` answers `pong` with `code:0`, also when the policy is broken (a warning goes to stderr).
- Output cap (`max_output_bytes`, 1 MiB) and wall clock (`timeout_seconds`, 120 s; `verb_timeouts`, default
  `{"wrangler dev": 900}`): on either, the child's whole process group is killed, `truncated:true`; timeout
  is `code:124`, a cap kill is `137`.
- The broker process exits 0 whenever it produced a trailer, so ssh's own 255 means a transport failure only.
  Client rule: honour only the final trailer.

## Grammar

Everything is a closed table: full spelling only, `--flag=value` and `--flag value` both accepted, `--` ends
flags, no abbreviations, no bundled or attached short flags (`-it`, `-p8080:80` are refused). The broker
runs the **canonical** form (`--flag=value`, long names), and policy rules match that form too.

- **gh/glab inputs**: `--repo`/`-R` must be `OWNER/REPO` or `HOST/OWNER/REPO` with HOST in `forge_hosts`
  (default github.com, gitlab.com); URL arguments must be `https` on an allowed host; `--jq` and `--template`
  are refused unless `allow_output_templating` is true.
- **gh**: `pr` (list view status diff checks create comment review merge close reopen ready edit), `issue`
  (list view status create comment close reopen edit), `repo view|list`, `run` (list view watch rerun
  cancel), `workflow list|view`, `release list|view`. Never: alias, extension, config, api, auth, ssh-key,
  gpg-key, secret, codespace, `--hostname`, `--header`, `--input`, `--body-file`, file-valued flags.
- **glab**: `mr` (list view diff create note approve merge close reopen), `issue` (list view create note
  close reopen), `ci` (list status view trace run). Never: alias, config, api, auth, `--hostname`.
- **wrangler**: whoami, deployments, tail, versions (list view upload deploy), deploy, dev, secret
  (put delete list), kv (namespace and key verbs), r2 (bucket and object get/delete verbs). Never: login,
  logout, publish, `--api-token`, `--config`, file-valued flags. `dev` is forced to `--ip=127.0.0.1`, its
  `--port` must be in `wrangler_dev_ports` (8787-8799), and it gets the longer deadline. `wrangler secret
  put` reads its value from stdin, which the broker does not provide: use another route for secret values.
  `deploy` and `dev` run project code (`wrangler.toml` build commands, plugins) as `rxuser`; the port in
  `wrangler.toml` cannot be enforced, only `--port`.
- **docker**: containers (`run create start stop restart rm exec cp logs inspect update ps`), images (`pull
  build tag rmi prune images`), `volume`, `network`, `compose` (`up down ps logs config pull build start
  stop restart rm`). No global options, never `plugin context login commit push load save export`, never the
  daemon.
  - `run`/`create`: only `--name -e -p --network --restart --user --volume --mount --volumes-from --rm -d -i
    -t -w --entrypoint -l -m --cpus --read-only --pull --platform --init --hostname --network-alias
    --stop-timeout`. Flags after the image belong to the container. `--user` may not be root.
  - Always refused: `--privileged --pid --cap-add --device --security-opt --userns --ipc --uts
    --cgroup-parent --sysctl --net --network host|container:*`, `--env-file`, volume driver options
    (`-o`, `--opt`, `volume-opt`, `volume-driver`), mounting a container runtime socket.
  - Bind sources (`-v`, `--mount type=bind`, `cp`, `build`, compose) must resolve (realpath) inside
    `project_dirs` and outside `excluded_paths`. Named volumes carry no driver options.
  - `--volumes-from`: rx-docker inspects the target and refuses one that mounts a runtime socket or a bind
    outside the project dirs.
  - Protected containers (`protected_containers` globs, default `remotecli*`, `cloudcli*`): `exec rm stop
    restart cp update network connect|disconnect` are refused. rx-docker resolves every container reference to
    its full id, passes the id to docker, and checks the name again with that id right before running (a
    rename in between is caught; a swap after that is not). `logs` and `inspect` still work.
  - Protected images (`protected_images`, same defaults): `tag` to them, `rmi`/`image rm` of them, and
    `image prune --all` are refused (by name; an image reached only by id is not covered).
  - `--user`: the non-root check is lexical (it looks at the text of `--user`), not a guarantee: an image
    whose entrypoint switches user, or a numeric id that maps to root inside the image, passes. Set
    `require_nonroot_user: true` to make `run`, `create`, `exec` and every compose service require an explicit
    non-root user.
  - `build`: context under the project dirs, no `-f -`, no remote contexts, none of `--allow --network
    --ssh --secret --output`. rx-docker reads the Dockerfile itself, refuses `# syntax=`, `# escape=` and
    `RUN --mount|--security|--network`, then hands docker those exact bytes on stdin (`-f -`) from a pinned
    context directory.
  - `compose`: files are copied byte-for-byte to a root-owned 0700 temp dir. The text is not parsed with
    regexes: a file is accepted only if it fits a conservative YAML subset, otherwise it is refused with
    `compose-unsupported-yaml` (non-ASCII or BOM, tabs, backslashes, control characters, tags `!`, anchors and
    aliases `& *`, merge keys `<<`, explicit keys `?`). On that subset `include`/`extends` are refused and
    every `env_file` path is checked against the project dirs BEFORE `docker compose config` (which reads
    env files as root) runs, with `--no-env-resolution`, `--env-file /dev/null` and a clean env; the resolved model is validated (positive key list per service; no privileged, cap_add,
    devices, security_opt, volumes_from, host network/pid/ipc/uts, userns, sysctls, remote or relative build
    contexts, build ssh/secrets, volume or network driver_opts, `file:` secrets outside the project dirs);
    external networks are refused unless named in `compose_external_networks` (default none), and any network
    named or targeting `host`, `none`, `bridge`, `container:*` or `service:*`; Dockerfiles of services with
    `build:` are read and scanned; `compose -p` projects that own a protected container cannot be stopped,
    removed or recreated; `up` and the rest then run from a 0600 resolved file of at most `compose_max_bytes`; the temp dir is
    always removed.

Path rule and what it does not stop. `cwd`, the build context, compose project dir and `cp` host dir are
opened first, the opened inode's real path is read from `/proc/self/fd` and checked, and the process `fchdir`s
into that fd; docker then gets `.` or `./name`. Every path that dockerd or compose resolves again (bind
sources, `cp` destinations, build contexts and Dockerfiles, compose files, and the `volumes`, `build.context`,
`secrets`/`configs` `file:` and `env_file` paths inside a compose model) must pass the **strict rule**: starting
at the `project_dirs` entry, every existing component is a real file or directory (no symlink, no `..`), none is
world-writable, and when `bind_owner_uids` is set each is owned by one of those uids. That removes static
symlink tricks. It cannot stop a writer who swaps a component after the check.

Post-start check (narrows the window, does not close it). For `run`, `create` and `compose up`, rx-docker polls
for the new container(s) while docker runs and once afterwards, reads what docker recorded (`docker inspect`:
bind `Mounts[].Source`, `NetworkMode`, `Privileged`, `PidMode`, `IpcMode`, `UsernsMode`, `CapAdd`, `Devices`,
`SecurityOpt`) and, if any bind source resolves outside `project_dirs`, a runtime socket is mounted, or the
container is on the host network or privileged, runs `docker rm -f` on it and returns reason
`post-start-mismatch`. A container that does harm in the first milliseconds, or whose source is swapped back
afterwards, is not caught.

### Per-tool homes, and what that does not do

Each tool runs with its own HOME and config dirs under `home_dir` (0700, created on first use or by the
installer): `gh` gets `HOME=<home_dir>/gh` and `GH_CONFIG_DIR=<home_dir>/gh/config`, `glab` gets
`GLAB_CONFIG_DIR=<home_dir>/glab/config`, `wrangler` gets `HOME=<home_dir>/wrangler` with `XDG_CONFIG_HOME`
and `XDG_CACHE_HOME` below it. `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_SYSTEM` are `/dev/null`. Log in once per tool
with that environment, for example:

```bash
sudo -u rxuser env HOME=/var/lib/remotecli/home/gh GH_CONFIG_DIR=/var/lib/remotecli/home/gh/config gh auth login
sudo -u rxuser env HOME=/var/lib/remotecli/home/glab GLAB_CONFIG_DIR=/var/lib/remotecli/home/glab/config glab auth login
sudo -u rxuser env HOME=/var/lib/remotecli/home/wrangler XDG_CONFIG_HOME=/var/lib/remotecli/home/wrangler/.config wrangler login
```

Residual: all tools still run as the same uid, so code that `wrangler deploy` or `dev` runs can read the
Cloudflare token and the project dir, and, knowing the path, the gh and glab token files too. The separate
HOME stops accidental and environment-based discovery only. A bwrap sandbox or a separate uid per tool is the
next step and is not done. rx-docker (root) uses a root-owned HOME and cwd (`docker_home_dir`), never an
rxuser-writable directory.

Not supported (stated, not hidden): tty and interactive prompts, stdin passthrough, file-valued CLI flags,
container-only paths (`/tmp`, container home) as cwd.

## Configuration: `/etc/remotecli/broker.json`

The file must be owned by root (or the running user) and not group/world writable; any unknown key or bad
value refuses every call (`config-invalid`). Keys and defaults:

| key | default | meaning |
|-----|---------|---------|
| `project_dirs` | `[]` | **explicit** directories usable as cwd and as bind/cp/build/compose paths. Empty = every cwd and bind is refused. Never `/u01` as a whole, `/`, `/etc`, `/home`; entries inside an excluded path make the config invalid |
| `excluded_paths` | docker data root, `/etc/remotecli`, `/home`, `/root`, state and log dirs | added to a built-in list that always applies (`/etc /home /root /proc /sys /dev /boot /run /var/lib/docker` and the broker's own dir); put the key dir here |
| `protected_containers` | `["remotecli*","cloudcli*"]` | globs |
| `max_request_bytes` `max_argv` `max_arg_len` | 65536, 64, 4096 | request limits |
| `max_output_bytes` `timeout_seconds` | 1048576, 120 | per call |
| `verb_timeouts` | `{"wrangler dev": 900}` | key is `"<tool> <verb>"` |
| `policy_dir` `policy_owner_uids` | `/etc/remotecli/policy.d`, `[0]` | files must be owned by these uids and not group/world writable |
| `policy_admins` | `["dev"]` | `SUDO_USER` values allowed to run `rx-policy` as root |
| `audit_file` `audit_min_free_bytes` | `/var/log/remotecli/rx-audit.jsonl`, 50 MiB | root-only file; skipped (never blocking) when free space is lower |
| `audit_direct` `audit_command` | `false`, sudo rx-docker `--audit` | rxuser writes the file through the one root helper |
| `logger_bin` | `logger` | journald copy (`logger -t rx`) |
| `rate_limit_per_minute` `rate_state_file` | 120, `/var/lib/remotecli/rx/rate.json` | excess calls are refused and logged once per minute |
| `path` `binaries` `child_env` | `/usr/local/bin:/usr/bin:/bin`, `{}`, `{}` | fixed PATH, per-tool absolute overrides, extra child env (for example `GH_CONFIG_DIR`) |
| `home_dir` `scratch_dir` | under `/var/lib/remotecli` | parent of the per-tool homes, cwd when none is given (rxuser side) |
| `docker_home_dir` `docker_config_dir` | `/var/lib/remotecli/docker-home`, `.../docker-config` | root-owned HOME/cwd and credential-free `DOCKER_CONFIG` of rx-docker; a root instance refuses dirs another uid can write |
| `forge_hosts` `allow_output_templating` | `["github.com","gitlab.com"]`, `false` | gh/glab host allowlist, `--jq`/`--template` |
| `protected_images` | `["remotecli*","cloudcli*"]` | globs |
| `require_nonroot_user` | `false` | explicit non-root user for run/create/exec/compose services |
| `compose_external_networks` | `[]` | external compose networks allowed by name |
| `bind_owner_uids` | `[]` | when set, path components below a project dir must be owned by these uids |
| `stdin_timeout_seconds` | 10 | a client that stalls this long before finishing the request is refused |
| `rx_docker_command` `rx_docker_env` | sudo -n python3 -I -S rx-docker, `{}` | how rx reaches the root half |
| `authorized_keys_file` | `/etc/remotecli/authorized_keys.rx` | used to turn the key used into its comment (key id) |
| `wrangler_dev_ports` | `[8787,8799]` | allowed `wrangler dev --port` |
| `compose_max_bytes` `dockerfile_max_bytes` | 262144, 1048576 | size caps |

`rx` and `rx-docker` find the config at `/etc/remotecli/broker.json`. A non-root instance honours
`RX_CONFIG` (sshd and sudo clean the environment, so only tests can set it); a root instance ignores it.

## Policy

JSON files `/etc/remotecli/policy.d/*.json`, read on every call (no restart). Deny wins, default deny.

```json
{"version":1,"rules":[
  {"id":"no-merge","effect":"deny","command":"gh","argv":["pr","merge"]},
  {"id":"web-only","effect":"allow","command":"docker","argv":["run"],"any":["--name=web*"],"expires_at":"2030-01-31T12:00:00Z"}
]}
```

`argv` matches the canonical argv (after the command name): words (tokens not starting with `-`) as an
ordered prefix, flag patterns (tokens starting with `-`) against ANY canonical flag in any position, so
`{"argv":["run","--volume=*"]}` also hits `run --name=x --volume=...`; with `"exact":true` the word and flag
counts must also be equal. Container arguments after an image that start with `-` count as flags. `any` globs
must each match some token. Globs are `*` and `?` only: no regex. `expires_at` is UTC, exclusive.

**Fail closed**: any unreadable, unparsable, mis-owned, group/world-writable or schema-invalid file, a symlink,
a duplicate rule id, or a missing directory makes every call refuse with `policy-invalid` and the reason on
stderr. The grammar is a ceiling: no allow rule makes a refused flag acceptable. The shipped
`policy.default.json` allows the grammar of gh, glab, wrangler and docker as a starting point.

### `rx-policy` (dev only)

```bash
rx-policy list
rx-policy allow gh pr merge --ttl 10m               # prefix match, expires in 10 minutes
rx-policy deny docker --any=--publish=22:* -- run   # tokens that start with '-' go after --
rx-policy allow wrangler deploy --exact --comment "release 4"
rx-policy revoke r-1a2b3c4d                         # immediate
rx-policy edit                                      # $EDITOR on the dynamic file, validated before it replaces
```

Dynamic rules live in `policy.d/50-dynamic.json`, written under a `flock` on `policy.d/.lock`, validated
(including id clashes with other files), then renamed atomically; expired rules are pruned on write. Only the
`policy_admins` user can run it (sudoers entry for that user alone, password required); no broker verb
changes policy. Every change is audited.

## Audit

Every call that gets past policy writes an intent record (`kind:"start"`: argv, cwd, key id) BEFORE it runs,
then a result record (`kind:"call"`); a client that hangs up mid-call, or a closed stdout pipe, still leaves
both. Refusals have only the result record. `ping` is rate limited but not audited (it spawns nothing). If the
file copy cannot be written (low free space, `audit_min_free_bytes`) the call still runs (fail open by design),
the journal gets a `daemon.crit` `audit-warning` record, and stderr carries a warning: watch the journal.
One JSON line per call to journald (`logger -t rx`) and to a root-only 0600 file, rotated by logrotate:
`ts` (UTC), `kind` (start, call, policy), `key_id` and `key_fp` (from sshd `ExposeAuthInfo` and the
authorized_keys comment), `client`, redacted `argv`, `cwd`, `verb`, `rule`, `result`, `code`, `reason`,
`truncated`, `duration_ms`. Redaction: `NAME=value` arguments, `--env=NAME=value`, flags named
token/secret/password/key/auth, and token patterns (GitHub, GitLab, Slack, AWS, JWT, bearer, URL passwords).
A logging failure never blocks the call and is reported on stderr. `rxuser` can append a forged line through
the audit helper; the journald copy is independent. Redaction also covers `--var NAME:value`,
`wrangler kv key put KEY VALUE`, `Authorization: Basic|Bearer ...` anywhere in an argument, and attached
short flags such as `-eFOO=value`, including for requests the grammar refuses.

## Install

Run from the unpacked npm package, as root (how to fetch and verify it: `docs/slim-container.md`, "Get the tooling from npm"):

```bash
sudo deploy/broker/install-broker.sh --dry-run --project-dir /srv/app     # show what would happen
sudo deploy/broker/install-broker.sh --project-dir /srv/app --policy-admin dev
sudo deploy/broker/install-broker.sh --add-key agent-1 --key-out /root/rx-keys
```

Options: `--skip-validate` (otherwise the install fails when `visudo`, or `sshd` on a real host, is missing),
`--force-source` (otherwise it refuses a source tree that is group/other-writable), `--no-reload`. It prints the
sha256 of everything it installs. It is idempotent. It creates `rxuser` (no password, not in group docker, home 0700), root-owned copies under
`/usr/local/lib/remotecli-broker`, `/etc/remotecli` (config, policy.d, authorized_keys.rx), an sshd `Match
User` snippet (`ForceCommand`, no tty, no forwarding, `PermitUserEnvironment no`, `PermitUserRC no`; it runs
`sshd -t` and removes the snippet on failure), two sudoers snippets validated with `visudo -cf` (rxuser: only
`rx-docker` with no arguments or `--audit`; the admin: only the sub-commands `list edit allow deny revoke` of
`rx-policy`, password required, no `EDITOR` passthrough; `rx-policy` refuses `--config` when run as root), and a logrotate entry. Existing
`broker.json` and policy files are never overwritten. `--prefix DIR` installs under DIR without touching
users, sshd or sudo (for tests).

**`project_dirs` ships empty.** The container may bind-mount `/u01` as a whole; that is the container's
business. The broker needs an explicit list, taken from the real bind-mount inventory, with identical paths on
both sides. Until it is filled the broker refuses every cwd and every bind mount (commands that need neither,
such as `gh repo view o/r`, still work).

Install `gh`, `glab`, `wrangler` system-wide and log in once as `rxuser` with scoped tokens (GitHub
fine-grained PAT, minimal GitLab scopes, Cloudflare token limited to Workers/KV/R2). Never copy `dev`'s `.ssh`,
`.npmrc` or `.claude/.credentials.json`.

Verify: `sudo -l -U rxuser` lists only the two `rx-docker` forms; with the key, `ssh rxuser@127.0.0.1 id`,
`-t`, `-L` and `-N` all fail or do nothing.

## Adding a tool

1. Add its subcommands to a table in `rxlib/hostclis.py` (`_s("--flag|-f=v --bool=b", max_positionals)`);
   list only what you accept, no file-valued flags.
2. Add `"<tool>"` to `COMMANDS` in `rxlib/policy.py`, install the binary, log in as `rxuser`.
3. Add allowed and refused cases to `tests/test_hostclis.py`, then add a policy rule (`rx-policy allow`).
4. Re-run the whole suite; after a docker upgrade re-run `tests/test_docker_grammar.py` and
   `tests/test_compose.py` and review new docker/compose keys.

## Key rotation

```bash
sudo deploy/broker/install-broker.sh --add-key agent-2 --key-out /root/rx-keys   # new pair + authorized entry
# deploy the new private key and known_hosts to the client, run `rx ping` through it
sudo sed -i '/ agent-1$/d' /etc/remotecli/authorized_keys.rx                     # revoke the old key
```

`key_id` in the audit log is the authorized_keys comment, so one key can be revoked without touching others.
Rotate immediately if the agent is suspected compromised.

## Tests

The unit tests live in the repository only (the published package does not ship `tests/`). From a checkout:

```bash
cd deploy/broker && python3 -m unittest discover          # Python 3.9, stdlib only, about 15 s
```

To try the whole path without sshd, run the forced command directly with the test config:
`RX_CONFIG=/path/broker.json python3 -I -S rx < request.json`. For a fake ssh in client tests, a script that
runs `rx` with the request on stdin and returns its exit status is enough: the protocol is only stdin, stdout,
stderr and the trailer. Fake host binaries (shell scripts that record argv) on `path` in the config are how
the suite avoids real docker, gh, glab and wrangler.
