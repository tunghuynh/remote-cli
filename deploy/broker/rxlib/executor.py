"""Run a child with a clean environment, a wall-clock limit, an output cap and a killable process group."""
from __future__ import annotations

import os
import selectors
import signal
import subprocess
import threading
import time
from typing import Any, Dict, IO, List, NamedTuple, Optional, Sequence

from .errors import Refusal


class Result(NamedTuple):
    code: int
    truncated: bool
    timed_out: bool


def find_binary(cfg: Any, name: str, path: Optional[str] = None) -> str:
    override = cfg.binaries.get(name)
    if override:
        return override
    for d in (path or cfg.path).split(":"):
        cand = os.path.join(d, name)
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    raise Refusal("not-installed", "%s is not installed on the host" % name)


def _ensure_dir(path: str) -> None:
    try:
        os.makedirs(path, mode=0o700, exist_ok=True)
    except OSError:
        pass


def tool_home(cfg: Any, tool: Optional[str]) -> str:
    """Every tool gets its own HOME and config dirs so one tool's code does not find another's tokens
    by environment (same uid: see docs for what this does and does not protect)."""
    if tool == "docker":
        return cfg.docker_home_dir
    if tool in ("gh", "glab", "wrangler"):
        return os.path.join(cfg.home_dir, tool)
    return cfg.home_dir


def clean_env(cfg: Any, extra: Optional[Dict[str, str]] = None, tool: Optional[str] = None) -> Dict[str, str]:
    home = tool_home(cfg, tool)
    env = {
        "PATH": cfg.path,
        "HOME": home,
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_CONFIG_SYSTEM": "/dev/null",
        "LANG": "C.UTF-8",
        "NO_COLOR": "1",
        "TERM": "dumb",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "core.hooksPath",
        "GIT_CONFIG_VALUE_0": "/dev/null",
        "GIT_TERMINAL_PROMPT": "0",
        "GH_PROMPT_DISABLED": "1",
        "GH_NO_UPDATE_NOTIFIER": "1",
        "GLAB_NO_PROMPT": "1",
        "WRANGLER_SEND_METRICS": "false",
        "CI": "1",
    }
    if tool == "gh":
        env["GH_CONFIG_DIR"] = os.path.join(home, "config")
    elif tool == "glab":
        env["GLAB_CONFIG_DIR"] = os.path.join(home, "config")
    elif tool == "wrangler":
        env["XDG_CONFIG_HOME"] = os.path.join(home, ".config")
        env["XDG_CACHE_HOME"] = os.path.join(home, ".cache")
    elif tool == "docker":
        env["XDG_CONFIG_HOME"] = os.path.join(home, "xdg")
    if tool in ("gh", "glab", "wrangler"):
        for d in (home, os.path.join(home, "config"), os.path.join(home, ".config"), os.path.join(home, ".cache")):
            if d.startswith(cfg.home_dir):
                _ensure_dir(d)
    env.update(cfg.child_env)
    if extra:
        env.update(extra)
    return env


def _kill_group(proc: "subprocess.Popen[bytes]") -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def run(argv: Sequence[str], env: Dict[str, str], out: IO[bytes], err: IO[bytes], timeout: float, cap: int,
        stdin: Optional[bytes] = None) -> Result:
    """Stream stdout/stderr of `argv` to `out`/`err`; kill the whole process group on cap or timeout."""
    try:
        proc = subprocess.Popen(
            list(argv), stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, start_new_session=True,
            close_fds=True, umask=0o002)
    except OSError as exc:
        raise Refusal("exec-failed", "cannot start %s: %s" % (os.path.basename(argv[0]), exc.strerror))
    writer: Optional[threading.Thread] = None
    if stdin is not None:
        def feed() -> None:
            try:
                assert proc.stdin is not None
                proc.stdin.write(stdin)
            except (BrokenPipeError, OSError):
                pass
            finally:
                try:
                    proc.stdin.close()  # type: ignore[union-attr]
                except OSError:
                    pass
        writer = threading.Thread(target=feed, daemon=True)
        writer.start()
    sel = selectors.DefaultSelector()
    assert proc.stdout is not None and proc.stderr is not None
    sel.register(proc.stdout, selectors.EVENT_READ, out)
    sel.register(proc.stderr, selectors.EVENT_READ, err)
    deadline = time.monotonic() + timeout
    total = 0
    truncated = timed_out = False
    exited_at: Optional[float] = None
    try:
        while sel.get_map():
            now = time.monotonic()
            if now >= deadline:
                timed_out = truncated = True
                break
            events = sel.select(min(0.2, deadline - now))
            if not events:
                if proc.poll() is not None:
                    exited_at = exited_at or now
                    if now - exited_at > 0.3:      # leftover grandchildren keep the pipe open
                        break
                continue
            for key, _ in events:
                chunk = os.read(key.fileobj.fileno(), 65536)  # type: ignore[union-attr]
                if not chunk:
                    sel.unregister(key.fileobj)
                    continue
                room = cap - total
                if len(chunk) > room:
                    chunk = chunk[:max(room, 0)]
                    truncated = True
                total += len(chunk)
                if chunk:
                    key.data.write(chunk)
                    key.data.flush()
                if truncated:
                    break
            if truncated:
                break
    finally:
        sel.close()
        _kill_group(proc)              # also reaps orphaned grandchildren of a finished call
        try:
            rc = proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            _kill_group(proc)
            rc = proc.wait()
        for f in (proc.stdout, proc.stderr):
            try:
                f.close()  # type: ignore[union-attr]
            except OSError:
                pass
        if writer is not None:
            writer.join(timeout=1)
    if timed_out:
        return Result(124, True, True)
    code = rc if rc >= 0 else 128 - rc
    if truncated and code == 0:
        code = 137
    return Result(code, truncated, False)


class Captured(NamedTuple):
    code: int
    stdout: bytes
    stderr: bytes
    truncated: bool


class _Buf:
    def __init__(self) -> None:
        self.data = bytearray()

    def write(self, b: bytes) -> None:
        self.data += b

    def flush(self) -> None:
        pass


def capture(argv: Sequence[str], env: Dict[str, str], timeout: float, cap: int,
            stdin: Optional[bytes] = None) -> Captured:
    out, err = _Buf(), _Buf()
    r = run(argv, env, out, err, timeout, cap, stdin)  # type: ignore[arg-type]
    return Captured(r.code, bytes(out.data), bytes(err.data), r.truncated)
