"""Strict JSON loading and the exit trailer shared by rx and rx-docker."""
from __future__ import annotations

import json
from typing import Any, List, Optional, Tuple

TRAILER_MARK = b"@@RX-EXIT@@"


class StrictJSONError(ValueError):
    pass


def _reject_dups(pairs: List[Tuple[str, Any]]) -> dict:
    out: dict = {}
    for key, value in pairs:
        if key in out:
            raise StrictJSONError("duplicate key: %r" % key)
        out[key] = value
    return out


def _reject_const(name: str) -> Any:
    raise StrictJSONError("non-finite number: %s" % name)


def _has_nul(value: Any) -> bool:
    if isinstance(value, str):
        return "\x00" in value
    if isinstance(value, list):
        return any(_has_nul(v) for v in value)
    if isinstance(value, dict):
        return any(_has_nul(k) or _has_nul(v) for k, v in value.items())
    return False


def strict_loads(raw: bytes) -> Any:
    """Decode UTF-8 strictly and parse JSON refusing duplicate keys, NUL and NaN."""
    if b"\x00" in raw:
        raise StrictJSONError("NUL byte in input")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise StrictJSONError("invalid UTF-8") from exc
    try:
        value = json.loads(text, object_pairs_hook=_reject_dups, parse_constant=_reject_const)
    except StrictJSONError:
        raise
    except (ValueError, RecursionError) as exc:
        raise StrictJSONError("invalid JSON: %s" % exc) from exc
    if _has_nul(value):
        raise StrictJSONError("NUL in string value")
    return value


def trailer_line(code: int, denied: bool = False, truncated: bool = False,
                 reason: Optional[str] = None) -> bytes:
    if isinstance(reason, str) and len(reason) > 200:
        reason = reason[:197] + "..."
    body = json.dumps(
        {"code": int(code), "denied": bool(denied), "truncated": bool(truncated),
         "reason": reason, "v": 1},
        separators=(",", ":"),
    )
    return b"\n" + TRAILER_MARK + body.encode("utf-8") + b"\n"


def parse_trailer(tail: bytes) -> Optional[Tuple[int, dict]]:
    """Return (index of the leading newline, trailer dict) for the trailer ending `tail`, or None."""
    idx = tail.rfind(b"\n" + TRAILER_MARK)
    if idx < 0:
        return None
    line = tail[idx + 1 + len(TRAILER_MARK):]
    if not line.endswith(b"\n"):
        return None
    try:
        obj = json.loads(line.decode("utf-8"))
    except ValueError:
        return None
    if not isinstance(obj, dict) or not isinstance(obj.get("code"), int):
        return None
    return idx, obj
