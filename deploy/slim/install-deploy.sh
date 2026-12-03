#!/bin/bash
# =============================================================================
# install-deploy.sh - copy the deploy scripts and the image build files to a protected location and record their
# sha256 in a root-held file, so a copy edited later (by an agent that can write the repo) is refused.
#
#   sudo ./install-deploy.sh [--prefix /opt/remotecli/deploy] [--sha-file /etc/remotecli/deploy.sha256] [--dry-run] [--force-source]
#
# Layout under the prefix (root-owned, mode 755; the prefix must NOT be under /u01 or /home):
#   deploy-container.sh  build-image.sh  install-deploy.sh  image/{Dockerfile,hostexec,PATH-matrix-check.sh}
# The sha256 of every source file is printed before anything is installed. Neither the prefix nor the sha file may be
# under /u01 or /home, and the source directory must not be group/other-writable (an agent could swap files between your
# review and the copy) unless --force-source.
# REVIEW the repo files before installing: this is the step that turns repo content into something dev runs.
# With --prefix (testing) it does not need root and does not chown.
# =============================================================================
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
set -euo pipefail
unset CDPATH
SRC="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
PREFIX=/opt/remotecli/deploy; SHA_FILE=/etc/remotecli/deploy.sha256; DRY=0; TEST=0; FORCE_SOURCE=0
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) sed -n '2,/^# ====/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    --prefix) shift; PREFIX="${1:?--prefix needs a directory}"; TEST=1 ;;
    --sha-file) shift; SHA_FILE="${1:?--sha-file needs a path}" ;;
    --dry-run) DRY=1 ;;
    --force-source) FORCE_SOURCE=1 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
PREFIX="$(realpath -m "$PREFIX")"; SHA_FILE="$(realpath -m "$SHA_FILE")"
case "$PREFIX" in /u01|/u01/*|/home|/home/*) die "prefix $PREFIX is under /u01 or /home: those are agent-reachable. Use a root-owned path such as /opt/remotecli/deploy." ;; esac
case "$SHA_FILE" in /u01|/u01/*|/home|/home/*) die "sha file $SHA_FILE is under /u01 or /home: those are agent-reachable. Use /etc/remotecli/deploy.sha256." ;; esac
src_mode="$(stat -c %a "$SRC")"
if [ $((8#$src_mode & 8#022)) -ne 0 ] && [ "$FORCE_SOURCE" -ne 1 ]; then
  die "source directory $SRC is group/other-writable (mode $src_mode): the files could change between review and copy. Copy it to a private directory and run from there, or pass --force-source."
fi
case "$PREFIX/" in "$SRC"/*) die "prefix $PREFIX is inside the source tree" ;; esac
if [ "$TEST" -eq 0 ] && [ "$(id -u)" -ne 0 ] && [ "$DRY" -ne 1 ]; then die "run as root (sudo), or pass --prefix for a test install"; fi

run() { if [ "$DRY" -eq 1 ]; then printf '+ '; printf '%q ' "$@"; echo; else "$@"; fi; }
OWN=(); [ "$TEST" -eq 0 ] && OWN=(-o root -g root)
for f in deploy-container.sh build-image.sh install-deploy.sh image/Dockerfile image/hostexec image/PATH-matrix-check.sh; do
  s="$SRC/${f#image/}"; [ -f "$s" ] || die "missing source file $s"
done
echo "sha256 of the files about to be installed (compare with what you reviewed):"
for f in deploy-container.sh build-image.sh install-deploy.sh Dockerfile hostexec PATH-matrix-check.sh; do sha256sum "$SRC/$f"; done
run install -d "${OWN[@]}" -m 755 "$PREFIX" "$PREFIX/image"
for f in deploy-container.sh build-image.sh install-deploy.sh; do run install "${OWN[@]}" -m 755 "$SRC/$f" "$PREFIX/$f"; done
run install "${OWN[@]}" -m 644 "$SRC/Dockerfile" "$PREFIX/image/Dockerfile"
run install "${OWN[@]}" -m 755 "$SRC/hostexec" "$PREFIX/image/hostexec"
run install "${OWN[@]}" -m 755 "$SRC/PATH-matrix-check.sh" "$PREFIX/image/PATH-matrix-check.sh"
if [ "$DRY" -eq 1 ]; then
  echo "+ (write sha256 of the installed files, relative names, to $SHA_FILE; root:root 644)"
else
  install -d "${OWN[@]}" -m 755 "$(dirname "$SHA_FILE")"
  tmp="$(mktemp "$(dirname "$SHA_FILE")/.sha.XXXXXX")"
  ( cd "$PREFIX" && sha256sum deploy-container.sh build-image.sh install-deploy.sh image/Dockerfile image/hostexec image/PATH-matrix-check.sh ) > "$tmp"
  [ "$TEST" -eq 0 ] && chown root:root "$tmp"
  chmod 644 "$tmp"; mv -f "$tmp" "$SHA_FILE"
  echo "installed into $PREFIX; checksums in $SHA_FILE"
fi
