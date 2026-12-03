#!/usr/bin/env bash
# Install the RemoteCLI host broker (rx, rx-docker, rx-policy). Idempotent. Run as root on the host.
#   install-broker.sh [--dry-run] [--prefix DIR] [--user rxuser] [--policy-admin dev]
#                     [--project-dir DIR]... [--add-key ID --key-out DIR] [--no-reload]
#                     [--skip-validate] [--force-source]
# Without --skip-validate the install FAILS when visudo (or, on a real host, sshd) is missing, and it refuses
# a source dir that is group/other-writable unless --force-source.
# --prefix puts every path under DIR (for tests; no user creation, no sshd/systemd actions).
# project_dirs ships EMPTY: until you list directories, the broker refuses every cwd and every bind mount.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="" DRY=0 RXUSER="rxuser" ADMIN="dev" ADD_KEY="" KEY_OUT="" RELOAD=1 SKIP_VALIDATE=0 FORCE_SOURCE=0
PROJECT_DIRS=()

usage() { sed -n '2,6p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
die() { echo "install-broker: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --prefix) PREFIX="${2:?--prefix needs a directory}"; shift ;;
    --user) RXUSER="${2:?}"; shift ;;
    --policy-admin) ADMIN="${2:?}"; shift ;;
    --project-dir) PROJECT_DIRS+=("${2:?}"); shift ;;
    --add-key) ADD_KEY="${2:?}"; shift ;;
    --key-out) KEY_OUT="${2:?}"; shift ;;
    --no-reload) RELOAD=0 ;;
    --skip-validate) SKIP_VALIDATE=1 ;;
    --force-source) FORCE_SOURCE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
  shift
done

[[ "$RXUSER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "bad --user"
[[ "$ADMIN" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "bad --policy-admin"
[[ -z "$ADD_KEY" || "$ADD_KEY" =~ ^[A-Za-z0-9._-]{1,32}$ ]] || die "--add-key id must match [A-Za-z0-9._-]{1,32}"
[ -z "$ADD_KEY" ] || [ -n "$KEY_OUT" ] || die "--add-key needs --key-out DIR (outside every bindable path)"
for d in "${PROJECT_DIRS[@]+"${PROJECT_DIRS[@]}"}"; do
  [[ "$d" =~ ^/[^[:space:]\"\\]+$ ]] || die "bad --project-dir: $d"
  case "$d" in /|/u01|/etc*|/home*|/root*|/var|/usr*|/tmp) die "project dir too broad or forbidden: $d" ;; esac
done

ETC="$PREFIX/etc/remotecli"
LIBDIR="$PREFIX/usr/local/lib/remotecli-broker"
STATE="$PREFIX/var/lib/remotecli"
LOGDIR="$PREFIX/var/log/remotecli"
SBIN="$PREFIX/usr/local/sbin"
SSHD_D="$PREFIX/etc/ssh/sshd_config.d"
SUDOERS_D="$PREFIX/etc/sudoers.d"
LOGROTATE_D="$PREFIX/etc/logrotate.d"

IS_ROOT=0; [ "$(id -u)" -eq 0 ] && IS_ROOT=1
if [ "$DRY" -eq 0 ] && [ -z "$PREFIX" ] && [ "$IS_ROOT" -eq 0 ]; then die "run as root (or use --prefix / --dry-run)"; fi
REAL=0; [ -z "$PREFIX" ] && [ "$IS_ROOT" -eq 1 ] && REAL=1   # real host install: users, ownership, sshd, sudoers

say() { printf '%s\n' "$*"; }
run() { if [ "$DRY" -eq 1 ]; then printf '+ %s\n' "$*"; else "$@"; fi; }
own() { # own OWNER:GROUP PATH...   (only meaningful as root)
  local spec="$1"; shift
  [ "$IS_ROOT" -eq 1 ] && run chown "$spec" "$@" || true
}
mkd() { # mkd MODE OWNER:GROUP DIR
  run install -d -m "$1" "$3"; own "$2" "$3"
}
put() { # put MODE OWNER:GROUP FILE   (content on stdin)
  local mode="$1" owner="$2" file="$3" tmp
  if [ "$DRY" -eq 1 ]; then say "+ write $file (mode $mode)"; cat >/dev/null; return 0; fi
  tmp="$(mktemp "${file}.XXXXXX")"
  cat >"$tmp"; chmod "$mode" "$tmp"
  [ "$IS_ROOT" -eq 1 ] && chown "$owner" "$tmp"
  mv -f "$tmp" "$file"
}
render() { # render TEMPLATE -> stdout
  sed -e "s|@RXUSER@|$RXUSER|g" -e "s|@ETC@|${ETC#"$PREFIX"}|g" -e "s|@LIBDIR@|${LIBDIR#"$PREFIX"}|g" \
      -e "s|@LOGDIR@|${LOGDIR#"$PREFIX"}|g" -e "s|@POLICY_ADMIN@|$ADMIN|g" "$1"
}

# The code is installed root-owned; refuse to install from a tree somebody else could have edited.
loose="$(find "$SRC" \( -name tests -o -name __pycache__ -o -name .git \) -prune -o -perm /022 -print 2>/dev/null | head -5)"
if [ -n "$loose" ] && [ "$FORCE_SOURCE" -eq 0 ]; then
  die "source tree is group/other-writable (use --force-source to override):
$loose"
fi

command -v python3 >/dev/null 2>&1 || say "WARNING: python3 not found; the broker needs python3 >= 3.9 on the host"

# 1. user -------------------------------------------------------------------------------------------------
if [ "$REAL" -eq 1 ]; then
  if ! id "$RXUSER" >/dev/null 2>&1; then
    run useradd --system --shell /bin/sh --home-dir "$STATE/home" --no-create-home -c "RemoteCLI broker" "$RXUSER"
  fi
  run usermod -p '*' "$RXUSER"      # not locked ("!"), so key logins work; no password exists
  run gpasswd -d "$RXUSER" docker >/dev/null 2>&1 || true   # never in group docker
else
  say "(skipping user creation: prefix or non-root install)"
fi

# 2. directories --------------------------------------------------------------------------------------------
mkd 0755 root:root "$ETC"
mkd 0755 root:root "$ETC/policy.d"
mkd 0755 root:root "$LIBDIR"
mkd 0755 root:root "$STATE"
mkd 0700 root:root "$LOGDIR"
mkd 0700 root:root "$STATE/docker-config"       # empty: docker calls never see credentials
mkd 0700 root:root "$STATE/docker-home"         # HOME and cwd of the root-side script
mkd 0700 "$RXUSER:$RXUSER" "$STATE/home"
for t in gh glab wrangler; do mkd 0700 "$RXUSER:$RXUSER" "$STATE/home/$t"; done   # one HOME per tool
mkd 0700 "$RXUSER:$RXUSER" "$STATE/scratch"
mkd 0700 "$RXUSER:$RXUSER" "$STATE/rx"
mkd 0755 root:root "$SBIN"
mkd 0755 root:root "$SSHD_D"
mkd 0750 root:root "$SUDOERS_D" 2>/dev/null || true
mkd 0755 root:root "$LOGROTATE_D"

# 3. code: root-owned copies, never run from the repo --------------------------------------------------------
if [ "$DRY" -eq 1 ]; then
  say "+ install rx rx-docker rx-policy rxlib/ -> $LIBDIR (root:root, 0755/0644)"
else
  rm -rf "$LIBDIR/rxlib.new"
  cp -r "$SRC/rxlib" "$LIBDIR/rxlib.new"
  find "$LIBDIR/rxlib.new" -name __pycache__ -type d -prune -exec rm -rf {} +
  find "$LIBDIR/rxlib.new" -type d -exec chmod 0755 {} +
  find "$LIBDIR/rxlib.new" -type f -exec chmod 0644 {} +
  [ "$IS_ROOT" -eq 1 ] && chown -R root:root "$LIBDIR/rxlib.new"
  rm -rf "$LIBDIR/rxlib.old"
  [ -d "$LIBDIR/rxlib" ] && mv "$LIBDIR/rxlib" "$LIBDIR/rxlib.old"
  mv "$LIBDIR/rxlib.new" "$LIBDIR/rxlib"
  rm -rf "$LIBDIR/rxlib.old"
  for f in rx rx-docker rx-policy; do
    install -m 0755 "$SRC/$f" "$LIBDIR/$f"
    [ "$IS_ROOT" -eq 1 ] && chown root:root "$LIBDIR/$f"
  done
fi
put 0755 root:root "$SBIN/rx-policy" <<WRAP
#!/bin/sh
# Dev-only: change broker policy. See: rx-policy --help
exec sudo /usr/bin/python3 -I -S ${LIBDIR#"$PREFIX"}/rx-policy "\$@"
WRAP

# 4. config and policy (never overwritten) ------------------------------------------------------------------
if [ -e "$ETC/broker.json" ]; then
  say "keeping existing $ETC/broker.json"
  [ "${#PROJECT_DIRS[@]}" -eq 0 ] || say "WARNING: --project-dir ignored; edit project_dirs in $ETC/broker.json"
else
  dirs=""
  for d in "${PROJECT_DIRS[@]+"${PROJECT_DIRS[@]}"}"; do dirs="${dirs:+$dirs, }\"$d\""; done
  put 0644 root:root "$ETC/broker.json" <<CFG
{
  "project_dirs": [${dirs}],
  "policy_dir": "${ETC#"$PREFIX"}/policy.d",
  "audit_file": "${LOGDIR#"$PREFIX"}/rx-audit.jsonl",
  "rate_state_file": "${STATE#"$PREFIX"}/rx/rate.json",
  "home_dir": "${STATE#"$PREFIX"}/home",
  "docker_home_dir": "${STATE#"$PREFIX"}/docker-home",
  "scratch_dir": "${STATE#"$PREFIX"}/scratch",
  "docker_config_dir": "${STATE#"$PREFIX"}/docker-config",
  "authorized_keys_file": "${ETC#"$PREFIX"}/authorized_keys.rx",
  "rx_docker_command": ["sudo", "-n", "/usr/bin/python3", "-I", "-S", "${LIBDIR#"$PREFIX"}/rx-docker"],
  "audit_command": ["sudo", "-n", "/usr/bin/python3", "-I", "-S", "${LIBDIR#"$PREFIX"}/rx-docker", "--audit"]
}
CFG
  [ "${#PROJECT_DIRS[@]}" -gt 0 ] || say "NOTE: project_dirs is empty: every cwd and docker bind mount is refused until you list project directories in $ETC/broker.json"
fi
if [ ! -e "$ETC/policy.d/00-default.json" ]; then
  put 0644 root:root "$ETC/policy.d/00-default.json" < "$SRC/policy.default.json"
else
  say "keeping existing $ETC/policy.d/00-default.json"
fi
[ -e "$ETC/authorized_keys.rx" ] || put 0644 root:root "$ETC/authorized_keys.rx" </dev/null

# 5. sshd ---------------------------------------------------------------------------------------------------
SSHD_CONF="$SSHD_D/50-remotecli-rx.conf"
if [ "$REAL" -eq 1 ] && ! grep -Eqs '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/' /etc/ssh/sshd_config; then
  say "WARNING: /etc/ssh/sshd_config does not Include sshd_config.d/*.conf; add that line or paste $SSHD_CONF into it"
fi
render "$SRC/sshd-rx.conf.in" | put 0644 root:root "$SSHD_CONF"
if [ "$REAL" -eq 1 ] && [ "$DRY" -eq 0 ]; then
  if command -v sshd >/dev/null 2>&1; then
    sshd -t || { rm -f "$SSHD_CONF"; die "sshd -t rejected the new configuration; $SSHD_CONF removed"; }
  elif [ "$SKIP_VALIDATE" -eq 0 ]; then
    rm -f "$SSHD_CONF"; die "sshd not found, cannot validate the sshd snippet (use --skip-validate to install anyway)"
  fi
  [ "$RELOAD" -eq 0 ] || systemctl reload sshd 2>/dev/null || systemctl reload ssh 2>/dev/null || say "WARNING: could not reload sshd; reload it yourself"
fi

# 6. sudoers: validated before it goes live -----------------------------------------------------------------
install_sudoers() { # install_sudoers TEMPLATE NAME
  local tmp dest="$SUDOERS_D/$2"
  if [ "$DRY" -eq 1 ]; then say "+ install sudoers $dest (validated with visudo -cf)"; return 0; fi
  tmp="$(mktemp)"
  render "$1" >"$tmp"
  if command -v visudo >/dev/null 2>&1; then
    visudo -cf "$tmp" >/dev/null || { rm -f "$tmp"; die "visudo rejected $2"; }
  elif [ "$SKIP_VALIDATE" -eq 0 ]; then
    rm -f "$tmp"; die "visudo not found, cannot validate $2 (use --skip-validate to install anyway)"
  fi
  install -m 0440 "$tmp" "$dest"; rm -f "$tmp"
  [ "$IS_ROOT" -eq 1 ] && chown root:root "$dest" || true
}
install_sudoers "$SRC/sudoers-rx.in" remotecli-rx
install_sudoers "$SRC/sudoers-rx-policy.in" remotecli-rx-policy

# 7. logrotate ----------------------------------------------------------------------------------------------
render "$SRC/logrotate-rx.in" | put 0644 root:root "$LOGROTATE_D/remotecli-rx"

# 8. optional: a key pair for one client --------------------------------------------------------------------
if [ -n "$ADD_KEY" ]; then
  command -v ssh-keygen >/dev/null 2>&1 || die "ssh-keygen not found"
  case "$KEY_OUT" in /home/*|/u01|/u01/*) say "WARNING: $KEY_OUT may be reachable from bind mounts; keep the key dir out of every allowlist" ;; esac
  if [ -e "$KEY_OUT/$ADD_KEY" ]; then
    say "key $ADD_KEY already exists in $KEY_OUT (not regenerated)"
  else
    mkd 0700 root:root "$KEY_OUT"
    run ssh-keygen -q -t ed25519 -N '' -C "$ADD_KEY" -f "$KEY_OUT/$ADD_KEY"
    if [ "$DRY" -eq 0 ]; then
      { printf 'restrict,from="127.0.0.1" '; cat "$KEY_OUT/$ADD_KEY.pub"; } >>"$ETC/authorized_keys.rx"
      if [ -r /etc/ssh/ssh_host_ed25519_key.pub ]; then
        { printf '127.0.0.1 '; cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub; } >"$KEY_OUT/known_hosts"
      else
        say "WARNING: no ed25519 host key: create $KEY_OUT/known_hosts yourself (ssh-keyscan)"
      fi
    fi
    say "key written to $KEY_OUT/$ADD_KEY ; the client needs it plus $KEY_OUT/known_hosts (pinned host key)"
  fi
fi

if [ "$DRY" -eq 0 ] && command -v sha256sum >/dev/null 2>&1; then
  say "installed files (sha256):"
  (cd "$LIBDIR" && find rx rx-docker rx-policy rxlib -type f | sort | xargs sha256sum)
fi
say "done. Next: set project_dirs in ${ETC#"$PREFIX"}/broker.json, check: sudo -l -U $RXUSER ; ssh -i KEY $RXUSER@127.0.0.1 < ping.json"
