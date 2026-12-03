"""Audit: JSON lines to journald (`logger -t rx`) and a root-only file, secrets redacted.

A logging failure never blocks a call; it is returned as a warning for stderr.
"""
from __future__ import annotations

import fcntl
import json
import os
import re
import shutil
import subprocess
import time
from typing import Any, Callable, Dict, List, Optional

_NAME_VALUE = re.compile(r"^([A-Za-z_][A-Za-z0-9_.-]*)=(.*)$", re.S)
_SHORT_ATTACHED = re.compile(r"^(-[A-Za-z])([A-Za-z_][A-Za-z0-9_]*)=(.*)$", re.S)
_VALUE_FLAGS = ("--var", "--define", "--metadata")
_FLAG_VALUE = re.compile(r"^(--?[A-Za-z0-9-]*(?:token|secret|password|passwd|key|auth|credential)[A-Za-z0-9-]*)=(.*)$",
                         re.S | re.I)
_PATTERNS = [
    re.compile(r"gh[pousr]_[A-Za-z0-9]{16,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"glpat-[A-Za-z0-9_-]{10,}"),
    re.compile(r"xox[abprs]-[A-Za-z0-9-]{10,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{20,}"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}"),
    re.compile(r"(?i)\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}"),
    re.compile(r"(?i)\bauthorization\s*[:=]\s*\S+(?:\s+\S+)?"),
    re.compile(r"(?<=://)[^/\s:@]+:[^/\s@]+(?=@)"),
]
MASK = "***"
MAX_ARG = 512


def redact_text(text: str) -> str:
    for pat in _PATTERNS:
        text = pat.sub(MASK, text)
    return text


def redact_arg(arg: str) -> str:
    m = _SHORT_ATTACHED.match(arg)         # -eFOO=sekret (also for flags the grammar refuses)
    if m:
        return "%s%s=%s" % (m.group(1), m.group(2), MASK)
    m = _NAME_VALUE.match(arg)
    if m:
        return m.group(1) + "=" + MASK
    m = _FLAG_VALUE.match(arg)
    if m:
        return m.group(1) + "=" + MASK
    if arg.startswith("-") and "=" in arg:
        flag, _, val = arg.partition("=")
        m = _NAME_VALUE.match(val)
        if m:
            return "%s=%s=%s" % (flag, m.group(1), MASK)
        if flag in ("--var", "--define", "--metadata") and val:
            return "%s=%s" % (flag, val.split(":", 1)[0] + ":" + MASK if ":" in val else MASK)
    arg = redact_text(arg)
    return arg if len(arg) <= MAX_ARG else arg[:MAX_ARG] + "...(+%d)" % (len(arg) - MAX_ARG)


def redact_argv(argv: List[str]) -> List[str]:
    out: List[str] = []
    hide_next = False
    words: List[str] = []              # non-flag words seen so far, to spot `kv key put KEY VALUE`
    for a in argv:
        if hide_next:
            out.append(a.split(":", 1)[0] + ":" + MASK if (hide_next == 2 and ":" in a) else MASK)
            hide_next = False
            continue
        if not a.startswith("-"):
            words.append(a)
            if len(words) == 6 and words[1:4] == ["kv", "key", "put"]:
                out.append(MASK)       # the stored value
                continue
        if a in _VALUE_FLAGS:
            hide_next = 2
        if re.match(r"^--?[A-Za-z0-9-]*(token|secret|password|passwd|credential)[A-Za-z0-9-]*$", a, re.I):
            hide_next = True
        out.append(redact_arg(a))
    return out


def redact_obj(obj: Any) -> Any:
    if isinstance(obj, str):
        return redact_text(obj)
    if isinstance(obj, list):
        return [redact_obj(i) for i in obj]
    if isinstance(obj, dict):
        return {k: redact_obj(v) for k, v in obj.items()}
    return obj


def _free_bytes(path: str) -> int:
    d = os.path.dirname(path) or "."
    while d and not os.path.isdir(d):
        d = os.path.dirname(d)
    return shutil.disk_usage(d or "/").free


def append_file(path: str, line: str, min_free: int) -> Optional[str]:
    """Append one line to the audit file. Returns a warning string or None."""
    try:
        if _free_bytes(path) < min_free:
            return "audit file skipped: low free space"
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            os.write(fd, (line + "\n").encode("utf-8"))
        finally:
            os.close(fd)
    except OSError as exc:
        return "audit file write failed: %s" % exc.strerror
    return None


class Audit:
    def __init__(self, cfg: Any, run: Callable[..., Any] = subprocess.run) -> None:
        self.cfg = cfg
        self._run = run

    def write(self, entry: Dict[str, Any]) -> List[str]:
        warnings: List[str] = []
        try:
            line = json.dumps(redact_obj(entry), separators=(",", ":"), sort_keys=True)
        except (TypeError, ValueError) as exc:
            return ["audit entry not serialisable: %s" % exc]
        try:
            self._run([self.cfg.logger_bin, "-t", "rx", "--", line], stdin=subprocess.DEVNULL,
                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)
        except (OSError, subprocess.SubprocessError) as exc:
            warnings.append("journald logging failed: %s" % exc)
        if self.cfg.audit_direct or os.geteuid() == 0:
            w = append_file(self.cfg.audit_file, line, self.cfg.audit_min_free_bytes)
            if w:
                warnings.append(w)
                self._loud(w)
        else:
            try:
                proc = self._run(self.cfg.audit_command, input=line.encode("utf-8"), stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, timeout=10, check=False)
                if proc.returncode != 0:
                    warnings.append("audit file helper failed (exit %s)" % proc.returncode)
            except (OSError, subprocess.SubprocessError) as exc:
                warnings.append("audit file helper failed: %s" % exc)
        return warnings


    def _loud(self, why: str) -> None:
        """The file copy was lost: say so at critical priority in the journal (calls still go through)."""
        try:
            self._run([self.cfg.logger_bin, "-t", "rx", "-p", "daemon.crit", "--",
                       json.dumps({"kind": "audit-warning", "warning": why, "file": self.cfg.audit_file})],
                      stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)
        except (OSError, subprocess.SubprocessError):
            pass


class RateLimiter:
    """Per-minute call counter shared by all broker processes (flock on the state file)."""

    def __init__(self, path: str, limit: int, clock: Callable[[], float] = time.time) -> None:
        self.path, self.limit, self.clock = path, limit, clock

    def hit(self) -> str:
        """Returns 'ok', 'limited' (first excess in this minute) or 'suppressed' (later excess)."""
        minute = int(self.clock() // 60)
        try:
            fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        except OSError:
            return "ok"        # never block on a broken counter
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            raw = os.read(fd, 256)
            try:
                state = json.loads(raw.decode("utf-8")) if raw else {}
                cur_min, count = int(state.get("minute", -1)), int(state.get("count", 0))
            except (ValueError, TypeError, AttributeError):
                cur_min, count = -1, 0
            if cur_min != minute:
                count = 0
            count += 1
            os.lseek(fd, 0, os.SEEK_SET)
            os.ftruncate(fd, 0)
            os.write(fd, json.dumps({"minute": minute, "count": count}).encode())
        finally:
            os.close(fd)
        if count <= self.limit:
            return "ok"
        return "limited" if count == self.limit + 1 else "suppressed"
