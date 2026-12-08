"""Grammars for gh, glab and wrangler: subcommand allowlists with closed flag tables.

Not present on purpose: gh alias/extension/config/api/auth/ssh-key/gpg-key/secret/codespace and every
hostname/header/input/token/file-valued flag; glab alias/config/api/auth; wrangler login/publish and
--api-token. Anything not listed is refused.
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, NamedTuple, Optional, Sequence, Tuple

from . import flags as F
from .errors import Refusal

# flags that are always refused, for a clearer message than "not allowed here"
NEVER = ("--hostname", "--header", "--input", "--api-token", "--token", "--config", "--body-file", "--env-file")


class Spec(NamedTuple):
    tbl: F.Table
    max_pos: int


class Parsed(NamedTuple):
    tool: str
    verb: str            # e.g. "pr list"
    canonical: List[str]  # argv after the command name, normalised
    flags: F.Flags


def _s(spec: str, max_pos: int = 1) -> Spec:
    return Spec(F.table(spec), max_pos)


_JQ = "--jq|-q=v --json=v --template|-t=v"
_R = "--repo|-R=v"

GH: Dict[Tuple[str, ...], Spec] = {
    ("pr", "list"): _s("--author|-A=v --assignee|-a=v --base|-B=v --draft|-d=b --head|-H=v --label|-l=m "
                      "--limit|-L=v --search|-S=v --state|-s=v --web|-w=b --app=v %s %s" % (_JQ, _R), 0),
    ("pr", "view"): _s("--comments|-c=b --web|-w=b %s %s" % (_JQ, _R)),
    ("pr", "status"): _s("--conflict-status|-c=b %s %s" % (_JQ, _R), 0),
    ("pr", "diff"): _s("--color=v --name-only=b --patch=b --web|-w=b %s" % _R),
    ("pr", "checks"): _s("--fail-fast=b --interval|-i=v --required=b --watch=b --web|-w=b %s %s" % (_JQ, _R)),
    ("pr", "create"): _s("--base|-B=v --body|-b=v --draft|-d=b --head|-H=v --title|-t=v --label|-l=m "
                        "--assignee|-a=m --reviewer|-r=m --milestone|-m=v --fill|-f=b --fill-first=b "
                        "--no-maintainer-edit=b --dry-run=b --web|-w=b %s" % _R, 0),
    ("pr", "comment"): _s("--body|-b=v --edit-last=b --web|-w=b %s" % _R),
    ("pr", "review"): _s("--approve|-a=b --body|-b=v --comment|-c=b --request-changes|-r=b %s" % _R),
    ("pr", "merge"): _s("--admin=b --auto=b --body|-b=v --delete-branch|-d=b --disable-auto=b "
                       "--match-head-commit=v --merge|-m=b --rebase|-r=b --squash|-s=b --subject|-t=v %s" % _R),
    ("pr", "close"): _s("--comment|-c=v --delete-branch|-d=b %s" % _R),
    ("pr", "reopen"): _s("--comment|-c=v %s" % _R),
    ("pr", "ready"): _s("--undo=b %s" % _R),
    ("pr", "edit"): _s("--title|-t=v --body|-b=v --base|-B=v --add-label=m --remove-label=m --add-assignee=m "
                      "--remove-assignee=m --add-reviewer=m --remove-reviewer=m --milestone|-m=v %s" % _R),
    ("issue", "list"): _s("--assignee|-a=v --author|-A=v --label|-l=m --limit|-L=v --mention=v --milestone|-m=v "
                         "--search|-S=v --state|-s=v --web|-w=b --app=v %s %s" % (_JQ, _R), 0),
    ("issue", "view"): _s("--comments|-c=b --web|-w=b %s %s" % (_JQ, _R)),
    ("issue", "status"): _s("%s %s" % (_JQ, _R), 0),
    ("issue", "create"): _s("--assignee|-a=m --body|-b=v --label|-l=m --milestone|-m=v --project|-p=m "
                           "--title|-t=v --web|-w=b %s" % _R, 0),
    ("issue", "comment"): _s("--body|-b=v --edit-last=b --web|-w=b %s" % _R),
    ("issue", "close"): _s("--comment|-c=v --reason|-r=v %s" % _R),
    ("issue", "reopen"): _s("--comment|-c=v %s" % _R),
    ("issue", "edit"): _s("--title|-t=v --body|-b=v --add-label=m --remove-label=m --add-assignee=m "
                         "--remove-assignee=m --milestone|-m=v %s" % _R),
    ("repo", "view"): _s("--branch|-b=v --web|-w=b %s" % _JQ),
    ("repo", "list"): _s("--archived=b --fork=b --language|-l=v --limit|-L=v --no-archived=b --source=b "
                        "--topic=v --visibility=v %s" % _JQ),
    ("run", "list"): _s("--branch|-b=v --commit|-c=v --created=v --event|-e=v --limit|-L=v --status|-s=v "
                       "--user|-u=v --workflow|-w=v %s %s" % (_JQ, _R), 0),
    ("run", "view"): _s("--attempt|-a=v --exit-status=b --job|-j=v --log=b --log-failed=b --verbose|-v=b "
                       "--web|-w=b %s %s" % (_JQ, _R)),
    ("run", "watch"): _s("--exit-status=b --interval|-i=v --compact=b %s" % _R),
    ("run", "rerun"): _s("--debug|-d=b --failed=b --job|-j=v %s" % _R),
    ("run", "cancel"): _s(_R),
    ("workflow", "list"): _s("--all|-a=b --limit|-L=v %s %s" % (_JQ, _R), 0),
    ("workflow", "view"): _s("--ref|-r=v --web|-w=b --yaml|-y=b %s" % _R),
    ("release", "list"): _s("--exclude-drafts=b --exclude-pre-releases=b --limit|-L=v --order|-O=v %s %s" % (_JQ, _R), 0),
    ("release", "view"): _s("--web|-w=b %s %s" % (_JQ, _R)),
}

_GL_R = "--repo|-R=v --output|-F=v"
GLAB: Dict[Tuple[str, ...], Spec] = {
    ("mr", "list"): _s("--all|-A=b --assignee|-a=m --author=v --closed|-c=b --draft=b --label|-l=m --merged|-M=b "
                      "--milestone|-m=v --opened|-o=b --page|-p=v --per-page|-P=v --reviewer=v "
                      "--source-branch|-s=v --target-branch|-t=v %s" % _GL_R, 0),
    ("mr", "view"): _s("--comments|-c=b --web|-w=b %s" % _GL_R),
    ("mr", "diff"): _s("--color=v --raw=b --repo|-R=v"),
    ("mr", "create"): _s("--title|-t=v --description|-d=v --target-branch|-b=v --source-branch|-s=v "
                        "--label|-l=m --assignee|-a=m --reviewer=m --draft=b --squash-before-merge=b "
                        "--remove-source-branch=b --yes|-y=b --fill|-f=b --web=b --repo|-R=v", 0),
    ("mr", "note"): _s("--message|-m=v --repo|-R=v"),
    ("mr", "approve"): _s("--repo|-R=v"),
    ("mr", "merge"): _s("--squash|-s=b --remove-source-branch|-d=b --yes|-y=b --sha=v --repo|-R=v"),
    ("mr", "close"): _s("--repo|-R=v"),
    ("mr", "reopen"): _s("--repo|-R=v"),
    ("issue", "list"): _s("--all|-A=b --assignee|-a=m --author=v --closed|-c=b --label|-l=m --milestone|-m=v "
                         "--page|-p=v --per-page|-P=v %s" % _GL_R, 0),
    ("issue", "view"): _s("--comments|-c=b --web|-w=b %s" % _GL_R),
    ("issue", "create"): _s("--title|-t=v --description|-d=v --label|-l=m --assignee|-a=m --milestone|-m=v "
                           "--confidential=b --yes|-y=b --web=b --repo|-R=v", 0),
    ("issue", "note"): _s("--message|-m=v --repo|-R=v"),
    ("issue", "close"): _s("--repo|-R=v"),
    ("issue", "reopen"): _s("--repo|-R=v"),
    ("ci", "list"): _s("--page|-p=v --per-page|-P=v %s" % _GL_R, 0),
    ("ci", "status"): _s("--branch|-b=v --live|-l=b --compact|-c=b --repo|-R=v", 0),
    ("ci", "view"): _s("--branch|-b=v --web|-w=b --repo|-R=v"),
    ("ci", "trace"): _s("--branch|-b=v --repo|-R=v"),
    ("ci", "run"): _s("--branch|-b=v --variables|-v=m --repo|-R=v", 0),
}

_W_ENV = "--env|-e=v"
_W_KV = "--binding=v --namespace-id=v --preview=b --local=b --remote=b " + _W_ENV
_W_R2 = "--jurisdiction|-J=v"
_W_VAR = "--var=m --define=m --compatibility-date=v --compatibility-flags|--compatibility-flag=m --minify=b"
WRANGLER: Dict[Tuple[str, ...], Spec] = {
    ("whoami",): _s("", 0),
    ("deployments", "list"): _s("--name=v --json=b " + _W_ENV, 0),
    ("deployments", "status"): _s("--name=v --json=b " + _W_ENV, 0),
    ("deployments",): _s("--name=v --json=b " + _W_ENV, 0),
    ("tail",): _s("--format=v --status=m --method=m --sampling-rate=v --search=v --ip=m " + _W_ENV, 1),
    ("versions", "list"): _s("--name=v --json=b " + _W_ENV, 0),
    ("versions", "view"): _s("--name=v --json=b " + _W_ENV, 1),
    ("versions", "upload"): _s("--name=v --tag=v --message=v --dry-run=b %s %s" % (_W_ENV, _W_VAR), 1),
    ("versions", "deploy"): _s("--name=v --message=v --yes|-y=b " + _W_ENV, 4),
    ("deploy",): _s("--name=v --tag=v --message=v --dry-run=b --keep-vars=b --no-bundle=b --latest=b %s %s"
                    % (_W_ENV, _W_VAR), 1),
    ("dev",): _s("--name=v --port=v --local=b --remote=b --live-reload=b --log-level=v %s %s" % (_W_ENV, _W_VAR), 1),
    ("secret", "put"): _s("--name=v " + _W_ENV, 1),
    ("secret", "delete"): _s("--name=v " + _W_ENV, 1),
    ("secret", "list"): _s("--name=v --format=v " + _W_ENV, 0),
    ("kv", "namespace", "list"): _s("", 0),
    ("kv", "namespace", "create"): _s("--preview=b", 1),
    ("kv", "namespace", "delete"): _s("--binding=v --namespace-id=v --preview=b " + _W_ENV, 0),
    ("kv", "key", "list"): _s("--prefix=v " + _W_KV, 0),
    ("kv", "key", "get"): _s("--text=b " + _W_KV, 1),
    ("kv", "key", "put"): _s("--ttl=v --expiration=v --metadata=v " + _W_KV, 2),
    ("kv", "key", "delete"): _s(_W_KV, 1),
    ("r2", "bucket", "list"): _s(_W_R2, 0),
    ("r2", "bucket", "create"): _s("--location|-l=v --storage-class|-s=v " + _W_R2, 1),
    ("r2", "bucket", "delete"): _s(_W_R2, 1),
    ("r2", "bucket", "info"): _s(_W_R2, 1),
    ("r2", "object", "get"): _s("--pipe|-p=b --local=b --remote=b " + _W_ENV + " " + _W_R2, 1),
    ("r2", "object", "delete"): _s("--local=b --remote=b " + _W_ENV + " " + _W_R2, 1),
}

GRAMMARS = {"gh": GH, "glab": GLAB, "wrangler": WRANGLER}
_POS_RE = re.compile(r"^[^\x00]{0,512}\Z")
_PORT_RE = re.compile(r"^[0-9]{4,5}\Z")


def _find(grammar: Dict[Tuple[str, ...], Spec], tokens: List[str], tool: str) -> Tuple[Tuple[str, ...], Spec]:
    lead: List[str] = []
    for t in tokens[:3]:
        if t.startswith("-"):
            break
        lead.append(t)
    for n in (3, 2, 1):
        key = tuple(lead[:n])
        if len(key) == n and key in grammar:
            return key, grammar[key]
    shown = " ".join(lead) if lead else (tokens[0] if tokens else "")
    raise Refusal("grammar", "%s %s is not an allowed subcommand" % (tool, shown))


_REPO_RE = re.compile(r"^(?:([A-Za-z0-9.-]+)/)?([\w.-]+)/([\w.-]+)\Z")
_URL_RE = re.compile(r"^([a-zA-Z][a-zA-Z0-9+.-]*)://([^/?#@\s]+)(?:[/?#].*)?\Z", re.S)


def _check_repo_and_urls(tool: str, flags: F.Flags, pos: List[str], hosts: Sequence[str]) -> None:
    for c, v in flags:
        if c == "--repo" and v is not None:
            m = _REPO_RE.match(v)
            if not m or (m.group(1) is not None and m.group(1).lower() not in hosts):
                raise Refusal("grammar", "%s --repo must be OWNER/REPO (hosts allowed: %s)" % (tool, ", ".join(hosts)))
    for p in pos:
        if "://" in p:
            m = _URL_RE.match(p)
            if not m or m.group(1) != "https" or m.group(2).lower() not in hosts:
                raise Refusal("grammar", "%s: URL arguments must be https on an allowed host (%s)" % (tool, ", ".join(hosts)))


def validate(tool: str, args: List[str], wrangler_ports: Optional[Tuple[int, int]] = None,
             cfg: Any = None) -> Parsed:
    grammar = GRAMMARS.get(tool)
    if grammar is None:
        raise Refusal("grammar", "command %r is not in the grammar" % tool)
    if not args:
        raise Refusal("grammar", "%s needs a subcommand" % tool)
    key, spec = _find(grammar, args, tool)
    flags, pos = F.parse(args[len(key):], spec.tbl, refused=NEVER)
    if len(pos) > spec.max_pos:
        raise Refusal("grammar", "too many positional arguments for %s %s" % (tool, " ".join(key)))
    for p in pos:
        if not _POS_RE.match(p) or len(p) == 0:
            raise Refusal("grammar", "bad positional argument")
    verb = " ".join(key)
    if tool in ("gh", "glab"):
        hosts = [h.lower() for h in (cfg.forge_hosts if cfg is not None else ["github.com", "gitlab.com"])]
        _check_repo_and_urls(tool, flags, pos, hosts)
        if not (cfg is not None and cfg.allow_output_templating) and any(c in ("--jq", "--template") for c, _ in flags):
            raise Refusal("refused-flag", "%s: --jq/--template are off (allow_output_templating)" % tool)
    if tool == "wrangler" and key == ("dev",):
        port = F.get(flags, "--port")
        lo, hi = wrangler_ports or (8787, 8799)
        if port is not None and not (_PORT_RE.match(port) and lo <= int(port) <= hi):
            raise Refusal("grammar", "wrangler dev --port must be within %d-%d" % (lo, hi))
        flags = flags + [("--ip", "127.0.0.1")]
    if tool == "wrangler" and key in (("deploy",), ("dev",)) and pos:
        p = pos[0]
        if p.startswith(("/", "~")) or ".." in p.split("/"):
            raise Refusal("path-denied", "wrangler entry point must be a relative path without '..'")
    canonical = list(key) + F.render(flags) + (["--"] if any(p.startswith("-") for p in pos) else []) + pos
    return Parsed(tool, verb, canonical, flags)
