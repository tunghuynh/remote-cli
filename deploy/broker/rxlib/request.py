"""Request parsing: ONE JSON object, strict, size-capped."""
from __future__ import annotations

import os
import select
import time
from typing import IO, List, Optional

from .errors import Refusal
from .jsonio import StrictJSONError, strict_loads

ALLOWED_KEYS = {"v", "argv", "cwd", "verb"}
VERBS = {"ping"}


class Request:
    def __init__(self, verb: Optional[str], argv: List[str], cwd: Optional[str]) -> None:
        self.verb = verb
        self.argv = argv
        self.cwd = cwd


def read_body(stream: IO[bytes], max_bytes: int, timeout: Optional[float] = None) -> bytes:
    """Read the whole request. With a real fd, a peer that stalls for `timeout` seconds is refused."""
    try:
        fd: Optional[int] = stream.fileno()
    except (AttributeError, OSError, ValueError):
        fd = None
    if fd is None or timeout is None:
        raw = stream.read(max_bytes + 1)
    else:
        deadline = time.monotonic() + timeout
        chunks: List[bytes] = []
        total = 0
        while total <= max_bytes:
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([fd], [], [], left)[0]:
                raise Refusal("bad-request", "timed out waiting for the request on stdin")
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        raw = b"".join(chunks)
    if len(raw) > max_bytes:
        raise Refusal("bad-request", "request body exceeds %d bytes" % max_bytes)
    return raw


def parse_request(raw: bytes, max_argv: int, max_arg_len: int) -> Request:
    try:
        obj = strict_loads(raw)
    except StrictJSONError as exc:
        raise Refusal("bad-request", "bad request: %s" % exc)
    if not isinstance(obj, dict):
        raise Refusal("bad-request", "request must be a JSON object")
    unknown = sorted(set(obj) - ALLOWED_KEYS)
    if unknown:
        raise Refusal("bad-request", "unknown request keys refused: %s" % ", ".join(unknown))
    v = obj.get("v")
    if v != 1 or isinstance(v, bool):
        raise Refusal("bad-request", "unsupported protocol version (need v=1)")
    has_verb, has_argv = "verb" in obj, "argv" in obj
    if has_verb == has_argv:
        raise Refusal("bad-request", "request needs exactly one of 'verb' or 'argv'")
    cwd = obj.get("cwd")
    if cwd is not None and (not isinstance(cwd, str) or not cwd.startswith("/") or len(cwd) > 4096):
        raise Refusal("bad-request", "cwd must be an absolute path string")
    if has_verb:
        if obj["verb"] not in VERBS:
            raise Refusal("bad-request", "unknown verb")
        return Request(obj["verb"], [], cwd)
    argv = obj["argv"]
    if not isinstance(argv, list) or not argv:
        raise Refusal("bad-request", "argv must be a non-empty list")
    if len(argv) > max_argv:
        raise Refusal("bad-request", "too many arguments (max %d)" % max_argv)
    for a in argv:
        if not isinstance(a, str):
            raise Refusal("bad-request", "argv entries must be strings")
        if len(a) > max_arg_len:
            raise Refusal("bad-request", "argument too long (max %d)" % max_arg_len)
    if not argv[0]:
        raise Refusal("bad-request", "empty command")
    return Request(None, list(argv), cwd)
