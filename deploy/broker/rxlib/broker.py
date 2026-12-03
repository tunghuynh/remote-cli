"""rx: the forced-command entry point. One JSON request on stdin, output streamed, JSON trailer last."""
from __future__ import annotations

import base64
import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from typing import Any, Callable, Dict, IO, List, Optional

from . import audit as auditmod
from . import config as configmod
from . import dockerg, executor, hostclis
from .errors import ConfigError, PolicyError, Refusal
from .jsonio import parse_trailer, trailer_line
from .paths import PathPolicy
from .policy import COMMANDS, Policy
from .request import parse_request, read_body

KEY_ID_RE = re.compile(r"[^A-Za-z0-9._-]")


class _Done(Exception):
    pass


class Holdback:
    """Pass output through but keep the last `keep` bytes, so a child's own trailer can be read and replaced."""

    def __init__(self, out: IO[bytes], keep: int = 1024) -> None:
        self.out, self.keep, self.buf = out, keep, b""

    def write(self, data: bytes) -> None:
        self.buf += data
        if len(self.buf) > self.keep:
            self.out.write(self.buf[:-self.keep])
            self.buf = self.buf[-self.keep:]

    def flush(self) -> None:
        self.out.flush()


def caller_identity(environ: Dict[str, str], authorized_keys_file: str) -> Dict[str, Optional[str]]:
    """Best effort: sshd (ExposeAuthInfo yes) tells us the key used; map it to its authorized_keys comment."""
    info: Dict[str, Optional[str]] = {"key_id": "unknown", "key_fp": None,
                                      "client": (environ.get("SSH_CLIENT") or "").split(" ")[0] or None}
    path = environ.get("SSH_USER_AUTH")
    if not path:
        return info
    try:
        with open(path, "rb") as fh:
            lines = fh.read(8192).decode("utf-8", "replace").splitlines()
        blob = next(l.split()[2] for l in lines if l.startswith("publickey ") and len(l.split()) >= 3)
        digest = hashlib.sha256(base64.b64decode(blob)).digest()
        info["key_fp"] = "SHA256:" + base64.b64encode(digest).decode().rstrip("=")
        with open(authorized_keys_file, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                toks = line.split()
                if blob in toks:
                    comment = " ".join(toks[toks.index(blob) + 1:])
                    info["key_id"] = KEY_ID_RE.sub("_", comment)[:32] or "unknown"
                    break
    except (OSError, StopIteration, ValueError):
        pass
    return info


def _iso(ts: Optional[float] = None) -> str:
    return dt.datetime.fromtimestamp(ts if ts is not None else time.time(), dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def main(argv: Optional[List[str]] = None, stdin: Optional[IO[bytes]] = None, stdout: Optional[IO[bytes]] = None,
         stderr: Optional[IO[bytes]] = None, environ: Optional[Dict[str, str]] = None,
         audit_run: Optional[Callable[..., Any]] = None) -> int:
    environ = dict(os.environ) if environ is None else environ
    stdin = stdin or sys.stdin.buffer
    out = stdout or sys.stdout.buffer
    err = stderr or sys.stderr.buffer
    started = time.monotonic()
    entry: Dict[str, Any] = {"ts": _iso(), "kind": "call", "argv": [], "cwd": None, "rule": None}
    entry["_skip_audit"] = False
    state: Dict[str, Any] = {"code": 0, "denied": False, "truncated": False, "reason": None}
    cfg: Any = None
    cwd_fd: Optional[int] = None

    def say(msg: str) -> None:
        err.write((msg.rstrip("\n") + "\n").encode("utf-8", "replace"))
        err.flush()

    try:
        try:
            cfg = configmod.load(configmod.config_path(environ))
        except ConfigError as exc:
            raise Refusal("config-invalid", "broker configuration is invalid, all calls refused: %s" % exc)
        entry.update(auditmod_caller(environ, cfg))
        raw = read_body(stdin, cfg.max_request_bytes, cfg.stdin_timeout_seconds)
        req = parse_request(raw, cfg.max_argv, cfg.max_arg_len)
        entry["cwd"] = req.cwd
        limiter = auditmod.RateLimiter(cfg.rate_state_file, cfg.rate_limit_per_minute).hit()
        if limiter != "ok":
            entry["_skip_audit"] = limiter == "suppressed"
            raise Refusal("rate-limited", "too many calls this minute (limit %d)" % cfg.rate_limit_per_minute)
        if req.verb == "ping":
            entry["kind"] = "ping"
            entry["_skip_audit"] = True        # ping spawns nothing: no logger, no sudo helper (it is rate limited)
            try:
                Policy.load(cfg.policy_dir, cfg.policy_owner_uids)
            except PolicyError as exc:
                say("rx: warning: policy is invalid, calls will be refused: %s" % exc)
            out.write(b"pong\n")
            raise _Done()
        entry["argv"] = auditmod.redact_argv(req.argv)
        command = req.argv[0]
        if command not in COMMANDS:
            raise Refusal("grammar", "%r is not an allowed command (allowed: %s)" % (command[:40], ", ".join(COMMANDS)))
        paths = PathPolicy(cfg.project_dirs, cfg.excluded_paths, cfg.bind_owner_uids)
        real_cwd: Optional[str] = None
        if req.cwd is not None:
            cwd_fd, real_cwd = paths.open_dir(req.cwd, "cwd")
        if command == "docker":
            parsed = dockerg.validate(req.argv[1:], dockerg.DockerCtx(cfg, paths, real_cwd, None))
            verb, canonical = "docker " + parsed.verb, parsed.canonical
        else:
            hp = hostclis.validate(command, req.argv[1:], tuple(cfg.wrangler_dev_ports), cfg)
            verb, canonical = "%s %s" % (command, hp.verb), hp.canonical
        entry["verb"] = verb
        try:
            decision = Policy.load(cfg.policy_dir, cfg.policy_owner_uids).decide(command, canonical)
        except PolicyError as exc:
            raise Refusal("policy-invalid", "policy is unreadable or invalid, all calls refused: %s" % exc)
        entry["rule"] = decision.rule
        if not decision.allowed:
            raise Refusal("policy-denied", "%s: %s" % (verb, decision.note))
        # intent record BEFORE anything runs: a client that hangs up still leaves a trace
        for w in auditmod.Audit(cfg, audit_run or subprocess.run).write(dict({k: v for k, v in entry.items() if not k.startswith("_")}, kind="start", verb=verb)):
            say("rx: warning: " + w)
        if cwd_fd is not None:
            os.fchdir(cwd_fd)
        else:
            os.chdir(cfg.scratch_dir)
        timeout = cfg.timeout_for(verb)
        if command == "docker":
            _run_docker(cfg, canonical, real_cwd, timeout, out, err, state)
        else:
            exe = executor.find_binary(cfg, command)
            res = executor.run([exe] + canonical, executor.clean_env(cfg, tool=command), out, err, timeout, cfg.max_output_bytes)
            state.update(code=res.code, truncated=res.truncated)
            if res.timed_out:
                say("rx: %s exceeded the %ds limit and was killed" % (verb, timeout))
            elif res.truncated:
                say("rx: output exceeded %d bytes and was cut" % cfg.max_output_bytes)
    except _Done:
        pass
    except Refusal as exc:
        state.update(code=126, denied=True, reason=exc.reason)
        say("rx: refused (%s): %s" % (exc.reason, exc.message))
    except OSError as exc:
        state.update(code=125, denied=False, reason="internal-error")
        say("rx: internal error: %s" % exc)
    except Exception as exc:  # last resort: still produce a trailer so the client sees a clean failure
        state.update(code=125, denied=False, reason="internal-error")
        say("rx: internal error: %s: %s" % (type(exc).__name__, exc))
    finally:
        if cwd_fd is not None:
            os.close(cwd_fd)
    try:
        out.write(trailer_line(state["code"], state["denied"], state["truncated"], state["reason"]))
        out.flush()
    except (BrokenPipeError, OSError, ValueError):
        try:                       # the client is gone: keep going so the result is still audited
            os.dup2(os.open(os.devnull, os.O_WRONLY), out.fileno())
        except (OSError, ValueError, AttributeError):
            pass
    if cfg is not None and not entry.pop("_skip_audit", False):
        code = state["code"]
        entry.update(code=code, reason=state["reason"], truncated=state["truncated"],
                     result=("denied" if state["denied"] else "timeout" if code == 124 else "ok" if code == 0 else "error"),
                     duration_ms=int((time.monotonic() - started) * 1000))
        for w in auditmod.Audit(cfg, audit_run or subprocess.run).write(entry):
            say("rx: warning: " + w)
    return 0


def auditmod_caller(environ: Dict[str, str], cfg: Any) -> Dict[str, Optional[str]]:
    return caller_identity(environ, cfg.authorized_keys_file)


def _run_docker(cfg: Any, canonical: List[str], real_cwd: Optional[str], timeout: int, out: IO[bytes],
                err: IO[bytes], state: Dict[str, Any]) -> None:
    payload = json.dumps({"v": 1, "argv": ["docker"] + canonical, "cwd": real_cwd}).encode("utf-8")
    sink = Holdback(out)
    env = {"PATH": cfg.path}
    env.update(cfg.rx_docker_env)
    res = executor.run(cfg.rx_docker_command, env, sink, err, timeout + 15, cfg.max_output_bytes + 4096, stdin=payload)  # type: ignore[arg-type]
    tail = sink.buf
    parsed = parse_trailer(tail)
    if parsed is not None:
        idx, tr = parsed
        out.write(tail[:idx])
        state.update(code=int(tr["code"]), denied=bool(tr.get("denied")), truncated=bool(tr.get("truncated")) or res.truncated,
                     reason=tr.get("reason") if isinstance(tr.get("reason"), str) else None)
        if res.timed_out:
            state.update(code=124, truncated=True)
        return
    out.write(tail)
    if res.timed_out:
        state.update(code=124, truncated=True, reason="timeout")
    else:
        state.update(code=125, denied=False, truncated=res.truncated, reason="rx-docker-failed")
        err.write(b"rx: rx-docker did not complete (is the sudoers rule installed?)\n")
