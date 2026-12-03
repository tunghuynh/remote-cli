#!/bin/bash
# =============================================================================
# build-image.sh - build the slim image remotecli:VERSION from the PUBLISHED npm package (no git checkout, no source
# build) and smoke-test it. Never touches the live container, its volumes or its data.
#
#   ./build-image.sh VERSION [--claude-code-version X.Y.Z] [--skip-smoke] [--no-latest] [--prune] [--dry-run]
#                    [--no-verify] [--sha-file F] [--docker FILE] [--help]
#
# Settings change ONLY by flags, never by environment variables (an agent-controlled env must not move a trust root).
# TEST-ONLY flags: --trusted-uid N, --df FILE. The trust rules are the same as deploy-container.sh: this script, the
# sha256 file, the image files and all their parent directories must be root-owned and not group/other-writable
# (--no-verify only for development). Run it with a clean environment (sudo, or env -i).
# --claude-code-version pins @anthropic-ai/claude-code (exact). Without it the version is read from `claude --version`
# in the live container; if neither works the build refuses (an unpinned install makes builds irreproducible).
# --prune additionally runs `docker image prune -f` and `docker builder prune -f` when disk is low: both are HOST-WIDE
# (they remove every dangling image and all unused build cache, also other projects'), so they are opt-in.
#
# Run by `dev` on the host from the protected copy (install-deploy.sh), like deploy-container.sh: it verifies its own
# sha256 and the image files (Dockerfile, hostexec, PATH-matrix-check.sh) against /etc/remotecli/deploy.sha256.
# VERSION is the exact published version, e.g. 1.3.3 (npm verifies the package integrity while installing).
#
# Disk: a host at ~98% use is the normal case here. The build refuses below MIN_FREE_GB (default 3 GB) on the docker
# root: the unpacked package is over 1.4 GB of node_modules, the layer is kept next to the npm download, and the build
# cache grows on top; 3 GB leaves headroom (the old 7 GB figure was for the source build). A watchdog stops the build when
# free space falls under ABORT_BELOW_MB. Free space and image size are printed.
# =============================================================================
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
set -euo pipefail
umask 077
unset CDPATH

# Plain assignments: the environment is deliberately NOT consulted.
IMAGE_REPO=remotecli
MIN_FREE_GB=3
ABORT_BELOW_MB=512
DEPLOY_SHA256=/etc/remotecli/deploy.sha256
WORK_ROOT=/var/tmp                         # smoke-test scratch (auth.db copy): never inside the workspace
LIVE_DATA_DIR=/home/node/.remotecli
DOCKER_BIN=""
DF=/usr/bin/df
TRUSTED_UIDS=(0)
CLAUDE_CODE_VERSION=""
PRUNE=0

SELF="$(readlink -f "${BASH_SOURCE[0]}")"
SELF_NAME="$(basename "$SELF")"
SELF_DIR="$(dirname "$SELF")"
# Installed layout has image/ next to the script; in the repo the Dockerfile sits beside the script.
if [ -d "$SELF_DIR/image" ]; then CTX="$SELF_DIR/image"; PREFIX_REL="image/"; else CTX="$SELF_DIR"; PREFIX_REL=""; fi

VERSION=""; SKIP_SMOKE=0; TAG_LATEST=1; DRY=0; NO_VERIFY=0; LIVE=""; LIVE_TMP=""
log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^# ====/p' "$SELF" | sed '$d' | sed 's/^# \{0,1\}//'; }
mut() { if [ "$DRY" -eq 1 ]; then printf '+ '; printf '%q ' "$@"; echo; else "$@"; fi; }

need_arg() { [ "$2" -ge 2 ] || { echo "$1 needs a value" >&2; exit 2; }; }
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --skip-smoke) SKIP_SMOKE=1 ;;
    --no-latest) TAG_LATEST=0 ;;
    --prune) PRUNE=1 ;;
    --dry-run) DRY=1 ;;
    --no-verify) NO_VERIFY=1 ;;
    --claude-code-version) need_arg "$1" $#; CLAUDE_CODE_VERSION="$2"; shift ;;
    --sha-file) need_arg "$1" $#; DEPLOY_SHA256="$2"; shift ;;
    --docker) need_arg "$1" $#; DOCKER_BIN="$2"; shift ;;
    --df) need_arg "$1" $#; DF="$2"; shift ;;
    --min-free-gb) need_arg "$1" $#; MIN_FREE_GB="$2"; shift ;;
    --trusted-uid) need_arg "$1" $#; TRUSTED_UIDS+=("$2"); echo "WARNING: --trusted-uid $2 is TEST-ONLY" >&2; shift ;;
    -*) echo "unknown argument: $1" >&2; exit 2 ;;
    *) if [ -z "$VERSION" ]; then VERSION="$1"; else echo "unexpected argument: $1" >&2; exit 2; fi ;;
  esac
  shift
done
[ -n "$VERSION" ] || { echo "usage: $SELF_NAME VERSION [--claude-code-version X.Y.Z] [--skip-smoke] [--no-latest] [--prune] [--dry-run] [--no-verify]" >&2; exit 2; }
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || die "VERSION must look like 1.3.3 or 1.3.3-beta, got: $VERSION"
IMAGE="$IMAGE_REPO:$VERSION"

# ------------------------------ trust guard -----------------------------------
trusted_owner() { local t; for t in "${TRUSTED_UIDS[@]}"; do [ "$1" = "$t" ] && return 0; done; return 1; }
check_trusted_path() { # path; checks it and every ancestor directory
  local p d owner mode m
  p="$(readlink -f "$1")" || die "cannot resolve $1"
  d="$p"
  while :; do
    read -r owner mode < <(stat -c '%u %a' "$d")
    trusted_owner "$owner" || die "$d is owned by uid $owner, not root: refusing (run the protected copy installed by install-deploy.sh, or --no-verify for development)"
    m=$((8#$mode))
    if [ $((m & 8#022)) -ne 0 ]; then
      if [ "$d" != "$p" ] && [ "$d" != "$(dirname "$p")" ] && [ $((m & 8#1000)) -ne 0 ]; then :; else
        die "$d is group/other-writable (mode $mode): refusing (run the protected copy, or --no-verify for development)"
      fi
    fi
    [ "$d" = / ] && break
    d="$(dirname "$d")"
  done
}
verify_files() {
  if [ "$NO_VERIFY" -eq 1 ]; then echo "WARNING: --no-verify: ownership and checksums not checked (development only)" >&2; return 0; fi
  [ -r "$DEPLOY_SHA256" ] || die "$DEPLOY_SHA256 is missing or unreadable: run install-deploy.sh as root, or pass --no-verify for development"
  check_trusted_path "$DEPLOY_SHA256"
  local f want have
  for f in "$SELF_NAME:$SELF" "${PREFIX_REL}Dockerfile:$CTX/Dockerfile" "${PREFIX_REL}hostexec:$CTX/hostexec" "${PREFIX_REL}PATH-matrix-check.sh:$CTX/PATH-matrix-check.sh"; do
    check_trusted_path "${f#*:}"
    want="$(awk -v n="${f%%:*}" '$2 == n { print $1 }' "$DEPLOY_SHA256" | head -1)"
    [ -n "$want" ] || die "no checksum for ${f%%:*} in $DEPLOY_SHA256"
    have="$(sha256sum "${f#*:}" | cut -d' ' -f1)"
    [ "$want" = "$have" ] || die "checksum mismatch for ${f%%:*}: refusing to build from an edited copy"
  done
}
verify_files
for f in Dockerfile hostexec PATH-matrix-check.sh; do [ -f "$CTX/$f" ] || die "$CTX/$f is missing"; done

# ---------------------------------- docker ------------------------------------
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
docker info >/dev/null 2>&1 || die "cannot talk to the docker daemon"
DOCKER_ROOT="$(docker info -f '{{.DockerRootDir}}')"
free_mb() { "$DF" --output=avail -BM "$DOCKER_ROOT" | tail -1 | tr -dc '0-9'; }
START_FREE="$(free_mb)"
log "Free space on $DOCKER_ROOT: ${START_FREE} MB (minimum ${MIN_FREE_GB} GB)"
if [ "$START_FREE" -lt $((MIN_FREE_GB * 1024)) ]; then
  if [ "$PRUNE" -eq 1 ]; then
    log "Under ${MIN_FREE_GB} GB: --prune given, pruning dangling images and unused build cache (HOST-WIDE, not only this project)"
    mut docker image prune -f || true
    mut docker builder prune -f || true
  else
    log "Under ${MIN_FREE_GB} GB: nothing is pruned automatically (docker prune is host-wide; pass --prune to allow it)"
  fi
  if [ "$DRY" -ne 1 ]; then
    log "Free space now: $(free_mb) MB"
    [ "$(free_mb)" -ge $((MIN_FREE_GB * 1024)) ] || die "still under ${MIN_FREE_GB} GB free on $DOCKER_ROOT; free some space and run again (never remove the node base image)"
  else
    die "dry-run: only $START_FREE MB free, a real run would stop here (needs ${MIN_FREE_GB} GB)"
  fi
fi

# ---------------------------------- build -------------------------------------
# Claude Code is pinned: flag, else the version the live container runs today.
if [ -z "$CLAUDE_CODE_VERSION" ]; then
  for c in remotecli cloudcli-remote; do
    if docker inspect --type container "$c" >/dev/null 2>&1; then
      CLAUDE_CODE_VERSION="$(docker exec "$c" claude --version 2>/dev/null | grep -o -E '^[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.-]*' | head -1 || true)"
      [ -z "$CLAUDE_CODE_VERSION" ] || echo "claude-code version taken from the live container $c: $CLAUDE_CODE_VERSION"
      break
    fi
  done
fi
[[ "$CLAUDE_CODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]] || die "pass --claude-code-version X.Y.Z (exact; it could not be read from the live container)"
BUILD=(docker build -f "$CTX/Dockerfile" -t "$IMAGE" --build-arg "REMOTECLI_VERSION=$VERSION" --build-arg "CLAUDE_CODE_VERSION=$CLAUDE_CODE_VERSION" "$CTX")
log "Building $IMAGE from npm @tunghuynh/remotecli@$VERSION"
if [ "$DRY" -eq 1 ]; then
  printf '+ '; printf '%q ' "${BUILD[@]}"; echo
else
  WATCHDOG_PID=""; WORK=""; SMOKE_NAME="${IMAGE_REPO}-smoke-$$"
  cleanup() {
    [ -n "$WATCHDOG_PID" ] && kill "$WATCHDOG_PID" 2>/dev/null || true
    docker rm -f "$SMOKE_NAME" >/dev/null 2>&1 || true
    [ -n "$LIVE_TMP" ] && docker exec "${LIVE:-none}" rm -f "$LIVE_TMP" >/dev/null 2>&1 || true
    [ -n "$WORK" ] && rm -rf "$WORK" || true
  }
  LIVE_TMP=""; LIVE=""
  trap cleanup EXIT
  "${BUILD[@]}" &
  BUILD_PID=$!
  ( while kill -0 "$BUILD_PID" 2>/dev/null; do
      if [ "$(free_mb)" -lt "$ABORT_BELOW_MB" ]; then echo "ERROR: under ${ABORT_BELOW_MB} MB free, stopping the build" >&2; kill "$BUILD_PID" 2>/dev/null || true; break; fi
      sleep 10
    done ) &
  WATCHDOG_PID=$!
  STATUS=0; wait "$BUILD_PID" || STATUS=$?
  kill "$WATCHDOG_PID" 2>/dev/null || true; WATCHDOG_PID=""
  if [ "$PRUNE" -eq 1 ]; then log "Removing build cache (--prune, host-wide)"; docker builder prune -f >/dev/null || true; fi
  [ "$STATUS" -eq 0 ] || die "docker build failed (exit $STATUS)"

  END_FREE="$(free_mb)"
  SIZE_MB=$(( $(docker image inspect -f '{{.Size}}' "$IMAGE") / 1024 / 1024 ))
  log "Built $IMAGE: image size ${SIZE_MB} MB, free space ${START_FREE} MB -> ${END_FREE} MB (build used about $((START_FREE - END_FREE)) MB)"

  # ---- image self-checks: version, shims, native module, loopback default ----
  IMG_VER="$(docker run --rm --network none --entrypoint node "$IMAGE" -p "require('/app/package.json').version")"
  [ "$IMG_VER" = "$VERSION" ] || die "the image holds version $IMG_VER, expected $VERSION"
  docker run --rm --network none --entrypoint path-matrix-check "$IMAGE" || die "shims are not first in PATH inside the image"
  docker run --rm --network none --entrypoint node "$IMAGE" -e "import('node-pty').then(()=>console.log('node-pty loads')).catch(e=>{console.error(e);process.exit(1)})" \
    || die "node-pty does not load (no prebuild for this platform?)"
  [ "$(docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$IMAGE" | sed -n 's/^HOST=//p')" = "127.0.0.1" ] || die "the image does not default to HOST=127.0.0.1"

  # ---- smoke: a VACUUM INTO copy of the live auth.db, no network ----
  if [ "$SKIP_SMOKE" -eq 1 ]; then
    log "Smoke test skipped"
  else
    for c in remotecli cloudcli-remote; do if docker inspect --type container "$c" >/dev/null 2>&1; then LIVE="$c"; break; fi; done
    [ -n "$LIVE" ] || die "no live container to copy auth.db from (use --skip-smoke)"
    log "Smoke test on a copy of the live auth.db ($LIVE)"
    WORK="$(umask 077; mktemp -d "$WORK_ROOT/build-image.XXXXXX")"
    mkdir "$WORK/smoke"; chmod 777 "$WORK/smoke"    # uid 1000 in the container writes here; WORK itself is 700
    LIVE_TMP=/tmp/smoke-auth.db
    docker exec -w /app "$LIVE" node -e "
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync('$LIVE_DATA_DIR/auth.db', { readOnly: true });
      db.exec(\"VACUUM INTO '$LIVE_TMP'\"); db.close();" || die "could not copy auth.db out of $LIVE"
    docker cp "$LIVE:$LIVE_TMP" "$WORK/smoke/auth.db"
    docker exec "$LIVE" rm -f "$LIVE_TMP"; LIVE_TMP=""
    chmod 666 "$WORK/smoke/auth.db"
    ( umask 077; docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$LIVE" \
        | grep -E '^(REMOTECLI_MASTER_KEY|CLOUDCLI_REMOTE_MASTER_KEY)=' > "$WORK/smoke.env" || true )
    docker run -d --name "$SMOKE_NAME" --network none --init --env-file "$WORK/smoke.env" \
      -e DATABASE_PATH=/smoke/auth.db -v "$WORK/smoke:/smoke" "$IMAGE" >/dev/null
    rm -f "$WORK/smoke.env"
    HEALTHY=0
    for _ in $(seq 1 60); do
      if docker exec "$SMOKE_NAME" node -e "fetch('http://127.0.0.1:3001/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then HEALTHY=1; break; fi
      [ "$(docker inspect -f '{{.State.Running}}' "$SMOKE_NAME")" = "true" ] || break
      sleep 2
    done
    if [ "$HEALTHY" -ne 1 ]; then docker logs --tail 60 "$SMOKE_NAME" >&2 || true; die "smoke test failed: /health did not answer"; fi
    log "Smoke test passed: the server started on the migrated copy and /health answers"
    docker rm -f "$SMOKE_NAME" >/dev/null
  fi
fi

# ----------------------------------- tags -------------------------------------
if [ "$TAG_LATEST" -eq 1 ]; then
  mut docker tag "$IMAGE" "$IMAGE_REPO:latest"
fi
log "Done. Image: $IMAGE. The live container is untouched. Deploy with deploy-container.sh $VERSION (--dry-run first)."
