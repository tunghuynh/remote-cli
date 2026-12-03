#!/usr/bin/env bash
# bash tests/run.sh : shell tests for deploy-container.sh / build-image.sh / install-deploy.sh against a stub docker
# (no daemon needed), then the hostexec tests with node --test.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SLIM="$(dirname "$HERE")"
T="$(mktemp -d "${TMPDIR:-/tmp}/slim-tests.XXXXXX")"
trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0
ok()   { PASS=$((PASS + 1)); echo "  ok   $1"; }
bad()  { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | cut -c1-240 | sed 's/^/       | /'; }
assert_contains()     { case "$1" in *"$2"*) ok "$3" ;; *) bad "$3 (missing: $2)" "$1" ;; esac; }
assert_not_contains() { case "$1" in *"$2"*) bad "$3 (found: $2)" "$1" ;; *) ok "$3" ;; esac; }
assert_eq()           { [ "$1" = "$2" ] && ok "$3" || bad "$3 (got '$1', want '$2')"; }
line_no() { printf '%s\n' "$1" | grep -n -F -- "$2" | head -1 | cut -d: -f1; }
assert_before() { # text first second msg
  local a b; a="$(line_no "$1" "$2")"; b="$(line_no "$1" "$3")"
  if [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ]; then ok "$4"; else bad "$4 ('$2' at ${a:-none}, '$3' at ${b:-none})" "$1"; fi
}

# ---- fixture world ----
export STUB_FIX="$T/fix" STUB_LOG="$T/docker.log"
mkdir -p "$STUB_FIX" "$T/bin" "$T/home" "$T/proj" "$T/etc" "$T/inst"
cp "$HERE/stub/docker" "$HERE/stub/df" "$T/bin/"
touch "$T/home/.claude.json" "$T/home/.git-credentials" "$T/home/.gitconfig" "$T/etc/rx-key" "$T/etc/rx-known_hosts"
mkdir -p "$T/home/.claude"
cp "$SLIM/deploy-container.sh" "$SLIM/build-image.sh" "$T/inst/"; chmod 755 "$T/inst/"*.sh
mkdir -p "$T/inst/image"; cp "$SLIM/Dockerfile" "$SLIM/hostexec" "$SLIM/PATH-matrix-check.sh" "$T/inst/image/"; chmod 755 "$T/inst/image/hostexec" "$T/inst/image/PATH-matrix-check.sh"
DEPLOY="$T/inst/deploy-container.sh"; BUILD="$T/inst/build-image.sh"
ME="$(id -u)"
sums() { ( cd "$T/inst" && sha256sum deploy-container.sh build-image.sh image/Dockerfile image/hostexec image/PATH-matrix-check.sh > "$T/deploy.sha256" ); chmod 644 "$T/deploy.sha256"; }

# every setting goes through flags: the scripts ignore the environment on purpose
COMMON=(--trusted-uid "$ME" --docker "$T/bin/docker" --df "$T/bin/df" --claude-home "$T/home" --project-dir "$T/proj"
        --key-src "$T/etc/rx-key" --known-hosts-src "$T/etc/rx-known_hosts" --backup-root "$T/backups"
        --sha-file "$T/deploy.sha256" --health-interval 0)
reset() {
  rm -rf "$STUB_FIX"/* "$STUB_LOG"; : > "$STUB_LOG"
  printf 'remotecli\n' > "$STUB_FIX/containers"
  printf 'HOST=127.0.0.1\nTRUST_PROXY=2\nREMOTECLI_SETUP_TOKEN=tok-secret\nREMOTECLI_MASTER_KEY=mk-secret\nANTHROPIC_AUTH_TOKEN=nope\nPATH=/x\nCLAUDE_CLI_PATH=/usr/local/bin/claude\n' > "$STUB_FIX/env"
  printf 'HOST=127.0.0.1\nPATH=/usr/bin\n' > "$STUB_FIX/image_env"
  printf 'ARGS\n/sbin/docker-init -- node dist-server/server/index.js\nnode dist-server/server/index.js\nnode -e fetch(%s)\n' "'x'" > "$STUB_FIX/top"
  echo 50000 > "$STUB_FIX/free_mb"
  rm -rf "$T/backups"; chmod 755 "$T/inst"; chmod 755 "$DEPLOY"; sums
}
RC=0; OUT=""
run() { OUT="$(env -i PATH=/usr/bin:/bin STUB_FIX="$STUB_FIX" STUB_LOG="$STUB_LOG" "$@" 2>&1)"; RC=$?; }
deploy() { # script args...; COMMON flags first so that the args can override them; `rollback` stays first
  local s="$1"; shift
  if [ "${1:-}" = rollback ]; then shift; run "$s" rollback "${COMMON[@]}" "$@"; else run "$s" "${COMMON[@]}" "$@"; fi
}
D() { deploy "$DEPLOY" "$@"; }
logtxt() { cat "$STUB_LOG"; }

echo "# syntax, PATH pin, image files"
for f in "$SLIM"/*.sh "$HERE/run.sh" "$HERE"/stub/*; do bash -n "$f" && ok "bash -n $(basename "$f")" || bad "bash -n $f"; done
for f in deploy-container.sh build-image.sh install-deploy.sh; do
  first="$(grep -n -E '^(PATH=|set -euo)' "$SLIM/$f" | head -1)"
  case "$first" in *PATH=/usr/sbin:/usr/bin:/sbin:/bin) ok "$f pins PATH before anything else" ;; *) bad "$f does not pin PATH first" "$first" ;; esac
  assert_eq "$(head -1 "$SLIM/$f")" "#!/bin/bash" "$f uses an absolute interpreter"
done
# files the Dockerfile COPYs must not be excluded by .dockerignore
for src in $(sed -n 's/^COPY \([^ ]*\) .*/\1/p' "$SLIM/Dockerfile"); do
  hit=""
  while IFS= read -r pat; do
    case "$pat" in ''|'#'*) continue ;; esac
    # shellcheck disable=SC2254
    case "$src" in $pat) hit="$pat" ;; esac
  done < "$SLIM/.dockerignore"
  [ -z "$hit" ] && ok ".dockerignore keeps COPY source $src" || bad ".dockerignore excludes COPY source $src (pattern $hit)"
done
assert_contains "$(grep -n 'claude-code' "$SLIM/Dockerfile")" 'claude-code@${CLAUDE_CODE_VERSION}' "Dockerfile pins claude-code through a build ARG"
assert_not_contains "$(grep -E '^ARG CLAUDE_CODE_VERSION' "$SLIM/Dockerfile")" "=" "claude-code ARG has no default"

echo "# dry-run: plan, order, mounts"
reset; D 1.4.0 --dry-run
assert_eq "$RC" 0 "dry-run exits 0"
assert_contains "$OUT" "+ docker stop -t 30 remotecli" "dry-run prints the stop"
assert_before "$OUT" "docker stop -t 30" "+ docker start remotecli" "old is stopped THEN new is started"
assert_before "$OUT" "VACUUM" "+ docker stop" "auth.db backup comes before stopping the old container"
assert_before "$OUT" "hostexec --ping" "+ docker stop" "bridge ping comes before the old container is stopped"
assert_before "$OUT" "+ docker create" "+ docker stop" "new container is created before the old is stopped"
assert_contains "$OUT" "-v $T/home/.claude:/home/node/.claude" "mount: ~/.claude bind (rw)"
assert_contains "$OUT" "-v $T/home/.claude.json:/home/node/.claude.json" "mount: ~/.claude.json bind (rw)"
assert_contains "$OUT" "/home/node/.git-credentials:ro" "git-credentials read-only"
assert_contains "$OUT" "/run/rx/rx-key:ro" "ssh key read-only"
assert_contains "$OUT" "--network host" "net=host explicit"
assert_contains "$OUT" "remotecli.rollback.backup=" "rollback target recorded in labels"
assert_not_contains "$OUT" "tok-secret" "setup token value never printed"
assert_not_contains "$OUT" "mk-secret" "master key value never printed"
assert_not_contains "$OUT" "ANTHROPIC_" "ANTHROPIC_* not carried"
assert_contains "$OUT" "REMOTECLI_SETUP_TOKEN" "setup token name carried"
assert_not_contains "$(grep -E '^docker (stop|start|rename|create|rm|cp|run|update) ' "$STUB_LOG" || true)" "docker" "dry-run executed no mutating docker command"
[ ! -e "$T/backups" ] && ok "dry-run created no backup dir" || bad "dry-run created $T/backups"
assert_contains "$OUT" "+ docker update --restart=no remotecli" "dry-run: stopped old container gets restart policy off"

echo "# default mounts really are the live ones, without /home/dev"
reset; run "$DEPLOY" 1.4.0 --dry-run --no-verify --docker "$T/bin/docker" --df "$T/bin/df" --project-dir "$T/proj" --key-src "$T/etc/rx-key" --known-hosts-src "$T/etc/rx-known_hosts" --backup-root "$T/backups"
assert_contains "$OUT" "-v /home/dev/.claude:/home/node/.claude" "default: /home/dev/.claude -> /home/node/.claude"
assert_contains "$OUT" "-v /home/dev/.claude.json:/home/node/.claude.json" "default: /home/dev/.claude.json bind"
assert_not_contains "$OUT" "-v /home/dev:" "default: no whole /home/dev mount"
assert_not_contains "$OUT" "-v /home:" "default: no /home mount"

echo "# environment variables do not move trust roots"
reset
run env DEPLOY_SHA256="$T/deploy.sha256" BACKUP_ROOT=/tmp/evil NAME=evil CLAUDE_HOST_HOME=/tmp/evilhome PROJECT_DIR=/tmp/evilproj RX_KEY_SRC=/tmp/evilkey \
  PATH=/usr/bin:/bin STUB_FIX="$STUB_FIX" STUB_LOG="$STUB_LOG" "$DEPLOY" 1.4.0 --dry-run --trusted-uid "$ME" --docker "$T/bin/docker" --df "$T/bin/df"
assert_eq "$RC" 1 "env DEPLOY_SHA256 ignored: default /etc/remotecli/deploy.sha256 is required"
assert_contains "$OUT" "/etc/remotecli/deploy.sha256" "the refusal names the default sha file"
run env BACKUP_ROOT=/tmp/evil NAME=evil CLAUDE_HOST_HOME=/tmp/evilhome PROJECT_DIR=/tmp/evilproj RX_KEY_SRC=/tmp/evilkey RX_HOST=evil.example \
  PATH=/usr/bin:/bin STUB_FIX="$STUB_FIX" STUB_LOG="$STUB_LOG" "$DEPLOY" 1.4.0 --dry-run --no-verify --docker "$T/bin/docker" --df "$T/bin/df"
assert_not_contains "$OUT" "evil" "env BACKUP_ROOT/NAME/CLAUDE_HOST_HOME/PROJECT_DIR/RX_KEY_SRC/RX_HOST are not honoured"
# an evil docker earlier in PATH is not used: PATH is pinned and docker is resolved once
mkdir -p "$T/evil"; printf '#!/bin/sh\ntouch "%s/evil-ran"\n' "$T" > "$T/evil/docker"; chmod +x "$T/evil/docker"
run env PATH="$T/evil:/usr/bin:/bin" STUB_FIX="$STUB_FIX" STUB_LOG="$STUB_LOG" "$DEPLOY" 1.4.0 --dry-run --no-verify
[ ! -e "$T/evil-ran" ] && ok "a docker planted in the caller's PATH never runs" || bad "planted docker ran"
reset; D 1.4.0 --dry-run --docker /home/dev/bin/docker
assert_eq "$RC" 1 "docker under /home refused"; assert_contains "$OUT" "agent-reachable" "says why"
reset; mkdir -p "$T/proj/bin"; cp "$T/bin/docker" "$T/proj/bin/docker"; D 1.4.0 --dry-run --docker "$T/proj/bin/docker" --project-dir /u01
assert_eq "$RC" 0 "docker outside /u01 and /home is fine"
reset; D 1.4.0 --dry-run --docker /u01/bin/docker; assert_eq "$RC" 1 "docker under /u01 refused"

echo "# HOST refusal and empty env"
reset; printf 'HOST=0.0.0.0\n' > "$STUB_FIX/env"; D 1.4.0 --dry-run
assert_eq "$RC" 1 "old container with HOST=0.0.0.0 refused"; assert_contains "$OUT" "HOST=0.0.0.0" "message names the value"
reset; printf 'HOST=0.0.0.0\n' > "$STUB_FIX/image_env"; D 1.4.0 --dry-run
assert_eq "$RC" 1 "image with HOST=0.0.0.0 refused"
reset; printf 'PATH=/usr/bin\n' > "$STUB_FIX/image_env"; D 1.4.0 --dry-run
assert_eq "$RC" 1 "image without HOST refused"
reset; : > "$STUB_FIX/env"; D 1.4.0 --dry-run
assert_eq "$RC" 1 "an empty old env is refused"; assert_contains "$OUT" "empty" "says the env is empty"

echo "# low disk"
reset; echo 1000 > "$STUB_FIX/free_mb"; D 1.4.0 --dry-run
assert_eq "$RC" 1 "refuses under MIN_FREE_GB (3 GB default)"; assert_contains "$OUT" "not enough free disk" "clear low-disk message"
reset; echo 1000 > "$STUB_FIX/free_mb"; D 1.4.0 --dry-run --min-free-gb 0 --min-backup-free-mb 100
assert_eq "$RC" 0 "threshold is a variable"

echo "# docker data root"
reset; mkdir -p "$T/proj/docker"; echo "$T/proj/docker" > "$STUB_FIX/rootdir"; D 1.4.0 --dry-run
assert_eq "$RC" 1 "a mount that contains the docker data root is refused"; assert_contains "$OUT" "docker data root" "message says why"
D 1.4.0 --dry-run --allow-docker-root-mount
assert_eq "$RC" 0 "--allow-docker-root-mount lets the operator accept it"; assert_contains "$OUT" "WARNING: --allow-docker-root-mount" "loud warning"
ln -s "$T/proj" "$T/linkproj"; D 1.4.0 --dry-run --project-dir "$T/linkproj"
assert_eq "$RC" 1 "a symlinked bind source cannot hide the docker data root"
echo "$T/fix" > "$STUB_FIX/rootdir"; D 1.4.0 --dry-run
assert_eq "$RC" 0 "no overlap, no refusal"
echo "$T/proj/sub/docker" > "$STUB_FIX/rootdir"; D 1.4.0 --dry-run
assert_eq "$RC" 1 "data root nested below the project dir is refused"

echo "# busy check"
reset; printf 'ARGS\n/sbin/docker-init -- node dist-server/server/index.js\nnode dist-server/server/index.js\nclaude --resume abc\nbash\n' > "$STUB_FIX/top"; D 1.4.0
assert_eq "$RC" 1 "live sessions refuse without --yes"; assert_contains "$OUT" "claude --resume abc" "lists the busy process"
assert_not_contains "$(logtxt)" "docker stop" "nothing stopped when busy"
assert_not_contains "$(logtxt)" "docker cp" "no backup started when busy refused"
reset; printf 'ARGS\n/sbin/docker-init -- node /usr/local/lib/node_modules/@tunghuynh/remotecli/dist-server/server/index.js\nnode /usr/local/lib/node_modules/@tunghuynh/remotecli/dist-server/server/index.js\n' > "$STUB_FIX/top"; D 1.4.0 --dry-run
assert_contains "$OUT" "no live sessions" "new layout: init + server only is idle"
reset; printf 'ARGS\ntini -- node dist-server/server/index.js\nnode dist-server/server/index.js\nclaude\n' > "$STUB_FIX/top"; D 1.4.0 --dry-run --yes
assert_eq "$RC" 0 "--yes overrides busy"
reset; printf 'ARGS\nnode dist-server/server/index.js\nclaude --resume late\n' > "$STUB_FIX/top_after_first"; D 1.4.0
assert_eq "$RC" 1 "a session that starts after the first check stops the deploy right before the stop"
assert_not_contains "$(logtxt)" "docker stop" "nothing stopped by the second busy check"
assert_contains "$(logtxt)" "docker rm -f remotecli-new-" "the created container is removed again"

echo "# live run against the stub: order, backup files, names, labels"
reset; D 1.4.0
assert_eq "$RC" 0 "live run succeeds"; LOG="$(logtxt)"
assert_before "$LOG" "docker cp remotecli:/tmp/rx-backup-auth.db" "docker stop -t 30 remotecli" "backup copied before stop"
assert_before "$LOG" "hostexec" "docker stop -t 30 remotecli" "ping before stop"
assert_before "$LOG" "docker stop -t 30 remotecli" "docker start remotecli" "stop old, then start new"
assert_contains "$LOG" "--env-file" "env goes through a private env file"
assert_not_contains "$LOG" "tok-secret" "no secret value on any docker command line"
assert_contains "$LOG" "docker update --restart=no remotecli" "restart policy of the stopped old container is turned off"
PREVN="$(grep -o 'remotecli-prev-[0-9]\{8\}T[0-9]\{6\}Z' "$STUB_LOG" | head -1)"
[ -n "$PREVN" ] && ok "prev name has date, time and seconds: $PREVN" || bad "prev name without seconds" "$LOG"
B="$(ls -d "$T/backups"/pre-* | head -1)"
case "$(basename "$B")" in pre-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z-1.4.0) ok "backup dir is pre-<UTC stamp>-<version>" ;; *) bad "backup dir name: $(basename "$B")" ;; esac
assert_eq "$(stat -c %a "$B")" 700 "backup dir mode 700"
assert_eq "$(stat -c %a "$B/master-key.env")" 600 "master key file mode 600"
assert_contains "$(cat "$B/master-key.env")" "REMOTECLI_MASTER_KEY=mk-secret" "master key copied to the backup"
[ -s "$B/auth.db" ] && ok "auth.db backup present" || bad "auth.db backup missing"
assert_contains "$OUT" "KEEP $PREVN" "tells to keep the prev container"
assert_not_contains "$OUT" "when you are happy: docker rm" "no plain 'docker rm prev' hint"
assert_contains "$OUT" "only copy of the state that was not migrated" "says prev holds the only copy"

echo "# layer migration (allowlist)"
reset; printf '.codex\n.npmrc\n.bashrc\n.local\n.ssh\n' > "$STUB_FIX/layer"; D 1.4.0; LOG="$(logtxt)"
assert_eq "$RC" 0 "run with layer state"
assert_contains "$LOG" "docker cp remotecli:/home/node/.codex remotecli-new-" ".codex migrated"
assert_contains "$LOG" "docker cp remotecli:/home/node/.local remotecli-new-" ".local migrated"
assert_not_contains "$LOG" "/home/node/.npmrc remotecli-new" ".npmrc never copied"
assert_not_contains "$LOG" "/home/node/.bashrc remotecli-new" ".bashrc never copied"
assert_not_contains "$LOG" "/home/node/.ssh remotecli-new" ".ssh never copied"
assert_contains "$LOG" 'chown\ -R\ 1000:1000\ --' "migrated state is chowned to 1000"
assert_contains "$OUT" "migrated:     .codex .local" "report lists what was migrated"
assert_contains "$OUT" "NOT migrated by policy (still only in remotecli / remotecli-prev-" "report lists what was not"
assert_contains "$OUT" ".npmrc .ssh .bashrc" "and names them"
assert_before "$LOG" "docker cp remotecli:/home/node/.codex" "docker stop -t 30 remotecli" "migration happens before the stop"
reset; printf '.codex\n' > "$STUB_FIX/layer"; touch "$STUB_FIX/volume_exists"; printf '.codex\n.config\n' > "$STUB_FIX/home_ls"; D 1.4.0
assert_not_contains "$(logtxt)" "docker cp remotecli:/home/node/.codex" "non-empty home volume: no migration (idempotent)"
assert_contains "$OUT" "skipped: the home volume already has data" "and says so"
reset; printf '.codex\n' > "$STUB_FIX/layer"; touch "$STUB_FIX/volume_exists"; printf '.codex\n' > "$STUB_FIX/home_ls"; D 1.4.0 --migrate-layer
assert_contains "$(logtxt)" "docker cp remotecli:/home/node/.codex" "--migrate-layer forces it"
reset; printf '.codex\n' > "$STUB_FIX/layer"; touch "$STUB_FIX/volume_exists"; printf '.claude\n.remotecli\n' > "$STUB_FIX/home_ls"; D 1.4.0
assert_contains "$(logtxt)" "docker cp remotecli:/home/node/.codex" "volume holding only mount points counts as empty"
reset; printf '.codex\n' > "$STUB_FIX/layer"; printf '/h/.codex/x\n' > "$STUB_FIX/bad_owner"; D 1.4.0
assert_eq "$RC" 1 "wrong ownership after migration refuses before the stop"; assert_not_contains "$(logtxt)" "docker stop" "nothing stopped"
reset; printf '.codex\n' > "$STUB_FIX/layer"; printf 'docker cp remotecli:/home/node/.codex\n' > "$STUB_FIX/fail_on"; D 1.4.0
assert_eq "$RC" 1 "failed copy refuses before the stop"; assert_not_contains "$(logtxt)" "docker stop" "nothing stopped after a failed copy"

echo "# bridge check"
reset; touch "$STUB_FIX/ping_fail"; D 1.4.0
assert_eq "$RC" 1 "failed ping refuses"; assert_contains "$OUT" "bridge check failed" "message"
assert_not_contains "$(logtxt)" "docker stop" "old container not stopped after a failed ping"
reset; touch "$STUB_FIX/ping_fail"; D 1.4.0 --skip-bridge-check
assert_eq "$RC" 0 "--skip-bridge-check continues"

echo "# volume seed"
reset; echo 999 > "$STUB_FIX/seed_uid"; D 1.4.0
assert_eq "$RC" 1 "home volume not owned by 1000 refuses"; assert_not_contains "$(logtxt)" "docker stop" "nothing stopped"

echo "# health window and automatic rollback"
reset; echo 1000 > "$STUB_FIX/health_fail_first"; D 1.4.0
assert_eq "$RC" 1 "unhealthy new container fails the deploy"; LOG="$(logtxt)"
assert_contains "$OUT" "automatic rollback" "says it rolled back"
assert_contains "$LOG" "remotecli-failed-" "failed container kept under its own name"
assert_before "$LOG" "docker stop -t 10 remotecli" "docker rename remotecli-prev" "failed one stopped before the old is renamed back"
assert_contains "$LOG" "docker update --restart=no remotecli-failed-" "failed container: restart policy off"
assert_contains "$OUT" "rollback --accept-data-loss --backup" "the hint after an unhealthy old container is a real command"
reset; echo 3 > "$STUB_FIX/health_fail_first"; D 1.4.0
assert_eq "$RC" 0 "a slow start inside the window still succeeds"
echo "# automatic rollback that itself fails never ends silently"
reset; echo 1000 > "$STUB_FIX/health_fail_first"; echo 'docker rename remotecli-prev' > "$STUB_FIX/fail_on"; D 1.4.0
assert_eq "$RC" 1 "failed auto-rollback exits non-zero"
assert_contains "$OUT" "NO CONTAINER RUNNING: automatic rollback failed" "prints NO CONTAINER RUNNING"
assert_contains "$OUT" "docker rename remotecli-prev-" "with the exact rename command"
assert_contains "$OUT" "docker start remotecli" "and the start command"
reset; echo 'docker rename remotecli-new' > "$STUB_FIX/fail_on"; D 1.4.0
assert_eq "$RC" 1 "failed rename of the new container exits non-zero"
assert_contains "$OUT" "was restarted" "the old container is restarted"
assert_before "$(logtxt)" "docker rename remotecli-prev" "docker start remotecli" "renamed back before the restart"
reset; printf 'docker rename remotecli-new\ndocker start remotecli\n' > "$STUB_FIX/fail_on"; D 1.4.0
assert_eq "$RC" 1 "rename failure plus failed restart exits non-zero"
assert_contains "$OUT" "NO CONTAINER RUNNING" "says production is down"
assert_contains "$OUT" "docker update --restart=unless-stopped remotecli && docker start remotecli" "with exact manual commands"

echo "# old container with another HOST is recreated on rollback; env never on a command line"
reset; printf 'remotecli\nremotecli-prev-20261203T101500Z\n' > "$STUB_FIX/containers"; printf 'remotecli-prev-20261203T101500Z\n' > "$STUB_FIX/ps"
printf 'HOST=0.0.0.0\nREMOTECLI_SETUP_TOKEN=tok-secret\n' > "$STUB_FIX/env_remotecli"
mkdir -p "$T/backups/pre-20261203T101500Z-1.4.0"; echo db > "$T/backups/pre-20261203T101500Z-1.4.0/auth.db"
D rollback --accept-data-loss --dry-run
assert_eq "$RC" 0 "rollback dry-run with a wide-open old container"
assert_contains "$OUT" "HOST=127.0.0.1 forced" "HOST forced to 127.0.0.1"
assert_not_contains "$OUT" "HOST=0.0.0.0" "the old HOST value is dropped"
assert_not_contains "$OUT" "tok-secret" "no secret in dry-run output"
assert_not_contains "$OUT" " -e " "no -e K=V on any command"
assert_contains "$OUT" "--env-file" "env goes through an env file"
assert_before "$OUT" "docker create --name remotecli" "docker start remotecli" "created before started"
reset; printf 'remotecli\nremotecli-prev-20261203T101500Z\n' > "$STUB_FIX/containers"; printf 'remotecli-prev-20261203T101500Z\n' > "$STUB_FIX/ps"
printf 'HOST=0.0.0.0\nREMOTECLI_SETUP_TOKEN=tok-secret\n' > "$STUB_FIX/env_remotecli"
mkdir -p "$T/backups/pre-20261203T101500Z-1.4.0"; echo db > "$T/backups/pre-20261203T101500Z-1.4.0/auth.db"
D rollback --accept-data-loss
assert_eq "$RC" 0 "live rollback with recreate"
assert_not_contains "$(logtxt)" "tok-secret" "no secret in any docker argv"
assert_not_contains "$(logtxt)" " -e HOST" "no -e HOST on any docker argv"

echo "# checksum and trust guard"
reset; cp "$DEPLOY" "$T/inst/edited.sh"; echo "# edited by an agent" >> "$T/inst/edited.sh"; chmod 755 "$T/inst/edited.sh"
( cd "$T/inst" && { sha256sum deploy-container.sh | sed 's/deploy-container.sh/edited.sh/'; } > "$T/deploy.sha256" ); chmod 644 "$T/deploy.sha256"
deploy "$T/inst/edited.sh" 1.4.0 --dry-run
assert_eq "$RC" 1 "modified copy refused"; assert_contains "$OUT" "checksum mismatch" "reports a checksum mismatch"
assert_not_contains "$(logtxt)" "docker" "no docker call before the guard passes"
# Ownership, not content, is the protection: a pristine copy and its sha file owned by a normal user (what the agent can
# create) are refused unless the test-only --trusted-uid is given. (A copy edited to delete the check cannot refuse
# itself: dev must only run the root-owned installed copy.)
if [ "$ME" != 0 ]; then
  reset; run "$DEPLOY" 1.4.0 --dry-run --docker "$T/bin/docker" --df "$T/bin/df" --sha-file "$T/deploy.sha256" --project-dir "$T/proj" --claude-home "$T/home"
  assert_eq "$RC" 1 "a user-owned script and sha file are refused without --trusted-uid"
  assert_contains "$OUT" "not root" "says the owner is not root"
else ok "skipped (running as root)"; ok "skipped (running as root)"; fi
reset; rm -f "$T/deploy.sha256"; D 1.4.0 --dry-run
assert_eq "$RC" 1 "missing checksum file refused"
reset; chmod 666 "$T/deploy.sha256"; D 1.4.0 --dry-run
assert_eq "$RC" 1 "group/other-writable checksum file refused"
reset; rm -f "$T/deploy.sha256"; D 1.4.0 --dry-run --no-verify
assert_eq "$RC" 0 "--no-verify works for development"; assert_contains "$OUT" "WARNING: --no-verify" "and warns"
reset; chmod 777 "$DEPLOY"; D 1.4.0 --dry-run; assert_eq "$RC" 1 "world-writable script refused"; chmod 755 "$DEPLOY"
reset; chmod 777 "$T/inst"; D 1.4.0 --dry-run; assert_eq "$RC" 1 "script in a group/other-writable directory refused"; assert_contains "$OUT" "$T/inst is group/other-writable" "names the directory"; chmod 755 "$T/inst"
mkdir -p "$T/up/sub"; cp "$DEPLOY" "$T/up/sub/deploy-container.sh"; chmod 755 "$T/up/sub/deploy-container.sh"; chmod 777 "$T/up"
( cd "$T/up/sub" && sha256sum deploy-container.sh > "$T/deploy.sha256" ); chmod 644 "$T/deploy.sha256"
deploy "$T/up/sub/deploy-container.sh" 1.4.0 --dry-run; assert_eq "$RC" 1 "a writable PARENT directory refuses too"; assert_contains "$OUT" "$T/up is group/other-writable" "names the ancestor"
chmod 755 "$T/up"
reset; deploy "$DEPLOY" 1.4.0 --dry-run; assert_eq "$RC" 0 "sticky shared ancestor (/tmp) is tolerated"
reset; run "$DEPLOY" 1.4.0 --dry-run --trusted-uid "$ME" --docker "$T/bin/docker" --df "$T/bin/df" --sha-file "$T/deploy.sha256" --claude-home "$T/home" --project-dir "$T/proj" --key-src "$T/etc/rx-key" --known-hosts-src "$T/etc/rx-known_hosts" --backup-root "$T/backups"
assert_contains "$OUT" "TEST-ONLY" "--trusted-uid warns that it is test-only"

echo "# argument handling"
reset; D rollback --accept-data-loss --backup; assert_eq "$RC" 2 "--backup as the last argument is a usage error, not a crash"; assert_contains "$OUT" "needs a value" "says so"
reset; D 1.4.0 --prev; assert_eq "$RC" 2 "--prev as the last argument is a usage error"

echo "# rollback"
reset; printf 'remotecli\nremotecli-prev-20261203T101500Z\nremotecli-prev-20261203T111500Z\n' > "$STUB_FIX/containers"
printf 'remotecli-prev-20261203T101500Z\nremotecli-prev-20261203T111500Z\n' > "$STUB_FIX/ps"
mkdir -p "$T/backups/pre-20261203T111500Z-1.4.0"; echo db > "$T/backups/pre-20261203T111500Z-1.4.0/auth.db"
D rollback
assert_eq "$RC" 1 "rollback without --accept-data-loss refused"; assert_contains "$OUT" "--accept-data-loss" "explains the flag"
assert_contains "$OUT" "LOSES everything written since" "states the data loss"
assert_not_contains "$(logtxt)" "docker stop" "nothing stopped without the flag"
D rollback --accept-data-loss --dry-run
assert_eq "$RC" 0 "rollback --accept-data-loss --dry-run"
assert_contains "$OUT" "remotecli-prev-20261203T111500Z" "picks the newest prev container"
assert_before "$OUT" "docker stop -t 30 remotecli" "docker run --rm --user root --entrypoint sh" "stop live before restoring the db"
assert_before "$OUT" "docker run --rm --user root --entrypoint sh" "docker start remotecli" "restore before starting the old one"
assert_contains "$OUT" "before-rollback" "keeps a copy of the current db"
assert_contains "$OUT" "docker update --restart=no remotecli-rolledback-" "rolled-back container: restart policy off"
reset; printf 'remotecli\nremotecli-prev-20261203T101500Z\n' > "$STUB_FIX/containers"; printf 'remotecli-prev-20261203T101500Z\n' > "$STUB_FIX/ps"
mkdir -p "$T/backups"; D rollback --accept-data-loss --dry-run
assert_eq "$RC" 1 "rollback without any backup refused"

echo "# rollback: backup selection by stamp, absolute and checked before any stop"
reset; printf 'remotecli\nremotecli-prev-20261203T101500Z\n' > "$STUB_FIX/containers"; printf 'remotecli-prev-20261203T101500Z\n' > "$STUB_FIX/ps"
mkdir -p "$T/backups/pre-20261203T000000Z-1.3.10" "$T/backups/pre-20261204T000000Z-1.3.9" "$T/backups/pre-20261205T000000Z-1.3.10"
for d in "$T"/backups/pre-*; do echo db > "$d/auth.db"; done
D rollback --accept-data-loss --dry-run
assert_contains "$OUT" "backup: $T/backups/pre-20261205T000000Z-1.3.10" "newest stamp wins"
rm -rf "$T/backups/pre-20261205T000000Z-1.3.10"
D rollback --accept-data-loss --dry-run
assert_contains "$OUT" "backup: $T/backups/pre-20261204T000000Z-1.3.9" "1.3.9 newer than 1.3.10 by stamp is chosen (no version-string sort)"
echo "$T/backups/pre-20261203T000000Z-1.3.10" > "$STUB_FIX/label_backup"
D rollback --accept-data-loss --dry-run
assert_contains "$OUT" "backup: $T/backups/pre-20261203T000000Z-1.3.10" "the label of the current container wins over the newest dir"
rm -f "$STUB_FIX/label_backup"
pushd "$T/backups" >/dev/null; run "$DEPLOY" rollback --accept-data-loss --dry-run --backup pre-20261204T000000Z-1.3.9 "${COMMON[@]}"; popd >/dev/null
assert_contains "$OUT" "backup: $T/backups/pre-20261204T000000Z-1.3.9" "a relative --backup is made absolute"
D rollback --accept-data-loss --backup "$T/backups/nope"
assert_eq "$RC" 1 "missing --backup directory refused"; assert_not_contains "$(logtxt)" "docker stop" "before any stop"
echo x > "$T/afile"; D rollback --accept-data-loss --backup "$T/afile"
assert_eq "$RC" 1 "--backup that is a file refused"; assert_not_contains "$(logtxt)" "docker stop" "before any stop (file)"
mkdir -p "$T/emptybk"; D rollback --accept-data-loss --backup "$T/emptybk"
assert_eq "$RC" 1 "backup without auth.db refused"; assert_not_contains "$(logtxt)" "docker stop" "before any stop (no auth.db)"

echo "# rollback: failures after the stop restart the current container"
reset; printf 'remotecli\nremotecli-prev-20261203T101500Z\n' > "$STUB_FIX/containers"; printf 'remotecli-prev-20261203T101500Z\n' > "$STUB_FIX/ps"
mkdir -p "$T/backups/pre-20261203T101500Z-1.4.0"; echo db > "$T/backups/pre-20261203T101500Z-1.4.0/auth.db"
echo 'cloudcli-remote-data:/d' > "$STUB_FIX/fail_on"
D rollback --accept-data-loss
assert_eq "$RC" 1 "failed restore exits non-zero"
assert_contains "$OUT" "ROLLBACK FAILED, remotecli restarted" "says the current container was restarted"
assert_contains "$OUT" "docker run --rm --user root" "prints the exact manual restore command"
assert_before "$(logtxt)" "docker stop -t 30 remotecli" "docker start remotecli" "stop, then the restart after the failure"
printf 'cloudcli-remote-data:/d\ndocker start remotecli\n' > "$STUB_FIX/fail_on"; : > "$STUB_LOG"
D rollback --accept-data-loss
assert_contains "$OUT" "ROLLBACK FAILED, remotecli stopped" "says stopped when the restart fails too"
assert_contains "$OUT" "docker update --restart=unless-stopped remotecli && docker start remotecli" "with the start command"
reset; printf 'remotecli\nremotecli-prev-20261203T101500Z\n' > "$STUB_FIX/containers"; printf 'remotecli-prev-20261203T101500Z\n' > "$STUB_FIX/ps"
mkdir -p "$T/backups/pre-20261203T101500Z-1.4.0"; echo db > "$T/backups/pre-20261203T101500Z-1.4.0/auth.db"
echo 'docker rename remotecli-prev' > "$STUB_FIX/fail_on"; D rollback --accept-data-loss
assert_contains "$OUT" "ROLLBACK FAILED, remotecli restarted" "failed rename: current restarted"
assert_before "$(logtxt)" "docker rename remotecli remotecli-rolledback-" "docker rename remotecli-rolledback-" "the rename of the current one is undone"

echo "# rollback without a -prev container (recovery after a failed auto-rollback)"
reset; printf 'remotecli\n' > "$STUB_FIX/containers"
mkdir -p "$T/backups/pre-20261203T101500Z-1.4.0"; echo db > "$T/backups/pre-20261203T101500Z-1.4.0/auth.db"
D rollback --accept-data-loss
assert_eq "$RC" 0 "rollback works with no -prev container"; LOG="$(logtxt)"
assert_contains "$OUT" "<none: the CURRENT container is restored and restarted>" "says what it will do"
assert_before "$LOG" "docker stop -t 30 remotecli" "cloudcli-remote-data:/d" "stop, then restore"
assert_before "$LOG" "cloudcli-remote-data:/d" "docker start remotecli" "then restart the current container"
assert_not_contains "$LOG" "docker rename" "no renames without a prev container"

echo "# install-deploy.sh"
P="$T/prefix"; S="$T/etc/deploy.sha256"
run bash "$SLIM/install-deploy.sh" --prefix "$P" --sha-file "$S" --dry-run
assert_eq "$RC" 0 "install dry-run ok"; [ ! -e "$P" ] && ok "dry-run wrote nothing" || bad "dry-run wrote $P"
assert_contains "$OUT" "deploy-container.sh" "dry-run lists the files"
run bash "$SLIM/install-deploy.sh" --prefix "$P" --sha-file "$S"
assert_eq "$RC" 0 "install into a test prefix"
assert_contains "$OUT" "$(sha256sum "$SLIM/hostexec" | cut -d' ' -f1)" "prints the sha256 of each source file before installing"
assert_eq "$(stat -c %a "$P/deploy-container.sh")" 755 "script mode 755"
( cd "$P" && sha256sum -c "$S" >/dev/null 2>&1 ) && ok "sha256 file matches the installed files" || bad "sha256 file mismatch" "$(cat "$S")"
[ -x "$P/image/hostexec" ] && [ -f "$P/image/Dockerfile" ] && ok "image build context installed" || bad "image context missing"
run bash "$SLIM/install-deploy.sh" --prefix /u01/x --sha-file "$S"; assert_eq "$RC" 1 "refuses a prefix under /u01"
run bash "$SLIM/install-deploy.sh" --prefix /home/x/y --sha-file "$S"; assert_eq "$RC" 1 "refuses a prefix under /home"
run bash "$SLIM/install-deploy.sh" --prefix "$P" --sha-file /u01/x.sha256; assert_eq "$RC" 1 "refuses a sha file under /u01"
assert_contains "$OUT" "sha file" "names the sha file"
run bash "$SLIM/install-deploy.sh" --prefix "$P" --sha-file /home/x/deploy.sha256; assert_eq "$RC" 1 "refuses a sha file under /home"
mkdir -p "$T/wsrc"; cp "$SLIM"/install-deploy.sh "$SLIM"/deploy-container.sh "$SLIM"/build-image.sh "$SLIM"/Dockerfile "$SLIM"/hostexec "$SLIM"/PATH-matrix-check.sh "$T/wsrc/"; chmod 777 "$T/wsrc"
run bash "$T/wsrc/install-deploy.sh" --prefix "$T/p2" --sha-file "$T/p2.sha"
assert_eq "$RC" 1 "refuses a group/other-writable source directory"; assert_contains "$OUT" "--force-source" "mentions the override"
[ ! -e "$T/p2" ] && ok "nothing installed from a writable source" || bad "installed from a writable source"
run bash "$T/wsrc/install-deploy.sh" --prefix "$T/p2" --sha-file "$T/p2.sha" --force-source
assert_eq "$RC" 0 "--force-source proceeds"
# the installed copy verifies itself with the default trust rules (test uid accepted explicitly)
run "$P/deploy-container.sh" --help; assert_eq "$RC" 0 "installed copy runs --help"

echo "# build-image.sh"
reset; run "$BUILD" 1.3.3 --dry-run --trusted-uid "$ME" --sha-file "$T/deploy.sha256" --docker "$T/bin/docker" --df "$T/bin/df" --claude-code-version 2.0.1
assert_eq "$RC" 0 "build dry-run passes the trust check on the installed layout"
assert_contains "$OUT" "CLAUDE_CODE_VERSION=2.0.1" "claude-code version passed as a build arg"
assert_contains "$OUT" "REMOTECLI_VERSION=1.3.3" "remotecli version passed as a build arg"
run "$BUILD" 1.3.3 --dry-run --trusted-uid "$ME" --sha-file "$T/deploy.sha256" --docker "$T/bin/docker" --df "$T/bin/df"
assert_eq "$RC" 1 "unpinned claude-code is refused when it cannot be read"; assert_contains "$OUT" "--claude-code-version" "tells how to pin"
reset; echo 2.0.7 > "$STUB_FIX/claude_version"; run "$BUILD" 1.3.3 --dry-run --trusted-uid "$ME" --sha-file "$T/deploy.sha256" --docker "$T/bin/docker" --df "$T/bin/df"
assert_contains "$OUT" "CLAUDE_CODE_VERSION=2.0.7" "claude-code version read from the live container"
reset; echo 1000 > "$STUB_FIX/free_mb"
run "$BUILD" 1.3.3 --dry-run --trusted-uid "$ME" --sha-file "$T/deploy.sha256" --docker "$T/bin/docker" --df "$T/bin/df" --claude-code-version 2.0.1
assert_not_contains "$OUT" "prune -f" "low disk: nothing is pruned without --prune"
assert_contains "$OUT" "pass --prune" "and says how to allow it"
run "$BUILD" 1.3.3 --dry-run --trusted-uid "$ME" --sha-file "$T/deploy.sha256" --docker "$T/bin/docker" --df "$T/bin/df" --claude-code-version 2.0.1 --prune
assert_contains "$OUT" "+ docker image prune -f" "--prune opts in"; assert_contains "$OUT" "HOST-WIDE" "and warns that it is host-wide"
reset; echo 'x' >> "$T/inst/image/Dockerfile"
run "$BUILD" 1.3.3 --dry-run --trusted-uid "$ME" --sha-file "$T/deploy.sha256" --docker "$T/bin/docker" --df "$T/bin/df" --claude-code-version 2.0.1
assert_eq "$RC" 1 "an edited Dockerfile is refused"; assert_contains "$OUT" "checksum mismatch" "by checksum"
cp "$SLIM/Dockerfile" "$T/inst/image/Dockerfile"
run env DEPLOY_SHA256="$T/deploy.sha256" PATH=/usr/bin:/bin "$BUILD" 1.3.3 --dry-run --trusted-uid "$ME" --docker "$T/bin/docker" --df "$T/bin/df" --claude-code-version 2.0.1
assert_eq "$RC" 1 "build-image ignores DEPLOY_SHA256 from the environment"
run "$BUILD" 1.3.3 --dry-run --no-verify --docker /home/x/docker --claude-code-version 2.0.1
assert_eq "$RC" 1 "build-image refuses docker under /home"

echo "# hostexec (node --test)"
NODE_OUT="$(node --test "$HERE/hostexec.test.mjs" 2>&1)"; NRC=$?
NT="$(printf '%s\n' "$NODE_OUT" | sed -n 's/^# tests //p')"; NP="$(printf '%s\n' "$NODE_OUT" | sed -n 's/^# pass //p')"
[ "$NRC" -eq 0 ] && ok "node --test hostexec: $NP/$NT passed" || bad "node --test hostexec failed" "$NODE_OUT"

echo; echo "bash assertions: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
