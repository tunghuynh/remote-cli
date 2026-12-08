#!/bin/bash
# =============================================================================
# deploy-container.sh - the ONLY way the live container `remotecli` is recreated (slim image from npm).
#
#   deploy-container.sh VERSION [--dry-run] [--yes] [--skip-bridge-check] [--migrate-layer]
#                       [--allow-docker-root-mount] [--no-verify]
#   deploy-container.sh rollback --accept-data-loss [--prev NAME] [--backup DIR] [--yes] [--dry-run]
#   deploy-container.sh --help
#
# Settings are changed ONLY by command-line flags (never by environment variables: an agent-controlled env must not
# move a trust root). Flags: --name --legacy-name --claude-home --project-dir --home-volume --data-volume --key-src
# --known-hosts-src --backup-root --sha-file --min-free-gb --min-backup-free-mb --health-tries --health-interval
# --rx-host --rx-user --rx-port --docker FILE (alternate docker binary; never under /u01 or /home).
# TEST-ONLY flags: --trusted-uid N (also accept files owned by uid N), --df FILE (alternate df).
# Run it with a clean environment: `sudo` resets it, or `env -i /opt/remotecli/deploy/deploy-container.sh ...`
# (bash reads $BASH_ENV at start, before any line of this script can run).
#
# Run by `dev` on the HOST from the protected copy (install-deploy.sh puts it in /opt/remotecli/deploy, root-owned),
# never from a path the agent can write. Trust check (unless --no-verify): this script, the sha256 file and EVERY parent
# directory of both must be owned by root and not group/other-writable (a sticky shared dir like /tmp is accepted only
# as a distant ancestor), and the script's sha256 must match /etc/remotecli/deploy.sha256. Needs: docker, sha256sum, df.
# Image first: build-image.sh VERSION.
#
# Order (nothing is stopped until every refusable check has passed):
#   1  checks: trust, docker, image remotecli:VERSION, free disk, old container (env must not be empty, HOST must stay
#      127.0.0.1), explicit mount list sanity (no whole home, no docker data root, no control dirs), busy check
#   2  backup of the OLD container's auth.db (VACUUM INTO) and master key, directory mode 700
#   3  create the new container (not started), seed the home volume (root one-shot, verify uid 1000), migrate the old
#      writable-layer state by an ALLOWLIST (only when the home volume is empty or --migrate-layer)
#   4  bridge check: `hostexec --ping` from the new image with the same key mounts; refuse when it fails
#   5  busy check again, stop old (never side by side: --network host, port 3001), rename it to
#      <old>-prev-<UTC yyyymmddThhmmssZ>, rename new to `remotecli`, start it, wait up to 90 s for /health
#   6  not healthy in 90 s -> automatic rollback to the old container (only possible inside this window)
# If anything fails while production is down, the script prints "NO CONTAINER RUNNING" with exact manual commands.
#
# Rollback rule (docs/slim-container.md): the repo has no schema version; server/modules/database/migrations.ts rebuilds
# tables at boot, so an older release may not read a migrated auth.db. After the new container has been live,
# `rollback` restores the pre-deploy backup and LOSES everything written since: it needs --accept-data-loss.
# The rollback target (previous container, backup dir) is recorded in labels on the new container; `rollback` also works
# when no -prev container exists (restores the backup and restarts the CURRENT container).
#
# Busy check heuristic: `docker top` lists the container's processes; init (docker-init/tini), the server
# (node .../dist-server/server/index.js) and the healthcheck probe (node -e fetch(...)) are ignored. ANY other process
# (claude, shells, MCP servers, rg ...) counts as a live session and needs --yes. It can over-count, never under-count
# a process that shows up in `docker top`.
# =============================================================================
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
set -euo pipefail
umask 077   # backups and temp files are private by default
unset CDPATH

# ------------------------------- configuration -------------------------------
# Plain assignments: the environment is deliberately NOT consulted. Change with the flags above.
NAME=remotecli
LEGACY_NAME=cloudcli-remote                 # the container may still carry its pre-rename name
IMAGE_REPO=remotecli
CLAUDE_HOST_HOME=/home/dev                  # host home that holds ~/.claude, ~/.claude.json, git files
PROJECT_DIR=/u01                            # project tree, same path on both sides (host tools infer repos from cwd)
HOME_VOLUME=remotecli-home                  # /home/node: tool state (named volume, seeded below)
DATA_VOLUME=cloudcli-remote-data            # ~/.remotecli: auth.db (the live volume, shared, never copied)
RX_KEY_SRC=/etc/remotecli/rx-key            # ssh private key for the broker (root-owned dir, never a bindable project dir)
RX_KNOWN_HOSTS_SRC=/etc/remotecli/rx-known_hosts
BACKUP_ROOT=/home/dev/backups/remotecli     # backups of auth.db + master key (mode 700, contain secrets)
DEPLOY_SHA256=/etc/remotecli/deploy.sha256  # root-held checksums of the deploy scripts
MIN_FREE_GB=3                               # docker root: the new container, logs and a rollback need room; host is ~98% full
MIN_BACKUP_FREE_MB=200                      # backup directory filesystem
HEALTH_TRIES=45                             # 45 x 2 s = the 90 s health window
HEALTH_INTERVAL=2
RESTART_POLICY=unless-stopped
RX_HOST=""; RX_USER=""; RX_PORT=""
DOCKER_BIN=""
DF=/usr/bin/df
TRUSTED_UIDS=(0)

# Mounts of the new container: EXPLICIT, re-added on every recreate, nothing inferred from the old container.
# Format: <host path | volume name>:<container path>[:ro]. The whole /home/dev is NOT mounted (guarded below).
mounts_def() {
  MOUNTS=(
    "${CLAUDE_HOST_HOME}/.claude:/home/node/.claude"                       # shared live with the host: login + settings
    "${CLAUDE_HOST_HOME}/.claude.json:/home/node/.claude.json"             # single-file bind: keep as live today
    "${CLAUDE_HOST_HOME}/.git-credentials:/home/node/.git-credentials:ro"
    "${CLAUDE_HOST_HOME}/.gitconfig:/home/node/.gitconfig:ro"
    "${PROJECT_DIR}:${PROJECT_DIR}"                                         # same path on both sides
    "${HOME_VOLUME}:/home/node"
    "${DATA_VOLUME}:/home/node/.remotecli"
    "${RX_KEY_SRC}:/run/rx/rx-key:ro"
    "${RX_KNOWN_HOSTS_SRC}:/run/rx/rx-known_hosts:ro"
  )
}
# Env carried over from the old container (names only; values never printed). ANTHROPIC_* is never carried
# (subscription login). HOST is not carried: it is forced to 127.0.0.1 and an old value other than that is refused.
ENV_PASSTHROUGH_RE='^(REMOTECLI_[A-Z0-9_]+|CLOUDCLI_[A-Z0-9_]+|TRUST_PROXY|CLAUDE_CLI_PATH)$'
# Writable-layer state of the old container that is copied into the home volume (ALLOWLIST). Never: .npmrc .ssh
# .bashrc .bash_profile .gitconfig (credentials or PATH/env that would undo the shims).
LAYER_ALLOW=(.claude-code-ui .codex .cursor .local .config .fonts .agent-browser .codegraph)
LAYER_NEVER=(.npmrc .ssh .bashrc .bash_profile .gitconfig)
# -----------------------------------------------------------------------------

SELF="$(readlink -f "${BASH_SOURCE[0]}")"
SELF_NAME="$(basename "$SELF")"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DRY=0; YES=0; SKIP_BRIDGE=0; NO_VERIFY=0; ACCEPT_LOSS=0; MODE=deploy; VERSION=""; PREV_ARG=""; BACKUP_ARG=""
MIGRATE_FORCE=0; ALLOW_DOCKER_ROOT=0
WORK=""; NEW=""; NEW_CREATED=0; OLD=""; PREV=""; BACKUP_DIR=""; DOWN_WINDOW=0; RECREATED=0
P_OLD_RENAMED=0; P_NEW_RENAMED=0; P_FAILED_RENAMED=0

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
usage() { sed -n '2,/^# ====/p' "$SELF" | sed '$d' | sed 's/^# \{0,1\}//'; }
# Read-only docker queries run even in --dry-run; mutations go through mut()/mutq() and are only printed in --dry-run.
mut() {
  if [ "$DRY" -eq 1 ]; then printf '+ '; printf '%q ' "$@"; echo; else "$@"; fi
}
mutq() { # same, stdout discarded when really run
  if [ "$DRY" -eq 1 ]; then printf '+ '; printf '%q ' "$@"; echo; else "$@" >/dev/null; fi
}
nearest_dir() { local d="$1"; while [ ! -d "$d" ] && [ "$d" != / ]; do d="$(dirname "$d")"; done; echo "$d"; }
q() { printf '%q' "$1"; }

# Production may be down: say exactly what is where and which commands fix it. Never end silently.
print_recovery() { # reason
  {
    echo
    echo "NO CONTAINER RUNNING: $1"
    echo "Manual recovery on the host (check first: docker ps -a --filter name=$NAME):"
    if [ "$P_NEW_RENAMED" = 1 ] && [ "$P_FAILED_RENAMED" = 0 ]; then
      echo "  docker stop -t 10 $NAME && docker rename $NAME ${NAME}-failed-${STAMP}      # the new, unhealthy container"
    fi
    if [ "$P_OLD_RENAMED" = 1 ]; then echo "  docker rename $PREV $OLD                      # the previous container"; fi
    echo "  docker update --restart=$RESTART_POLICY $OLD && docker start $OLD"
    if [ -n "$BACKUP_DIR" ]; then
      echo "  # if $OLD stays unhealthy (the new release migrated auth.db):"
      echo "  $SELF_NAME rollback --accept-data-loss --backup $(q "$BACKUP_DIR")"
    fi
  } >&2
}
cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ "$DOWN_WINDOW" -eq 1 ]; then
    print_recovery "the script ended unexpectedly (exit $rc) while production may be down"
  fi
  if [ "$NEW_CREATED" -eq 1 ] && [ -n "$NEW" ]; then docker rm -f "$NEW" >/dev/null 2>&1 || true; fi
  if [ -n "$WORK" ]; then rm -rf "$WORK" || true; fi
  return "$rc"
}
trap cleanup EXIT

# ---------------------------------- arguments ---------------------------------
need_arg() { [ "$2" -ge 2 ] || { echo "$1 needs a value" >&2; exit 2; }; }
if [ "${1:-}" = "rollback" ]; then MODE=rollback; shift; fi
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --dry-run) DRY=1 ;;
    --yes) YES=1 ;;
    --skip-bridge-check) SKIP_BRIDGE=1 ;;
    --no-verify) NO_VERIFY=1 ;;
    --accept-data-loss) ACCEPT_LOSS=1 ;;
    --migrate-layer) MIGRATE_FORCE=1 ;;
    --allow-docker-root-mount) ALLOW_DOCKER_ROOT=1 ;;
    --prev) need_arg "$1" $#; PREV_ARG="$2"; shift ;;
    --backup) need_arg "$1" $#; BACKUP_ARG="$2"; shift ;;
    --name) need_arg "$1" $#; NAME="$2"; shift ;;
    --legacy-name) need_arg "$1" $#; LEGACY_NAME="$2"; shift ;;
    --claude-home) need_arg "$1" $#; CLAUDE_HOST_HOME="$2"; shift ;;
    --project-dir) need_arg "$1" $#; PROJECT_DIR="$2"; shift ;;
    --home-volume) need_arg "$1" $#; HOME_VOLUME="$2"; shift ;;
    --data-volume) need_arg "$1" $#; DATA_VOLUME="$2"; shift ;;
    --key-src) need_arg "$1" $#; RX_KEY_SRC="$2"; shift ;;
    --known-hosts-src) need_arg "$1" $#; RX_KNOWN_HOSTS_SRC="$2"; shift ;;
    --backup-root) need_arg "$1" $#; BACKUP_ROOT="$2"; shift ;;
    --sha-file) need_arg "$1" $#; DEPLOY_SHA256="$2"; shift ;;
    --min-free-gb) need_arg "$1" $#; MIN_FREE_GB="$2"; shift ;;
    --min-backup-free-mb) need_arg "$1" $#; MIN_BACKUP_FREE_MB="$2"; shift ;;
    --health-tries) need_arg "$1" $#; HEALTH_TRIES="$2"; shift ;;
    --health-interval) need_arg "$1" $#; HEALTH_INTERVAL="$2"; shift ;;
    --rx-host) need_arg "$1" $#; RX_HOST="$2"; shift ;;
    --rx-user) need_arg "$1" $#; RX_USER="$2"; shift ;;
    --rx-port) need_arg "$1" $#; RX_PORT="$2"; shift ;;
    --docker) need_arg "$1" $#; DOCKER_BIN="$2"; shift ;;
    --df) need_arg "$1" $#; DF="$2"; shift ;;
    --trusted-uid) need_arg "$1" $#; TRUSTED_UIDS+=("$2"); warn "--trusted-uid $2 is TEST-ONLY: files owned by uid $2 are trusted"; shift ;;
    -*) echo "unknown argument: $1" >&2; exit 2 ;;
    *) if [ -z "$VERSION" ] && [ "$MODE" = deploy ]; then VERSION="$1"; else echo "unexpected argument: $1" >&2; exit 2; fi ;;
  esac
  shift
done
if [ "$MODE" = deploy ]; then
  [ -n "$VERSION" ] || { echo "usage: $SELF_NAME VERSION [--dry-run] [--yes] [--skip-bridge-check] [--migrate-layer] [--allow-docker-root-mount] | rollback --accept-data-loss | --help" >&2; exit 2; }
  [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || die "VERSION must look like 1.3.3 or 1.3.3-beta, got: $VERSION"
fi

# ------------------------------ trust guard -----------------------------------
# A copy of this script that the agent can write must not run with dev's docker rights. A file edited by the agent
# could simply delete this check, so the real protection is OWNERSHIP: the script, the sha256 file and every parent
# directory must be root-owned and not group/other-writable. The checksum then pins the exact reviewed content.
trusted_owner() { local t; for t in "${TRUSTED_UIDS[@]}"; do [ "$1" = "$t" ] && return 0; done; return 1; }
check_trusted_path() { # path (a file); checks it and every ancestor directory
  local p d owner mode m
  p="$(readlink -f "$1")" || die "cannot resolve $1"
  d="$p"
  while :; do
    read -r owner mode < <(stat -c '%u %a' "$d")
    trusted_owner "$owner" || die "$d is owned by uid $owner, not root: refusing (run the protected copy installed by install-deploy.sh, or --no-verify for development)"
    m=$((8#$mode))
    if [ $((m & 8#022)) -ne 0 ]; then
      # a sticky shared directory (/tmp) is tolerated only far above the file, never as its own directory
      if [ "$d" != "$p" ] && [ "$d" != "$(dirname "$p")" ] && [ $((m & 8#1000)) -ne 0 ]; then :; else
        die "$d is group/other-writable (mode $mode): refusing (run the protected copy, or --no-verify for development)"
      fi
    fi
    [ "$d" = / ] && break
    d="$(dirname "$d")"
  done
}
verify_self() {
  if [ "$NO_VERIFY" -eq 1 ]; then warn "--no-verify: ownership and checksum of $SELF_NAME not checked (development only)"; return 0; fi
  [ -r "$DEPLOY_SHA256" ] || die "$DEPLOY_SHA256 is missing or unreadable: run install-deploy.sh as root, or pass --no-verify for development"
  check_trusted_path "$SELF"
  check_trusted_path "$DEPLOY_SHA256"
  local want have
  want="$(awk -v n="$SELF_NAME" '$2 == n { print $1 }' "$DEPLOY_SHA256" | head -1)"
  [ -n "$want" ] || die "no checksum for $SELF_NAME in $DEPLOY_SHA256"
  have="$(sha256sum "$SELF" | cut -d' ' -f1)"
  [ "$want" = "$have" ] || die "checksum mismatch: $SELF differs from the installed version (expected $want, got $have). Refusing to run an edited copy; reinstall with install-deploy.sh after reviewing the change."
}
verify_self

# docker is resolved ONCE to an absolute path (PATH is pinned above); a docker under /u01 or /home is agent-writable.
resolve_docker() {
  local d="${DOCKER_BIN:-}"
  [ -n "$d" ] || d="$(command -v docker || true)"
  [ -n "$d" ] || die "docker not found in $PATH (pass --docker /absolute/path)"
  d="$(readlink -m "$d")" || die "cannot resolve docker"
  case "$d" in /u01|/u01/*|/home|/home/*) die "docker resolves to $d, an agent-reachable path: refusing" ;; esac
  [ -x "$d" ] || die "$d is not executable"
  DOCKER_BIN="$d"
}
resolve_docker
docker() { "$DOCKER_BIN" "$@"; }
mounts_def

# --------------------------------- helpers ------------------------------------
free_mb() { "$DF" --output=avail -BM "$1" | tail -1 | tr -dc '0-9'; }
need_free_mb() { # path min_mb what
  local have; have="$(free_mb "$1")"
  echo "free space on $1 ($3): ${have:-?} MB, need at least $2 MB"
  [ -n "$have" ] && [ "$have" -ge "$2" ] || die "not enough free disk on $1 for $3 (${have:-unknown} MB < $2 MB): free some space first (never remove the node base image)"
}
find_old() {
  local c
  for c in "$NAME" "$LEGACY_NAME"; do
    if docker inspect --type container "$c" >/dev/null 2>&1; then echo "$c"; return; fi
  done
}
# The container's env; an empty answer is an error (it would silently drop the setup token and master key).
container_env() {
  local out
  out="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1")" || return 1
  out="$(printf '%s\n' "$out" | grep -v '^$' || true)"
  [ -n "$out" ] || return 1
  printf '%s\n' "$out"
}
busy_processes() { # prints processes that are not init, the server or the health probe
  docker top "$1" -eo args 2>/dev/null | tail -n +2 \
    | grep -v -E '^(/sbin/docker-init|/usr/bin/docker-init|docker-init|/sbin/tini|/usr/bin/tini|tini)( |$)' \
    | grep -v -E '^node( --[^ ]+)* (/usr/local/lib/node_modules/@tunghuynh/remotecli/|/app/)?dist-server/server/index\.js$' \
    | grep -v -E '^node -e fetch\(' || true
}
busy_check() {
  local busy; busy="$(busy_processes "$1")"
  if [ -n "$busy" ]; then
    echo "processes other than init/server in $1:" >&2; printf '%s\n' "$busy" | sed 's/^/    /' >&2
    if [ "$YES" -ne 1 ]; then
      die "$1 is running other processes (live agent sessions?). Wait for them, or pass --yes to continue anyway (they will be killed)."
    fi
    echo "--yes given: continuing with live processes."
  else
    echo "no live sessions in $1 (only init + server)."
  fi
}
wait_health() { # name
  local i
  if [ "$DRY" -eq 1 ]; then echo "+ (wait up to $((HEALTH_TRIES * HEALTH_INTERVAL)) s for /health in $1, container must stay running)"; return 0; fi
  for ((i = 0; i < HEALTH_TRIES; i++)); do
    if docker exec "$1" node -e "fetch('http://127.0.0.1:'+(process.env.SERVER_PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then return 0; fi
    [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ] || return 1
    sleep "$HEALTH_INTERVAL"
  done
  return 1
}
check_mounts() {
  local m src dest rs droot d self_real
  droot="$(realpath -m -- "$DOCKER_ROOT")"
  self_real="$(readlink -f "$SELF")"
  for m in "${MOUNTS[@]}"; do
    src="${m%%:*}"; dest="${m#*:}"; dest="${dest%%:*}"
    [ -n "$src" ] && [ -n "$dest" ] || die "bad mount entry: $m"
    [[ "$src" == /* ]] || continue                       # named volume
    rs="$(realpath -m -- "$src")"                        # symlinks cannot hide a forbidden source
    [ "$rs" != "/" ] || die "refusing to mount / ($src)"
    if [[ "$rs" =~ ^/home(/[^/]+)?/?$ ]]; then die "refusing to mount $src (a whole home): mount explicit files, see MOUNTS"; fi
    case "$rs" in
      /etc|/etc/remotecli|/opt/remotecli|/opt/remotecli/*|/var/run/docker.sock|/run/docker.sock)
        die "refusing to mount $src ($rs): control/secret/docker path" ;;
      /etc/remotecli/*)   # only the two broker files themselves, never a directory or another file there
        if [ "$rs" != "$(realpath -m -- "$RX_KEY_SRC")" ] && [ "$rs" != "$(realpath -m -- "$RX_KNOWN_HOSTS_SRC")" ]; then
          die "refusing to mount $src ($rs): /etc/remotecli holds policy and checksums; only the key and known_hosts files may be mounted"
        fi ;;
    esac
    for d in "$droot" /var/lib/docker; do
      if [[ "$rs" == "$d"/* ]]; then die "refusing to mount $src ($rs): inside the docker data root $d"; fi
      if [ "$rs" = "$d" ] || [[ "$d" == "$rs"/* ]]; then
        if [ "$ALLOW_DOCKER_ROOT" -eq 1 ]; then
          warn "--allow-docker-root-mount: $src ($rs) contains the docker data root $d. Anyone who can write there is host root. Remediate on the host (chmod 0710 + root:root on the data root, or narrow this mount to the project dirs)."
        else
          die "refusing to mount $src ($rs): it equals or contains the docker data root $d (agent-writable data root = host root). Narrow the mount, chmod the data root root:root 0710, or consciously accept with --allow-docker-root-mount."
        fi
      fi
    done
    if [[ "$self_real" == "$rs"/* || "$self_real" == "$rs" ]]; then die "refusing to mount $src: it contains the deploy scripts"; fi
  done
  # The broker key must not live in a directory the agent can reach.
  case "$(realpath -m -- "$RX_KEY_SRC")" in "$(realpath -m -- "$PROJECT_DIR")"/*|/home/*) die "key $RX_KEY_SRC is under an agent-reachable path" ;; esac
}
ensure_sources() {
  local m src
  for m in "${MOUNTS[@]}"; do
    src="${m%%:*}"
    [[ "$src" == /* ]] || continue
    if [ ! -e "$src" ]; then
      if [ "$DRY" -eq 1 ]; then echo "WARNING (dry-run continues): bind source missing: $src" >&2
      else die "bind source $src does not exist (docker would create a directory in its place)"; fi
    fi
  done
}
ensure_work() { if [ -z "$WORK" ]; then WORK="$(umask 077; mktemp -d)"; fi; }

# Start a stopped container. If it was created with HOST other than 127.0.0.1 recreate it from its own image with
# HOST=127.0.0.1 (an old image's default is 0.0.0.0, which would publish 3001 on every interface). The old env goes
# through a private --env-file: values never appear on a command line or in dry-run output. Returns non-zero on failure.
start_old_safely() {
  local c="$1" host image net rst arg envfile envout
  envout="$(container_env "$c")" || { echo "cannot read the env of $c (empty?)" >&2; return 1; }
  host="$(printf '%s\n' "$envout" | sed -n 's/^HOST=//p' | head -1)"
  if [ "$host" = "127.0.0.1" ]; then
    mutq docker update --restart="$RESTART_POLICY" "$c" || true
    mutq docker start "$c" || return 1
    return 0
  fi
  echo "$c has HOST='${host:-<unset>}': recreating it from its image with HOST=127.0.0.1 forced (env via private file, values hidden)"
  echo "env names carried: $(printf '%s\n' "$envout" | grep -v -E '^(ANTHROPIC_|HOST=)' | cut -d= -f1 | tr '\n' ' ')"
  image="$(docker inspect -f '{{.Image}}' "$c")" || return 1
  net="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$c")" || return 1
  rst="$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$c")" || return 1
  { [ -n "$rst" ] && [ "$rst" != no ]; } || rst="$RESTART_POLICY"
  if [ "$DRY" -eq 1 ]; then envfile="<private env file, mode 600, removed afterwards>"
  else
    ensure_work; envfile="$WORK/old-env"
    { printf '%s\n' "$envout" | grep -v -E '^(ANTHROPIC_|HOST=)'; echo "HOST=127.0.0.1"; } > "$envfile" || return 1
  fi
  local args=(docker create --name "$c" --init --restart "$rst" --network "$net" --env-file "$envfile")
  while IFS= read -r arg; do if [ -n "$arg" ]; then args+=(-v "$arg"); fi; done < <(docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{else}}{{.Source}}{{end}}:{{.Destination}}{{if not .RW}}:ro{{end}}{{"\n"}}{{end}}' "$c")
  args+=("$image")
  mut docker rename "$c" "${c}-orig-${STAMP}" || return 1
  RECREATED=1
  mutq "${args[@]}" || return 1
  mutq docker start "$c" || return 1
  return 0
}

# Put a restored/recovered container back: used by rollback failure handling. Everything is best effort.
restore_policy_off() { mutq docker update --restart=no "$1" 2>/dev/null || true; }

# ================================== rollback ===================================
do_rollback() {
  cat <<TXT
ROLLBACK to the previous release. The repo has no schema version (server/modules/database/migrations.ts rebuilds
tables at boot): an older release may not read an auth.db that the new release migrated. This restores the pre-deploy
backup of auth.db and LOSES everything written since that backup (users, sessions, settings, audit rows).
A copy of the current auth.db is kept next to it in the data volume as auth.db.before-rollback-<time>.
TXT
  [ "$ACCEPT_LOSS" -eq 1 ] || die "rollback needs an explicit --accept-data-loss (read the text above)"
  local cur prev backup orig image label_prev label_backup restore_script R1=0 R2=0
  cur="$(find_old)"; [ -n "$cur" ] || die "no container named $NAME or $LEGACY_NAME exists"
  label_prev="$(docker inspect -f '{{index .Config.Labels "remotecli.rollback.prev"}}' "$cur" 2>/dev/null || true)"
  label_backup="$(docker inspect -f '{{index .Config.Labels "remotecli.rollback.backup"}}' "$cur" 2>/dev/null || true)"
  [ "$label_prev" = "<no value>" ] && label_prev=""; [ "$label_backup" = "<no value>" ] && label_backup=""
  # previous container: --prev, else the label of the current container, else the newest -prev-<stamp>; none is fine
  prev="$PREV_ARG"
  if [ -z "$prev" ] && [ -n "$label_prev" ] && docker inspect --type container "$label_prev" >/dev/null 2>&1; then prev="$label_prev"; fi
  if [ -z "$prev" ]; then
    prev="$(docker ps -a --filter "name=-prev-" --format '{{.Names}}' | grep -E -- '-prev-[0-9]{8}T[0-9]{6}Z$' | sort | tail -1 || true)"
  fi
  if [ -n "$prev" ]; then docker inspect --type container "$prev" >/dev/null 2>&1 || die "container $prev does not exist"; fi
  # backup: --backup (made absolute), else the label, else the newest by STAMP (names are pre-<stamp>-<version>)
  backup=""
  if [ -n "$BACKUP_ARG" ]; then backup="$(realpath -m -- "$BACKUP_ARG")"
  elif [ -n "$label_backup" ] && [ -d "$label_backup" ]; then backup="$label_backup"
  else backup="$(ls -d "$BACKUP_ROOT"/pre-[0-9]*T*Z-* 2>/dev/null | sort | tail -1 || true)"; fi
  [ -n "$backup" ] || die "no backup found under $BACKUP_ROOT (pass --backup DIR)"
  [ -d "$backup" ] || die "backup $backup is not a directory (nothing was stopped)"
  [ -s "$backup/auth.db" ] || die "backup $backup has no auth.db (nothing was stopped)"
  if [ -n "$prev" ]; then orig="${prev%-prev-*}"; image="$(docker inspect -f '{{.Image}}' "$prev")"
  else orig="$cur"; image="$(docker inspect -f '{{.Image}}' "$cur")"; fi
  echo "live: $cur   previous: ${prev:-<none: the CURRENT container is restored and restarted>}   backup: $backup"
  busy_check "$cur"
  need_free_mb "$(docker info -f '{{.DockerRootDir}}')" $((MIN_FREE_GB * 1024)) "rollback"
  restore_script='set -e; [ -f /d/auth.db ] && cp -p /d/auth.db "/d/auth.db.before-rollback-'"$STAMP"'"; cp /b/auth.db /d/auth.db; rm -f /d/auth.db-wal /d/auth.db-shm; if [ -f /b/remote-master.key ]; then cp /b/remote-master.key /d/remote-master.key; chmod 600 /d/remote-master.key; fi; chown 1000:1000 /d/auth.db /d/remote-master.key 2>/dev/null || chown 1000:1000 /d/auth.db'
  local restore_cmd=(docker run --rm --user root --entrypoint sh -v "$DATA_VOLUME:/d" -v "$backup:/b:ro" "$image" -c "$restore_script")

  rollback_apply() {
    mut "${restore_cmd[@]}" || return 1
    if [ -n "$prev" ]; then
      log "Switching back: $cur -> ${cur}-rolledback-${STAMP}, $prev -> $orig"
      mut docker rename "$cur" "${cur}-rolledback-${STAMP}" || return 1; R1=1
      restore_policy_off "${cur}-rolledback-${STAMP}"
      mut docker rename "$prev" "$orig" || return 1; R2=1
      start_old_safely "$orig" || return 1
    else
      log "Restarting $cur on the restored database"
      mutq docker start "$cur" || return 1
    fi
  }
  rollback_recover() { # after a failure past the stop: put the CURRENT container back and say so
    if [ "$R2" = 1 ]; then
      if [ "$RECREATED" = 1 ]; then docker rm -f "$orig" >/dev/null 2>&1 || true; docker rename "${orig}-orig-${STAMP}" "$prev" >/dev/null 2>&1 || true
      else docker stop -t 10 "$orig" >/dev/null 2>&1 || true; docker rename "$orig" "$prev" >/dev/null 2>&1 || true; fi
    fi
    if [ "$R1" = 1 ]; then docker rename "${cur}-rolledback-${STAMP}" "$cur" >/dev/null 2>&1 || true; fi
    docker update --restart="$RESTART_POLICY" "$cur" >/dev/null 2>&1 || true
    local state=stopped
    if docker start "$cur" >/dev/null 2>&1; then state=restarted; fi
    {
      echo
      echo "ROLLBACK FAILED, $cur $state. Production state: $(docker inspect -f '{{.State.Status}}' "$cur" 2>/dev/null || echo unknown)."
      echo "auth.db in $DATA_VOLUME may be partly restored; the pre-rollback copy is auth.db.before-rollback-$STAMP in that volume."
      echo "Manual commands (host):"
      [ "$state" = stopped ] && echo "  docker update --restart=$RESTART_POLICY $cur && docker start $cur"
      echo "  # restore the backup into the volume:"
      printf '  '; printf '%q ' "${restore_cmd[@]}"; echo
      if [ -n "$prev" ]; then
        echo "  # then switch the previous container back in:"
        echo "  docker stop -t 30 $cur && docker rename $cur ${cur}-rolledback-${STAMP} && docker rename $prev $orig && docker update --restart=$RESTART_POLICY $orig && docker start $orig"
      else
        echo "  docker start $cur"
      fi
      echo "  # or retry: $SELF_NAME rollback --accept-data-loss --backup $(q "$backup")${prev:+ --prev $prev}"
    } >&2
  }

  busy_check "$cur"
  log "Stopping $cur (30 s grace)"
  mut docker stop -t 30 "$cur" || die "could not stop $cur; nothing else was changed (check: docker ps -a)"
  DOWN_WINDOW=1
  log "Restoring auth.db from $backup into volume $DATA_VOLUME"
  if ! rollback_apply; then rollback_recover; DOWN_WINDOW=0; exit 1; fi
  DOWN_WINDOW=0
  if wait_health "$orig"; then log "Rolled back: $orig is healthy"
  else die "ROLLBACK DONE but $orig did not become healthy in $((HEALTH_TRIES * HEALTH_INTERVAL)) s (docker logs $orig). It is running; the failed release is kept as ${cur}-rolledback-${STAMP}."; fi
}

if [ "$MODE" = rollback ]; then do_rollback; exit 0; fi

# =================================== deploy ====================================
IMAGE="$IMAGE_REPO:$VERSION"
docker info >/dev/null 2>&1 || die "cannot talk to the docker daemon"
docker image inspect "$IMAGE" >/dev/null 2>&1 || die "image $IMAGE does not exist: run build-image.sh $VERSION first"
OLD="$(find_old)"
[ -n "$OLD" ] || die "no container named $NAME or $LEGACY_NAME exists"
PREV="${OLD}-prev-${STAMP}"
NEW="${NAME}-new-${STAMP}"
DOCKER_ROOT="$(docker info -f '{{.DockerRootDir}}')"
BACKUP_DIR="$BACKUP_ROOT/pre-${STAMP}-${VERSION}"

log "Current: $OLD ($(docker inspect -f '{{.Config.Image}}' "$OLD"))  ->  new image: $IMAGE   [$([ "$DRY" -eq 1 ] && echo dry-run || echo live)]"
need_free_mb "$DOCKER_ROOT" $((MIN_FREE_GB * 1024)) "docker root"
need_free_mb "$(nearest_dir "$BACKUP_ROOT")" "$MIN_BACKUP_FREE_MB" "backup"

# ---- env: carried names + forced values; HOST must resolve to 127.0.0.1 ----
OLD_ENV="$(container_env "$OLD")" || die "the env of $OLD could not be read or is empty: refusing (it would drop the setup token and master key)"
OLD_HOST="$(printf '%s\n' "$OLD_ENV" | sed -n 's/^HOST=//p' | head -1)"
IMAGE_HOST="$(docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$IMAGE" | sed -n 's/^HOST=//p' | head -1)"
if [ -n "$OLD_HOST" ] && [ "$OLD_HOST" != "127.0.0.1" ]; then die "the old container has HOST=$OLD_HOST: refusing (3001 would be reachable from outside). Fix the old setup, never carry it over."; fi
if [ "$IMAGE_HOST" != "127.0.0.1" ]; then die "image $IMAGE has HOST='${IMAGE_HOST:-<unset>}', not 127.0.0.1: refusing"; fi
mapfile -t CARRIED < <(printf '%s\n' "$OLD_ENV" | awk -F= -v re="$ENV_PASSTHROUGH_RE" '$1 ~ re' || true)
ENV_LINES=("${CARRIED[@]}" "HOST=127.0.0.1" "REMOTECLI_DISABLE_SELF_UPDATE=1")
FINAL_HOST=""
for l in "${ENV_LINES[@]}"; do if [ "${l%%=*}" = HOST ]; then FINAL_HOST="${l#*=}"; fi; done
[ "$FINAL_HOST" = "127.0.0.1" ] || die "resulting env has HOST=$FINAL_HOST: refusing"
if [ -n "$RX_HOST" ]; then ENV_LINES+=("RX_HOST=$RX_HOST"); fi
if [ -n "$RX_USER" ]; then ENV_LINES+=("RX_USER=$RX_USER"); fi
if [ -n "$RX_PORT" ]; then ENV_LINES+=("RX_PORT=$RX_PORT"); fi

check_mounts
ensure_sources

echo "network: host   restart: $RESTART_POLICY   init: yes"
echo "mounts:"; printf '  %s\n' "${MOUNTS[@]}"
echo "env (values hidden):"; for l in "${ENV_LINES[@]}"; do if [ -n "$l" ]; then echo "  ${l%%=*}"; fi; done

# ---- busy check, backup ----
log "Live sessions check on $OLD"
busy_check "$OLD"

log "Backup before anything is stopped: $BACKUP_DIR (mode 700)"
mut mkdir -p -m 700 "$BACKUP_ROOT"
mut mkdir -m 700 "$BACKUP_DIR"
DB_JS="const { DatabaseSync } = require('node:sqlite'); const os = require('node:os'), path = require('node:path'); \
const dir = process.env.REMOTECLI_CONFIG_DIR || process.env.CLOUDCLI_CONFIG_DIR || path.join(os.homedir(), '.remotecli'); \
const src = process.env.DATABASE_PATH || path.join(dir, 'auth.db'); \
const db = new DatabaseSync(src, { readOnly: true }); db.exec(\"VACUUM INTO '/tmp/rx-backup-auth.db'\"); db.close();"
mut docker exec "$OLD" rm -f /tmp/rx-backup-auth.db
mut docker exec "$OLD" node -e "$DB_JS"
mut docker cp "$OLD:/tmp/rx-backup-auth.db" "$BACKUP_DIR/auth.db"
mut docker exec "$OLD" rm -f /tmp/rx-backup-auth.db
if [ "$DRY" -eq 1 ]; then
  echo "+ (write the master-key env lines of $OLD to $BACKUP_DIR/master-key.env, mode 600)"
  echo "+ docker cp $OLD:/home/node/.remotecli/remote-master.key $BACKUP_DIR/   (when the file exists)"
else
  ( umask 077; printf '%s\n' "$OLD_ENV" | grep -E '^(REMOTECLI_MASTER_KEY|CLOUDCLI_REMOTE_MASTER_KEY|REMOTECLI_MASTER_KEY_FILE)=' > "$BACKUP_DIR/master-key.env" || true )
  if docker exec "$OLD" test -e /home/node/.remotecli/remote-master.key 2>/dev/null; then
    docker cp "$OLD:/home/node/.remotecli/remote-master.key" "$BACKUP_DIR/remote-master.key"
  fi
  printf 'old container: %s\nold image: %s\nnew image: %s\nstamp: %s\n' "$OLD" "$(docker inspect -f '{{.Config.Image}}' "$OLD")" "$IMAGE" "$STAMP" > "$BACKUP_DIR/info.txt"
  chmod 700 "$BACKUP_DIR"; chmod 600 "$BACKUP_DIR"/* 2>/dev/null || true
  [ -s "$BACKUP_DIR/auth.db" ] || die "backup of auth.db is empty or missing: nothing was stopped"
  echo "backup written: $(ls "$BACKUP_DIR" | tr '\n' ' ')"
fi

# ---- is the home volume empty? (decides the layer migration; asked before anything mounts it) ----
home_volume_empty() {
  local out
  docker volume inspect "$HOME_VOLUME" >/dev/null 2>&1 || return 0
  out="$(docker run --rm --entrypoint sh -v "$HOME_VOLUME:/h:ro" "$IMAGE" -c 'ls -A /h' | grep -v -E '^(\.claude|\.claude\.json|\.remotecli)$' || true)"
  [ -z "$out" ]
}
MIGRATE_REASON=""
if [ "$MIGRATE_FORCE" -eq 1 ]; then MIGRATE_REASON="--migrate-layer given"
elif home_volume_empty; then MIGRATE_REASON="home volume is empty (first cutover)"; fi

# ---- create new container (not started) ----
if [ "$DRY" -eq 1 ]; then
  ENV_FILE="<private env file, mode 600, removed afterwards>"
else
  ensure_work; ENV_FILE="$WORK/env"
  ( umask 077; printf '%s\n' "${ENV_LINES[@]}" > "$ENV_FILE" )
fi
OLD_IMAGE_ID="$(docker inspect -f '{{.Image}}' "$OLD")"
CREATE=(docker create --name "$NEW" --init --restart "$RESTART_POLICY" --network host
        --log-opt max-size=10m --log-opt max-file=5 --env-file "$ENV_FILE"
        --label "remotecli.rollback.prev=$PREV" --label "remotecli.rollback.backup=$BACKUP_DIR"
        --label "remotecli.rollback.image=$OLD_IMAGE_ID" --label "remotecli.deploy.stamp=$STAMP")
for m in "${MOUNTS[@]}"; do CREATE+=(-v "$m"); done
CREATE+=("$IMAGE")
log "Creating $NEW (not started)"
mutq "${CREATE[@]}"
[ "$DRY" -eq 1 ] || NEW_CREATED=1

# ---- seed the home volume: root one-shot, then verify uid 1000 ----
log "Seeding volume $HOME_VOLUME (owner 1000:1000)"
mutq docker volume create "$HOME_VOLUME"
mut docker run --rm --user root --entrypoint sh -v "$HOME_VOLUME:/h" "$IMAGE" -c \
  '[ "$(stat -c %u /h)" = 1000 ] || chown -R 1000:1000 /h; chown 1000:1000 /h; chmod 755 /h'
if [ "$DRY" -eq 1 ]; then
  echo "+ docker run --rm --user root --entrypoint stat -v $HOME_VOLUME:/h $IMAGE -c %u /h    (must print 1000)"
else
  uid="$(docker run --rm --user root --entrypoint stat -v "$HOME_VOLUME:/h" "$IMAGE" -c %u /h)"
  [ "$uid" = 1000 ] || die "volume $HOME_VOLUME is owned by uid '$uid', not 1000: refusing before stopping anything"
  echo "volume owner uid: $uid"
fi

# ---- migrate the old writable-layer state (allowlist) ----
log "Layer state of $OLD (allowlist; never .npmrc .ssh .bashrc .bash_profile .gitconfig)"
MIGRATED=(); NOT_MIGRATED=()
if [ -z "$MIGRATE_REASON" ]; then
  echo "skipped: the home volume already has data (pass --migrate-layer to copy anyway)"
else
  echo "migrating because: $MIGRATE_REASON"
  for it in "${LAYER_ALLOW[@]}"; do
    if docker exec "$OLD" test -e "/home/node/$it" 2>/dev/null; then
      mutq docker cp "$OLD:/home/node/$it" "$NEW:/home/node/" || die "copy of $it from $OLD failed: nothing was stopped"
      MIGRATED+=("$it")
    fi
  done
  if [ "${#MIGRATED[@]}" -gt 0 ]; then
    paths=(); for it in "${MIGRATED[@]}"; do paths+=("/h/$it"); done
    mut docker run --rm --user root --entrypoint sh -v "$HOME_VOLUME:/h" "$IMAGE" -c 'chown -R 1000:1000 -- "$@"' sh "${paths[@]}" || die "chown of the migrated state failed: nothing was stopped"
    if [ "$DRY" -ne 1 ]; then
      bad="$(docker run --rm --user root --entrypoint sh -v "$HOME_VOLUME:/h" "$IMAGE" -c 'find "$@" ! -uid 1000 | head -3' sh "${paths[@]}")"
      [ -z "$bad" ] || die "migrated state is not owned by uid 1000 (e.g. $bad): nothing was stopped"
    fi
  fi
fi
for it in "${LAYER_NEVER[@]}"; do
  if docker exec "$OLD" test -e "/home/node/$it" 2>/dev/null; then NOT_MIGRATED+=("$it"); fi
done
echo "migrated:     ${MIGRATED[*]:-(none)}"
echo "NOT migrated by policy (still only in $OLD / $PREV): ${NOT_MIGRATED[*]:-(none present)}"
echo "anything else in the old layer is not copied either: review with  docker diff $OLD"

# ---- bridge check through the new image, same key mounts, same network ----
if [ "$SKIP_BRIDGE" -eq 1 ]; then
  warn "--skip-bridge-check: the broker was not pinged; host CLIs may not work after the switch"
else
  log "Bridge check: hostexec --ping from $IMAGE (key mounts and host network as in the live container)"
  PING=(docker run --rm --network host -v "$RX_KEY_SRC:/run/rx/rx-key:ro" -v "$RX_KNOWN_HOSTS_SRC:/run/rx/rx-known_hosts:ro")
  if [ -n "$RX_HOST" ]; then PING+=(-e "RX_HOST=$RX_HOST"); fi
  if [ -n "$RX_USER" ]; then PING+=(-e "RX_USER=$RX_USER"); fi
  if [ -n "$RX_PORT" ]; then PING+=(-e "RX_PORT=$RX_PORT"); fi
  PING+=(--entrypoint hostexec "$IMAGE" --ping)
  if [ "$DRY" -eq 1 ]; then printf '+ '; printf '%q ' "${PING[@]}"; echo
  else "${PING[@]}" || die "bridge check failed: the broker is unreachable from the new image (key, known_hosts, sshd, rxuser). The old container was NOT stopped. Fix it or pass --skip-bridge-check."; fi
fi

# ---- the switch: stop old THEN start new, never both ----
log "Live sessions check again, right before the stop"
busy_check "$OLD"
log "Stopping $OLD (30 s grace), renaming it to $PREV"
mut docker stop -t 30 "$OLD" || die "could not stop $OLD; nothing was renamed (check: docker ps -a)"
DOWN_WINDOW=1
if [ "$DRY" -ne 1 ] && [ "$(docker inspect -f '{{.State.Running}}' "$OLD")" = "true" ]; then DOWN_WINDOW=0; die "$OLD is still running: refusing to start the new container beside it"; fi
restore_policy_off "$OLD"     # a stopped -prev container must not come back by itself with the daemon

restore_old_or_report() { # reason: undo the renames and start the old container, or print the manual commands
  local reason="$1"
  echo "$reason: restoring $OLD" >&2
  if [ "$P_OLD_RENAMED" = 1 ]; then
    if mut docker rename "$PREV" "$OLD"; then P_OLD_RENAMED=0; else print_recovery "$reason; could not rename $PREV back to $OLD"; DOWN_WINDOW=0; exit 1; fi
  fi
  if ! start_old_safely "$OLD"; then print_recovery "$reason; could not start $OLD"; DOWN_WINDOW=0; exit 1; fi
  DOWN_WINDOW=0
  die "$reason; $OLD was restarted"
}
if mut docker rename "$OLD" "$PREV"; then P_OLD_RENAMED=1; else restore_old_or_report "rename of $OLD failed"; fi
if mut docker rename "$NEW" "$NAME"; then P_NEW_RENAMED=1; else restore_old_or_report "rename of $NEW failed"; fi
NEW_CREATED=0
log "Starting $NAME from $IMAGE"
HEALTHY=0
if mutq docker start "$NAME"; then if wait_health "$NAME"; then HEALTHY=1; fi; fi

auto_rollback() {
  mutq docker stop -t 10 "$NAME" || true
  mut docker rename "$NAME" "${NAME}-failed-${STAMP}" || return 1
  P_FAILED_RENAMED=1
  restore_policy_off "${NAME}-failed-${STAMP}"
  mut docker rename "$PREV" "$OLD" || return 1
  P_OLD_RENAMED=0
  start_old_safely "$OLD" || return 1
}
if [ "$HEALTHY" -ne 1 ]; then
  echo "--- last log lines of the new container ---" >&2
  docker logs --tail 40 "$NAME" >&2 || true
  log "Not healthy inside the $((HEALTH_TRIES * HEALTH_INTERVAL)) s window: automatic rollback to $OLD"
  if ! auto_rollback; then print_recovery "automatic rollback failed"; DOWN_WINDOW=0; exit 1; fi
  DOWN_WINDOW=0
  if wait_health "$OLD"; then
    die "rolled back to $OLD, which is healthy. The failed container is kept as ${NAME}-failed-${STAMP} (docker logs ${NAME}-failed-${STAMP}). Backup: $BACKUP_DIR"
  fi
  die "rolled back to $OLD but it is NOT healthy: the new release probably migrated auth.db. Run: $SELF_NAME rollback --accept-data-loss --backup $(q "$BACKUP_DIR")   (restores the backup into the volume and restarts the current container; loses data written since). Failed container: ${NAME}-failed-${STAMP}"
fi
DOWN_WINDOW=0

log "Healthy. $NAME now runs $IMAGE and is considered live (automatic rollback no longer applies)."
[ "$DRY" -eq 1 ] || echo "version in the container: $(docker exec "$NAME" node -p "require('/app/package.json').version")"
echo "previous container (stopped, restart policy off): $PREV    backup: $BACKUP_DIR"
echo "rollback later: $SELF_NAME rollback --accept-data-loss   (restores the backup, loses data written since)"
echo "KEEP $PREV for now: it holds the only copy of the state that was not migrated (see 'NOT migrated' above: .npmrc, .ssh,"
echo "  .bashrc and any other file in its writable layer). Review it with  docker diff $PREV  and remove it only after that."
