"""rx-policy: allow | deny | list | revoke | edit. Run by the policy admin through sudo (root)."""
from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import fcntl
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
from typing import Any, Callable, Dict, Iterator, List, Optional

from . import audit as auditmod
from . import config as configmod
from . import policy as pol
from .errors import ConfigError, PolicyError
from .jsonio import StrictJSONError, strict_loads

DYNAMIC = "50-dynamic.json"
TTL_RE = re.compile(r"^([0-9]{1,6})([smhd])\Z")
TTL_UNITS = {"s": 1, "m": 60, "h": 3600, "d": 86400}
MAX_TTL = 30 * 86400


class CliError(Exception):
    pass


def parse_ttl(value: str) -> dt.timedelta:
    m = TTL_RE.match(value)
    if not m:
        raise CliError("--ttl must look like 30s, 10m, 2h or 1d")
    secs = int(m.group(1)) * TTL_UNITS[m.group(2)]
    if secs <= 0 or secs > MAX_TTL:
        raise CliError("--ttl must be between 1s and 30d")
    return dt.timedelta(seconds=secs)


@contextlib.contextmanager
def locked(policy_dir: str) -> Iterator[None]:
    fd = os.open(os.path.join(policy_dir, ".lock"), os.O_RDWR | os.O_CREAT | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def read_dynamic(policy_dir: str, owner_uids: List[int]) -> List[Dict[str, Any]]:
    path = os.path.join(policy_dir, DYNAMIC)
    if not os.path.lexists(path):
        return []
    return pol.load_docs(policy_dir, owner_uids).get(DYNAMIC, [])


def write_dynamic(policy_dir: str, owner_uids: List[int], rules: List[Dict[str, Any]]) -> None:
    """Validate (including id clashes with the other files) and replace the dynamic file atomically."""
    pol.validate_doc({"version": 1, "rules": rules})
    others = pol.load_docs(policy_dir, owner_uids)
    taken = {r["id"] for n, rs in others.items() if n != DYNAMIC for r in rs}
    for r in rules:
        if r["id"] in taken:
            raise PolicyError("rule id %s already exists in another policy file" % r["id"])
    body = (json.dumps({"version": 1, "rules": rules}, indent=2, sort_keys=True) + "\n").encode("utf-8")
    fd, tmp = tempfile.mkstemp(prefix=".dyn-", suffix=".tmp", dir=policy_dir)
    try:
        with os.fdopen(fd, "wb") as fh:
            os.fchmod(fh.fileno(), 0o644)
            fh.write(body)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, os.path.join(policy_dir, DYNAMIC))
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    dfd = os.open(policy_dir, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def _prune(rules: List[Dict[str, Any]], now: dt.datetime) -> List[Dict[str, Any]]:
    return [r for r in rules if "expires_at" not in r or pol.parse_ts(r["expires_at"]) > now]


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="rx-policy", description="Manage the RemoteCLI broker policy (dev only).")
    p.add_argument("--config", help="broker config path (default /etc/remotecli/broker.json)")
    sub = p.add_subparsers(dest="action", required=True)
    for name in ("allow", "deny"):
        s = sub.add_parser(name, help="%s a command pattern; put tokens that start with '-' after --" % name)
        s.add_argument("command", choices=pol.COMMANDS)
        s.add_argument("tokens", nargs="*", help="argv glob tokens (prefix match unless --exact)")
        s.add_argument("--ttl", help="expire after e.g. 10m, 2h, 1d")
        s.add_argument("--exact", action="store_true", help="match the whole argv, not a prefix")
        s.add_argument("--any", action="append", default=[], help="glob that must match some token")
        s.add_argument("--comment", default="")
        s.add_argument("--id")
    sub.add_parser("list", help="show every rule")
    r = sub.add_parser("revoke", help="remove a dynamic rule now")
    r.add_argument("id")
    sub.add_parser("edit", help="edit the dynamic rules file in $EDITOR")
    return p


def main(argv: Optional[List[str]] = None, environ: Optional[Dict[str, str]] = None,
         stdout: Any = None, stderr: Any = None, now: Optional[dt.datetime] = None,
         editor: Optional[Callable[[List[str]], int]] = None, audit_run: Optional[Callable[..., Any]] = None) -> int:
    environ = dict(os.environ) if environ is None else environ
    out = stdout or sys.stdout
    err = stderr or sys.stderr
    argv = list(sys.argv[1:] if argv is None else argv)
    tail: List[str] = []
    if "--" in argv:                  # tokens after -- are glob tokens even if they start with '-'
        cut = argv.index("--")
        argv, tail = argv[:cut], argv[cut + 1:]
    try:
        args = build_parser().parse_args(argv)
        if tail:
            if args.action not in ("allow", "deny"):
                raise CliError("-- is only valid for allow and deny")
            args.tokens = list(args.tokens) + tail
    except SystemExit as exc:          # argparse usage errors and --help
        return exc.code if isinstance(exc.code, int) else 2
    except CliError as exc:
        err.write("rx-policy: %s\n" % exc)
        return 2
    when = now or pol.utcnow()
    try:
        if args.config and os.geteuid() == 0:
            raise CliError("--config is not accepted when running as root")
        cfg = configmod.load(args.config or configmod.config_path(environ))
        if os.geteuid() == 0 and environ.get("SUDO_USER") not in cfg.policy_admins:
            raise CliError("only %s may change policy" % ", ".join(cfg.policy_admins))
        actor = environ.get("SUDO_USER") or environ.get("USER") or "unknown"
        pdir, uids = cfg.policy_dir, cfg.policy_owner_uids
        audit = auditmod.Audit(cfg, audit_run or subprocess.run)

        def log(action: str, **extra: Any) -> None:
            for w in audit.write(dict(extra, ts=pol.fmt_ts(when), kind="policy", action=action, actor=actor)):
                err.write("rx-policy: warning: %s\n" % w)

        if args.action == "list":
            docs = pol.load_docs(pdir, uids)
            out.write("%-14s %-6s %-9s %-22s %s\n" % ("ID", "EFFECT", "COMMAND", "EXPIRES", "ARGV  [file]"))
            for name, rules in docs.items():
                for r in rules:
                    exp = r.get("expires_at", "-")
                    stale = " (expired)" if exp != "-" and pol.parse_ts(exp) <= when else ""
                    desc = " ".join(r.get("argv", [])) + (" [exact]" if r.get("exact") else "") + \
                        ("".join(" any:%s" % g for g in r.get("any", [])))
                    out.write("%-14s %-6s %-9s %-22s %s  [%s]%s\n" % (r["id"], r["effect"], r["command"], exp, desc or "*", name, stale))
            return 0
        with locked(pdir):
            if args.action in ("allow", "deny"):
                rule: Dict[str, Any] = {"id": args.id or "r-" + secrets.token_hex(4), "effect": args.action,
                                        "command": args.command, "argv": args.tokens,
                                        "created_at": pol.fmt_ts(when), "created_by": actor[:200]}
                if args.exact:
                    rule["exact"] = True
                if args.any:
                    rule["any"] = args.any
                if args.comment:
                    rule["comment"] = args.comment[:200]
                if args.ttl:
                    rule["expires_at"] = pol.fmt_ts(when + parse_ttl(args.ttl))
                pol.validate_rule(rule)
                rules = _prune(read_dynamic(pdir, uids), when) + [rule]
                write_dynamic(pdir, uids, rules)
                log("add", rule=rule)
                out.write("%s %s\n" % (rule["id"], rule.get("expires_at", "(no expiry)")))
            elif args.action == "revoke":
                rules = read_dynamic(pdir, uids)
                kept = [r for r in rules if r["id"] != args.id]
                if len(kept) == len(rules):
                    others = pol.load_docs(pdir, uids)
                    home = next((n for n, rs in others.items() if any(r["id"] == args.id for r in rs)), None)
                    raise CliError("rule %s is defined in %s: edit that file as root" % (args.id, home)
                                   if home else "no rule with id %s" % args.id)
                write_dynamic(pdir, uids, _prune(kept, when))
                log("revoke", rule_id=args.id)
                out.write("revoked %s\n" % args.id)
            elif args.action == "edit":
                _edit(pdir, uids, environ, editor, out)
                log("edit")
    except (CliError, PolicyError, ConfigError, StrictJSONError) as exc:
        err.write("rx-policy: %s\n" % exc)
        return 2
    except OSError as exc:
        err.write("rx-policy: %s\n" % exc)
        return 1
    return 0


def _edit(pdir: str, uids: List[int], environ: Dict[str, str], editor: Optional[Callable[[List[str]], int]],
          out: Any) -> None:
    current = read_dynamic(pdir, uids)
    fd, tmp = tempfile.mkstemp(prefix="rx-policy-edit-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"version": 1, "rules": current}, indent=2, sort_keys=True) + "\n")
        cmd = [environ.get("VISUAL") or environ.get("EDITOR") or "vi", tmp]
        rc = (editor or subprocess.call)(cmd)
        if rc != 0:
            raise CliError("editor exited with status %s; nothing changed" % rc)
        with open(tmp, "rb") as fh:
            doc = strict_loads(fh.read(pol.MAX_FILE + 1))
        rules = pol.validate_doc(doc)
        write_dynamic(pdir, uids, rules)
        out.write("saved %d rule(s)\n" % len(rules))
    finally:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
