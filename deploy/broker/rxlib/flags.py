"""Closed flag tables: full spelling only, `--flag=value` and `--flag value`, `--` handled.

A table is declared as a string: "--state|-s=v --draft|-d=b --label|-l=m".
Kinds: b = boolean, v = one value, m = repeatable value. The first name is the canonical long name.
Unknown flags, abbreviations and bundled short flags (`-it`, `-p8080`) are refused.
"""
from __future__ import annotations

from typing import Dict, List, Optional, Sequence, Tuple

from .errors import Refusal

Table = Dict[str, Tuple[str, str]]  # alias -> (canonical, kind)
Flags = List[Tuple[str, Optional[str]]]  # (canonical, value or None for booleans)


def table(spec: str) -> Table:
    out: Table = {}
    for item in spec.split():
        names, _, kind = item.rpartition("=")
        if kind not in ("b", "v", "m") or not names:
            raise ValueError("bad flag spec %r" % item)
        aliases = names.split("|")
        canon = aliases[0]
        for alias in aliases:
            out[alias] = (canon, kind)
    return out


def _unknown(name: str, tbl: Table) -> Refusal:
    if name.startswith("--") and any(k.startswith(name) for k in tbl):
        return Refusal("grammar", "abbreviated flag %s refused: use the full spelling" % name)
    if not name.startswith("--") and len(name) > 2:
        return Refusal("grammar", "bundled/attached short flag %s refused" % name)
    return Refusal("grammar", "flag %s is not allowed here" % name)


def parse(tokens: Sequence[str], tbl: Table, stop_at_positional: bool = False,
          refused: Sequence[str] = ()) -> Tuple[Flags, List[str]]:
    flags: Flags = []
    pos: List[str] = []
    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        if tok == "--":
            pos.extend(tokens[i + 1:])
            break
        if tok.startswith("-") and tok != "-":
            if tok.startswith("--"):
                name, eq, val = tok.partition("=")
            else:
                name, eq, val = tok, "", ""
            if name in refused:
                raise Refusal("refused-flag", "flag %s is never allowed" % name)
            ent = tbl.get(name)
            if ent is None:
                raise _unknown(name, tbl)
            canon, kind = ent
            if kind == "b":
                if eq:
                    if val not in ("true", "false"):
                        raise Refusal("grammar", "flag %s takes no value" % name)
                    if val == "true":
                        flags.append((canon, None))
                else:
                    flags.append((canon, None))
            else:
                if eq:
                    value = val
                else:
                    i += 1
                    if i >= n:
                        raise Refusal("grammar", "flag %s needs a value" % name)
                    value = tokens[i]
                if kind == "v" and any(c == canon for c, _ in flags):
                    raise Refusal("grammar", "flag %s given twice" % canon)
                flags.append((canon, value))
        else:
            pos.append(tok)
            if stop_at_positional:
                pos.extend(tokens[i + 1:])
                break
        i += 1
    return flags, pos


def render(flags: Flags) -> List[str]:
    return [c if v is None else "%s=%s" % (c, v) for c, v in flags]


def get(flags: Flags, name: str) -> Optional[str]:
    for c, v in flags:
        if c == name:
            return v
    return None


def all_values(flags: Flags, name: str) -> List[str]:
    return [v for c, v in flags if c == name and v is not None]
