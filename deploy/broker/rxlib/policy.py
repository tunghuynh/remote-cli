"""Live policy: JSON files in a root-owned directory. Deny wins, default deny, FAIL CLOSED.

Rule: {"id","effect":"allow|deny","command","argv":[globs],"exact"?,"any"?:[globs],"expires_at"?,"comment"?}
`argv` is matched against the canonical argv (after the command name): words (tokens not starting with `-`)
as an ordered prefix, flag patterns (starting with `-`) against ANY canonical flag in any position; with
"exact": true the word and flag counts must also be equal. `any` globs must each match at least one token. Globs: `*` and `?` only.
"""
from __future__ import annotations

import datetime as dt
import os
import re
import stat
from typing import Any, Dict, List, NamedTuple, Optional, Sequence

from .errors import PolicyError
from .globs import glob_match
from .jsonio import StrictJSONError, strict_loads

COMMANDS = ("docker", "gh", "glab", "wrangler")
RULE_KEYS = {"id", "effect", "command", "argv", "exact", "any", "expires_at", "comment", "created_at", "created_by"}
ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,40}\Z")
TS_FORMAT = "%Y-%m-%dT%H:%M:%SZ"
MAX_FILE = 262144
MAX_TOKENS = 32
MAX_TOKEN_LEN = 128


class Decision(NamedTuple):
    allowed: bool
    rule: Optional[str]
    note: str


def utcnow() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0)


def parse_ts(value: str) -> dt.datetime:
    try:
        return dt.datetime.strptime(value, TS_FORMAT).replace(tzinfo=dt.timezone.utc)
    except (ValueError, TypeError) as exc:
        raise PolicyError("expires_at must look like 2030-01-31T12:00:00Z (UTC)") from exc


def fmt_ts(when: dt.datetime) -> str:
    return when.astimezone(dt.timezone.utc).strftime(TS_FORMAT)


def _tokens(value: Any, what: str) -> List[str]:
    if not isinstance(value, list) or len(value) > MAX_TOKENS:
        raise PolicyError("%s must be a list of at most %d tokens" % (what, MAX_TOKENS))
    for t in value:
        if not isinstance(t, str) or len(t) > MAX_TOKEN_LEN or "\x00" in t:
            raise PolicyError("%s tokens must be strings up to %d chars" % (what, MAX_TOKEN_LEN))
    return value


def validate_rule(rule: Any) -> Dict[str, Any]:
    if not isinstance(rule, dict):
        raise PolicyError("rule must be an object")
    extra = set(rule) - RULE_KEYS
    if extra:
        raise PolicyError("unknown rule keys: %s" % ", ".join(sorted(extra)))
    if not isinstance(rule.get("id"), str) or not ID_RE.match(rule["id"]):
        raise PolicyError("rule id must match %s" % ID_RE.pattern)
    if rule.get("effect") not in ("allow", "deny"):
        raise PolicyError("rule %s: effect must be allow or deny" % rule["id"])
    if rule.get("command") not in COMMANDS:
        raise PolicyError("rule %s: command must be one of %s" % (rule["id"], ", ".join(COMMANDS)))
    _tokens(rule.get("argv", []), "rule %s argv" % rule["id"])
    _tokens(rule.get("any", []), "rule %s any" % rule["id"])
    if not isinstance(rule.get("exact", False), bool):
        raise PolicyError("rule %s: exact must be boolean" % rule["id"])
    if "expires_at" in rule:
        parse_ts(rule["expires_at"])
    for k in ("comment", "created_at", "created_by"):
        if k in rule and (not isinstance(rule[k], str) or len(rule[k]) > 200):
            raise PolicyError("rule %s: %s must be a short string" % (rule["id"], k))
    return rule


def validate_doc(doc: Any) -> List[Dict[str, Any]]:
    if not isinstance(doc, dict) or set(doc) - {"version", "rules"} or doc.get("version") != 1:
        raise PolicyError('policy file must be {"version":1,"rules":[...]}')
    rules = doc.get("rules")
    if not isinstance(rules, list):
        raise PolicyError("rules must be a list")
    seen = set()
    for r in rules:
        validate_rule(r)
        if r["id"] in seen:
            raise PolicyError("duplicate rule id %s" % r["id"])
        seen.add(r["id"])
    return rules


def check_owner(st: os.stat_result, path: str, owner_uids: Sequence[int]) -> None:
    if st.st_uid not in owner_uids:
        raise PolicyError("%s is not owned by a trusted uid" % path)
    if st.st_mode & 0o022:
        raise PolicyError("%s is group/world writable" % path)


def load_docs(policy_dir: str, owner_uids: Sequence[int]) -> Dict[str, List[Dict[str, Any]]]:
    """Read every *.json policy file. Any problem raises PolicyError (callers fail closed)."""
    try:
        dst = os.lstat(policy_dir)
    except OSError as exc:
        raise PolicyError("cannot stat policy dir %s: %s" % (policy_dir, exc.strerror)) from exc
    if not stat.S_ISDIR(dst.st_mode):
        raise PolicyError("%s is not a directory" % policy_dir)
    check_owner(dst, policy_dir, owner_uids)
    try:
        names = sorted(n for n in os.listdir(policy_dir) if n.endswith(".json") and not n.startswith("."))
    except OSError as exc:
        raise PolicyError("cannot list %s: %s" % (policy_dir, exc.strerror)) from exc
    docs: Dict[str, List[Dict[str, Any]]] = {}
    ids: Dict[str, str] = {}
    for name in names:
        path = os.path.join(policy_dir, name)
        try:
            st = os.lstat(path)
            if not stat.S_ISREG(st.st_mode):
                raise PolicyError("%s is not a regular file" % path)
            check_owner(st, path, owner_uids)
            if st.st_size > MAX_FILE:
                raise PolicyError("%s is too large" % path)
            with open(path, "rb") as fh:
                doc = strict_loads(fh.read(MAX_FILE + 1))
            rules = validate_doc(doc)
        except PolicyError as exc:
            raise PolicyError("%s: %s" % (name, exc)) from exc
        except (OSError, StrictJSONError) as exc:
            raise PolicyError("%s: unreadable or invalid: %s" % (name, exc)) from exc
        for r in rules:
            if r["id"] in ids:
                raise PolicyError("%s: rule id %s also defined in %s" % (name, r["id"], ids[r["id"]]))
            ids[r["id"]] = name
        docs[name] = rules
    return docs


def _matches(rule: Dict[str, Any], tokens: Sequence[str]) -> bool:
    """Words (tokens not starting with '-') match as an ordered prefix; flag patterns (starting with '-')
    match if ANY canonical flag matches, in any position. `exact` also requires the same word and flag counts."""
    pat = rule.get("argv", [])
    pw = [p for p in pat if not p.startswith("-")]
    pf = [p for p in pat if p.startswith("-")]
    words = [t for t in tokens if not t.startswith("-")]
    flags = [t for t in tokens if t.startswith("-")]
    if rule.get("exact"):
        if len(pw) != len(words) or len(pf) != len(flags):
            return False
    elif len(pw) > len(words):
        return False
    if not all(glob_match(p, t) for p, t in zip(pw, words)):
        return False
    if not all(any(glob_match(p, f) for f in flags) for p in pf):
        return False
    return all(any(glob_match(g, t) for t in tokens) for g in rule.get("any", []))


class Policy:
    def __init__(self, rules: List[Dict[str, Any]]) -> None:
        self.rules = rules

    @classmethod
    def load(cls, policy_dir: str, owner_uids: Sequence[int]) -> "Policy":
        docs = load_docs(policy_dir, owner_uids)
        return cls([r for name in sorted(docs) for r in docs[name]])

    def decide(self, command: str, tokens: Sequence[str], now: Optional[dt.datetime] = None) -> Decision:
        now = now or utcnow()
        allow: Optional[str] = None
        for r in self.rules:
            if r["command"] != command:
                continue
            if "expires_at" in r and parse_ts(r["expires_at"]) <= now:
                continue
            if not _matches(r, tokens):
                continue
            if r["effect"] == "deny":
                return Decision(False, r["id"], "denied by rule %s" % r["id"])
            if allow is None:
                allow = r["id"]
        if allow is not None:
            return Decision(True, allow, "allowed by rule %s" % allow)
        return Decision(False, None, "no rule allows this command (default deny)")
