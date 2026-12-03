"""Positive grammar for docker. Everything not listed is refused.

validate() is pure grammar plus confinement of host paths; it is run by the broker (as rxuser) and run
again, independently, by rx-docker (as root) on the broker's canonical form. Content checks (Dockerfile,
compose model) live in composecheck.py and run only in rx-docker.
"""
from __future__ import annotations

import os
import re
from typing import Any, Callable, Dict, List, NamedTuple, Optional, Tuple

from . import flags as F
from .errors import Refusal
from .globs import glob_match
from .paths import PathPolicy, under

NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\Z")
IMG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,254}\Z")
PROJECT_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}\Z")
ENV_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(=.*)?\Z", re.S)
PORT_RE = re.compile(r"^(?:(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}):)?[0-9]{1,5}(?:-[0-9]{1,5})?(?::[0-9]{1,5}(?:-[0-9]{1,5})?)?(?:/(?:tcp|udp))?\Z")
USER_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)?\Z")
LABEL_RE = re.compile(r"^[^=\s\x00]+(=[^\x00]*)?\Z")
INT_RE = re.compile(r"^[0-9]{1,6}\Z")
MEM_RE = re.compile(r"^[0-9]+[bkmgBKMG]?\Z")
NUM_RE = re.compile(r"^[0-9]+(\.[0-9]+)?\Z")
SOCKETS = ("docker.sock", "containerd.sock", "podman.sock", "cri-dockerd.sock")

REFUSED = (
    "--privileged", "--pid", "--cap-add", "--device", "--security-opt", "--userns", "--ipc", "--uts",
    "--cgroup-parent", "--cgroupns", "--sysctl", "--net", "--runtime", "--gpus", "--device-cgroup-rule",
    "--opt", "-o", "--volume-driver", "--env-file", "--label-file", "--cidfile", "--log-driver",
    "--storage-opt", "--allow", "--ssh", "--secret", "--output", "--host", "-H", "--context", "--config",
    "--tls", "--tlsverify", "--add-host", "--oom-score-adj", "--ulimit", "--pids-limit",
)

_RUN = ("--name=v --env|-e=m --publish|-p=m --network=v --restart=v --user|-u=v --volume|-v=m --mount=m "
        "--volumes-from=m --rm=b --detach|-d=b --interactive|-i=b --tty|-t=b --workdir|-w=v --entrypoint=v "
        "--label|-l=m --memory|-m=v --cpus=v --read-only=b --pull=v --platform=v --init=b --hostname=v "
        "--network-alias=m --stop-timeout=v")
_PS = ("--all|-a=b --quiet|-q=b --filter|-f=m --format=v --last|-n=v --no-trunc=b --size|-s=b --latest|-l=b")
_IMAGES = "--all|-a=b --quiet|-q=b --no-trunc=b --digests=b --format=v --filter|-f=m"

# canonical verb -> (flag table, min positionals, max positionals, stop at first positional)
SPECS: Dict[str, Tuple[F.Table, int, Optional[int], bool]] = {
    "ps": (F.table(_PS), 0, 0, False),
    "run": (F.table(_RUN), 1, None, True),
    "create": (F.table(_RUN), 1, None, True),
    "start": (F.table(""), 1, None, False),
    "stop": (F.table("--time|-t=v"), 1, None, False),
    "restart": (F.table("--time|-t=v"), 1, None, False),
    "rm": (F.table("--force|-f=b --volumes|-v=b"), 1, None, False),
    "exec": (F.table("--detach|-d=b --env|-e=m --interactive|-i=b --tty|-t=b --user|-u=v --workdir|-w=v"), 2, None, True),
    "cp": (F.table("--archive|-a=b"), 2, 2, False),
    "logs": (F.table("--follow|-f=b --tail|-n=v --since=v --until=v --timestamps|-t=b --details=b"), 1, 1, False),
    "inspect": (F.table("--format|-f=v --size|-s=b --type=v"), 1, None, False),
    "update": (F.table("--cpus=v --memory|-m=v --restart=v"), 1, None, False),
    "images": (F.table(_IMAGES), 0, 1, False),
    "pull": (F.table("--quiet|-q=b --platform=v"), 1, 1, False),
    "build": (F.table("--tag|-t=m --file|-f=v --build-arg=m --target=v --no-cache=b --pull=b --quiet|-q=b "
                      "--platform=v --label=m --progress=v"), 1, 1, False),
    "tag": (F.table(""), 2, 2, False),
    "rmi": (F.table("--force|-f=b --no-prune=b"), 1, None, False),
    "image prune": (F.table("--all|-a=b --force|-f=b --filter=m"), 0, 0, False),
    "volume create": (F.table("--driver|-d=v --label=m"), 0, 1, False),
    "volume ls": (F.table("--quiet|-q=b --format=v --filter|-f=m"), 0, 0, False),
    "volume rm": (F.table("--force|-f=b"), 1, None, False),
    "volume inspect": (F.table("--format|-f=v"), 1, None, False),
    "volume prune": (F.table("--all|-a=b --force|-f=b --filter=m"), 0, 0, False),
    "network create": (F.table("--driver|-d=v --subnet=v --gateway=v --internal=b --attachable=b --label=m --ipv6=b"), 1, 1, False),
    "network ls": (F.table("--quiet|-q=b --format=v --filter|-f=m --no-trunc=b"), 0, 0, False),
    "network rm": (F.table("--force|-f=b"), 1, None, False),
    "network inspect": (F.table("--format|-f=v --verbose|-v=b"), 1, None, False),
    "network prune": (F.table("--force|-f=b --filter=m"), 0, 0, False),
    "network connect": (F.table("--alias=m --ip=v"), 2, 2, False),
    "network disconnect": (F.table("--force|-f=b"), 2, 2, False),
}

TOP = {"ps", "run", "create", "start", "stop", "restart", "rm", "exec", "cp", "logs", "inspect", "update",
       "images", "pull", "build", "tag", "rmi"}
GROUPS: Dict[str, Dict[str, str]] = {
    "container": {"ls": "ps", "list": "ps", "ps": "ps", "run": "run", "create": "create", "start": "start",
                  "stop": "stop", "restart": "restart", "rm": "rm", "exec": "exec", "cp": "cp", "logs": "logs",
                  "inspect": "inspect", "update": "update"},
    "image": {"ls": "images", "list": "images", "pull": "pull", "build": "build", "tag": "tag", "rm": "rmi",
              "prune": "image prune", "inspect": "inspect"},
    "volume": {"create": "volume create", "ls": "volume ls", "list": "volume ls", "rm": "volume rm",
               "inspect": "volume inspect", "prune": "volume prune"},
    "network": {"create": "network create", "ls": "network ls", "list": "network ls", "rm": "network rm",
                "inspect": "network inspect", "prune": "network prune", "connect": "network connect",
                "disconnect": "network disconnect"},
}
# verbs that act on a container and are denied for protected containers
PROTECTED_VERBS = {"exec", "rm", "stop", "restart", "cp", "update", "network connect", "network disconnect"}

COMPOSE_GLOBAL = F.table("--file|-f=m --project-name|-p=v --project-directory=v --profile=m")
COMPOSE_SUBS: Dict[str, F.Table] = {
    "up": F.table("--detach|-d=b --build=b --no-build=b --force-recreate=b --no-recreate=b --remove-orphans=b "
                  "--wait=b --pull=v --no-deps=b --renew-anon-volumes|-V=b --scale=m --timeout|-t=v "
                  "--no-start=b --quiet-pull=b"),
    "down": F.table("--volumes|-v=b --remove-orphans=b --rmi=v --timeout|-t=v"),
    "ps": F.table("--all|-a=b --quiet|-q=b --services=b --format=v --filter=m"),
    "logs": F.table("--follow|-f=b --tail|-n=v --since=v --until=v --timestamps|-t=b --no-color=b --no-log-prefix=b"),
    "config": F.table("--quiet|-q=b --format=v --services=b --volumes=b --images=b"),
    "pull": F.table("--quiet|-q=b --ignore-pull-failures=b"),
    "build": F.table("--pull=b --no-cache=b --quiet|-q=b"),
    "start": F.table(""),
    "stop": F.table("--timeout|-t=v"),
    "restart": F.table("--timeout|-t=v --no-deps=b"),
    "rm": F.table("--force|-f=b --stop|-s=b --volumes|-v=b"),
}


class Docker(NamedTuple):
    verb: str
    canonical: List[str]            # argv after the word "docker"
    info: Dict[str, Any]            # build/compose/cp details for rx-docker's prepare step


class DockerCtx:
    def __init__(self, cfg: Any, paths: PathPolicy, cwd: Optional[str],
                 inspect: Optional[Callable[[str], Optional[Dict[str, Any]]]] = None) -> None:
        self.cfg = cfg
        self.paths = paths
        self.cwd = cwd            # real path of the already-confined cwd, or None
        self.inspect = inspect    # root side only: ref -> {"Id","Name","Mounts"} or None


def _bad(msg: str) -> Refusal:
    return Refusal("grammar", msg)


def _match(value: str, rx: "re.Pattern[str]", what: str) -> str:
    if not rx.match(value) or "\x00" in value:
        raise _bad("invalid %s: %r" % (what, value[:80]))
    return value


def _protected(ctx: DockerCtx, ref: str) -> bool:
    pats = ctx.cfg.protected_containers

    def hit(name: str) -> bool:
        return any(glob_match(p, name) for p in pats)

    if hit(ref):
        return True
    if ctx.inspect is not None:
        info = ctx.inspect(ref)
        if info and hit(str(info.get("Name", "")).lstrip("/")):
            return True
    return False


def _image_protected(ctx: DockerCtx, ref: str) -> bool:
    pats = ctx.cfg.protected_images
    names = (ref, ref.rsplit("/", 1)[-1])
    return any(glob_match(p, n) for p in pats for n in names)


def _guard_image(ctx: DockerCtx, ref: str, verb: str) -> None:
    if _image_protected(ctx, ref):
        raise Refusal("protected", "image %s is protected: docker %s is refused" % (ref, verb))


def _need_user(ctx: DockerCtx, flags: F.Flags, verb: str) -> None:
    if ctx.cfg.require_nonroot_user and F.get(flags, "--user") is None:
        raise Refusal("refused-flag", "docker %s needs a non-root --user (require_nonroot_user is on)" % verb)


def _guard_container(ctx: DockerCtx, ref: str, verb: str) -> None:
    if verb in PROTECTED_VERBS and _protected(ctx, ref):
        raise Refusal("protected", "container %s is protected: docker %s is refused" % (ref, verb))


def _bind_source(ctx: DockerCtx, src: str, what: str) -> str:
    if not src.startswith("/"):
        raise _bad("%s: bind source must be an absolute path inside a project dir" % what)
    if any(os.path.basename(src.rstrip("/")).endswith(s) for s in SOCKETS):
        raise Refusal("path-denied", "%s: container runtime sockets can never be mounted" % what)
    real = ctx.paths.resolve_strict(src, None, "%s bind source" % what).rstrip("/") or "/"
    if any(real.endswith(s) for s in SOCKETS):
        raise Refusal("path-denied", "%s: container runtime sockets can never be mounted" % what)
    return real


def _container_path(p: str, what: str) -> str:
    if not p.startswith("/") or "\x00" in p or "," in p or ":" in p:
        raise _bad("%s: container path must be absolute without ',' or ':'" % what)
    return p


def _volume(ctx: DockerCtx, spec: str) -> str:
    parts = spec.split(":")
    if len(parts) == 1:
        return _container_path(parts[0], "volume")
    if len(parts) not in (2, 3):
        raise _bad("invalid volume spec")
    src, dst = parts[0], _container_path(parts[1], "volume")
    mode = parts[2] if len(parts) == 3 else None
    if mode not in (None, "ro", "rw"):
        raise _bad("volume option %r is not allowed (only ro, rw)" % mode)
    if src[:1] in ("/", ".", "~", "$"):
        src = _bind_source(ctx, src, "volume")
    elif not NAME_RE.match(src):
        raise _bad("invalid volume name")
    return ":".join([src, dst] + ([mode] if mode else []))


_MOUNT_KEYS = {"type": "type", "source": "source", "src": "source", "target": "target",
               "destination": "target", "dst": "target", "readonly": "readonly", "ro": "readonly"}


def _mount(ctx: DockerCtx, spec: str) -> str:
    if '"' in spec or "'" in spec or "\n" in spec:
        raise _bad("quotes are not allowed in --mount")
    seen: Dict[str, str] = {}
    for item in spec.split(","):
        key, eq, val = item.partition("=")
        canon = _MOUNT_KEYS.get(key.strip())
        if canon is None:
            raise Refusal("refused-flag", "--mount option %r is not allowed" % key.strip()[:40])
        if canon in seen:
            raise _bad("--mount option %s given twice" % canon)
        if canon == "readonly":
            if val not in ("", "true", "1", "false", "0"):
                raise _bad("bad --mount readonly value")
            val = "false" if val in ("false", "0") else "true"
        seen[canon] = val
    typ = seen.get("type")
    if typ not in ("volume", "bind", "tmpfs"):
        raise _bad("--mount type must be volume, bind or tmpfs")
    target = _container_path(seen.get("target", ""), "--mount target")
    src = seen.get("source")
    if typ == "bind":
        if not src:
            raise _bad("--mount type=bind needs source")
        src = _bind_source(ctx, src, "--mount")
    elif typ == "volume":
        if src is not None and not NAME_RE.match(src):
            raise _bad("invalid --mount volume name")
    elif src:
        raise _bad("--mount type=tmpfs takes no source")
    out = ["type=" + typ] + (["source=" + src] if src else []) + ["target=" + target]
    if seen.get("readonly") == "true":
        out.append("readonly")
    return ",".join(out)


def _check_volumes_from(ctx: DockerCtx, spec: str) -> str:
    name, _, mode = spec.partition(":")
    _match(name, NAME_RE, "container name")
    if mode not in ("", "ro", "rw"):
        raise _bad("bad --volumes-from mode")
    if ctx.inspect is None:
        return spec           # the root side inspects the target's mounts
    info = ctx.inspect(name)
    for m in (info or {}).get("Mounts") or []:
        src, dst = str(m.get("Source", "")), str(m.get("Destination", ""))
        if any(s in src or s in dst for s in SOCKETS):
            raise Refusal("path-denied", "--volumes-from %s: container mounts a runtime socket" % name)
        if m.get("Type") == "bind" and not ctx.paths.allowed(os.path.realpath(src)):
            raise Refusal("path-denied", "--volumes-from %s: container has a bind mount outside the project dirs" % name)
    return spec


def _run_flags(flags: F.Flags, ctx: DockerCtx) -> F.Flags:
    out: F.Flags = []
    for c, v in flags:
        if v is None:
            out.append((c, v))
            continue
        if c == "--name":
            _match(v, NAME_RE, "container name")
        elif c == "--env":
            _match(v, ENV_RE, "environment entry")
        elif c == "--publish":
            _match(v, PORT_RE, "port mapping")
        elif c == "--network":
            if v == "host" or v.startswith("container:"):
                raise Refusal("refused-flag", "--network %s is never allowed" % v)
            _match(v, NAME_RE, "network name")
        elif c == "--restart":
            if not re.match(r"^(no|always|unless-stopped|on-failure(:[0-9]{1,3})?)\Z", v):
                raise _bad("invalid --restart")
        elif c == "--user":
            _match(v, USER_RE, "user")
            uid = v.split(":")[0]
            if uid == "root" or (uid.isdigit() and int(uid) == 0):
                raise Refusal("refused-flag", "--user must not be root")
        elif c == "--volume":
            v = _volume(ctx, v)
        elif c == "--mount":
            v = _mount(ctx, v)
        elif c == "--volumes-from":
            v = _check_volumes_from(ctx, v)
        elif c == "--workdir":
            _container_path(v, "--workdir")
        elif c == "--label":
            _match(v, LABEL_RE, "label")
        elif c == "--memory":
            _match(v, MEM_RE, "memory")
        elif c == "--cpus":
            _match(v, NUM_RE, "cpus")
        elif c == "--pull":
            if v not in ("always", "missing", "never"):
                raise _bad("invalid --pull")
        elif c == "--platform":
            _match(v, re.compile(r"^[a-z0-9/_.-]{1,40}\Z"), "platform")
        elif c == "--hostname":
            _match(v, re.compile(r"^[A-Za-z0-9][A-Za-z0-9.-]{0,62}\Z"), "hostname")
        elif c == "--network-alias":
            _match(v, NAME_RE, "network alias")
        elif c == "--stop-timeout":
            _match(v, INT_RE, "stop timeout")
        out.append((c, v))
    return out


def _simple_flag_checks(verb: str, flags: F.Flags) -> None:
    for c, v in flags:
        if v is None:
            continue
        if c in ("--time", "--timeout", "--last") and not INT_RE.match(v):
            raise _bad("%s needs a number" % c)
        elif c == "--tail" and not re.match(r"^(all|[0-9]{1,9})\Z", v):
            raise _bad("--tail needs a number or 'all'")
        elif c in ("--since", "--until") and not re.match(r"^[0-9A-Za-z:.+_-]{1,40}\Z", v):
            raise _bad("bad %s" % c)
        elif c in ("--format", "--filter") and (len(v) > 512 or "\x00" in v):
            raise _bad("bad %s" % c)
        elif c == "--type" and v not in ("container", "image"):
            raise _bad("--type must be container or image")
        elif c == "--driver":
            want = "bridge" if verb == "network create" else "local"
            if v != want:
                raise Refusal("refused-flag", "--driver must be %s" % want)
        elif c in ("--label",) and not LABEL_RE.match(v):
            raise _bad("bad label")
        elif c == "--restart" and not re.match(r"^(no|always|unless-stopped|on-failure(:[0-9]{1,3})?)\Z", v):
            raise _bad("invalid --restart")
        elif c == "--memory" and not MEM_RE.match(v):
            raise _bad("bad --memory")
        elif c == "--cpus" and not NUM_RE.match(v):
            raise _bad("bad --cpus")
        elif c in ("--env", "--user", "--workdir"):
            if c == "--env" and not ENV_RE.match(v):
                raise _bad("bad environment entry")
            if c == "--user":
                _match(v, USER_RE, "user")
            if c == "--workdir":
                _container_path(v, "--workdir")
        elif c in ("--subnet", "--gateway", "--ip") and not re.match(r"^[0-9a-fA-F:./]{3,64}\Z", v):
            raise _bad("bad %s" % c)
        elif c == "--alias":
            _match(v, NAME_RE, "alias")
        elif c == "--platform":
            _match(v, re.compile(r"^[a-z0-9/_.-]{1,40}\Z"), "platform")


def _split_cp(arg: str) -> Tuple[Optional[str], str]:
    head, colon, tail = arg.partition(":")
    if colon and "/" not in head and NAME_RE.match(head):
        return head, tail
    return None, arg


def _normalize(args: List[str]) -> Tuple[str, List[str], List[Tuple[str, Optional[str]]]]:
    head = args[0]
    extra: F.Flags = []
    if head.startswith("-"):
        raise Refusal("refused-flag", "docker global options (%s) are not allowed" % head)
    if head == "compose":
        return "compose", args[1:], extra
    if head in GROUPS:
        if len(args) < 2 or args[1] not in GROUPS[head]:
            raise _bad("docker %s %s is not allowed" % (head, args[1] if len(args) > 1 else ""))
        verb = GROUPS[head][args[1]]
        if verb == "inspect":
            extra = [("--type", "container" if head == "container" else "image")]
        return verb, args[2:], extra
    if head in TOP:
        return head, args[1:], extra
    raise _bad("docker %s is not allowed" % head)


def _compose(rest: List[str], ctx: DockerCtx) -> Docker:
    gflags, pos = F.parse(rest, COMPOSE_GLOBAL, stop_at_positional=True, refused=REFUSED)
    if not pos or pos[0] not in COMPOSE_SUBS:
        raise _bad("docker compose %s is not allowed" % (pos[0] if pos else ""))
    sub, subrest = pos[0], pos[1:]
    sflags, services = F.parse(subrest, COMPOSE_SUBS[sub], refused=REFUSED)
    out_g: F.Flags = []
    files: List[str] = []
    project: Optional[str] = None
    project_dir: Optional[str] = None
    profiles: List[str] = []
    for c, v in gflags:
        assert v is not None
        if c == "--file":
            v = ctx.paths.resolve_strict(v, ctx.cwd, "compose file")
            files.append(v)
        elif c == "--project-name":
            _match(v, PROJECT_RE, "project name")
            project = v
        elif c == "--project-directory":
            v = ctx.paths.resolve_strict(v, ctx.cwd, "compose project directory")
            project_dir = v
        elif c == "--profile":
            _match(v, NAME_RE, "profile")
            profiles.append(v)
        out_g.append((c, v))
    _simple_flag_checks("compose " + sub, sflags)
    for s in services:
        _match(s, NAME_RE, "service name")
    canonical = ["compose"] + F.render(out_g) + [sub] + F.render(sflags) + services
    info = {"files": files, "project": project, "project_dir": project_dir, "profiles": profiles,
            "sub": sub, "sub_args": F.render(sflags) + services}
    return Docker("compose " + sub, canonical, info)


def validate(args: List[str], ctx: DockerCtx) -> Docker:
    if not args:
        raise _bad("docker needs a subcommand")
    verb, rest, extra = _normalize(args)
    if verb == "compose":
        return _compose(rest, ctx)
    tbl, lo, hi, stop = SPECS[verb]
    flags, pos = F.parse(rest, tbl, stop_at_positional=stop, refused=REFUSED)
    if extra:
        if any(c == "--type" for c, _ in flags):
            raise _bad("--type is implied by the subcommand")
        flags = extra + flags
    if len(pos) < lo or (hi is not None and len(pos) > hi):
        raise _bad("docker %s: wrong number of arguments" % verb)
    info: Dict[str, Any] = {}
    containers: List[str] = []
    if verb in ("run", "create"):
        flags = _run_flags(flags, ctx)
        _match(pos[0], IMG_RE, "image")
        _need_user(ctx, flags, verb)
    else:
        _simple_flag_checks(verb, flags)
    if verb in ("start", "stop", "restart", "rm", "logs", "update"):
        for ref in pos:
            _match(ref, NAME_RE, "container name")
            _guard_container(ctx, ref, verb)
        containers = list(pos)
    elif verb == "exec":
        _match(pos[0], NAME_RE, "container name")
        _guard_container(ctx, pos[0], verb)
        _need_user(ctx, flags, verb)
        containers = [pos[0]]
    elif verb == "inspect":
        for ref in pos:
            _match(ref, IMG_RE, "object name")
    elif verb in ("pull", "images"):
        for ref in pos:
            _match(ref, IMG_RE, "image")
    elif verb == "tag":
        for ref in pos:
            _match(ref, IMG_RE, "image")
        _guard_image(ctx, pos[1], verb)
    elif verb == "rmi":
        for ref in pos:
            _match(ref, IMG_RE, "image")
            _guard_image(ctx, ref, verb)
    elif verb == "image prune":
        if any(c == "--all" for c, _ in flags) and ctx.cfg.protected_images:
            raise Refusal("protected", "docker image prune --all is refused while protected_images is set")
    elif verb in ("volume create",) and pos:
        _match(pos[0], NAME_RE, "volume name")
    elif verb in ("volume rm", "volume inspect", "network rm", "network inspect", "network create"):
        for ref in pos:
            _match(ref, NAME_RE, "name")
    elif verb in ("network connect", "network disconnect"):
        _match(pos[0], NAME_RE, "network name")
        _match(pos[1], NAME_RE, "container name")
        _guard_container(ctx, pos[1], verb)
        containers = [pos[1]]
    elif verb == "cp":
        pos = _cp(pos, ctx, info)
        containers = [info["container"]]
    elif verb == "build":
        pos, flags = _build(pos, flags, ctx, info)
    info["containers"] = containers
    canonical = verb.split(" ") + F.render(flags) + pos
    return Docker(verb, canonical, info)


def _cp(pos: List[str], ctx: DockerCtx, info: Dict[str, Any]) -> List[str]:
    parsed = [_split_cp(p) for p in pos]
    n_container = sum(1 for c, _ in parsed if c is not None)
    if n_container != 1:
        raise _bad("docker cp needs exactly one CONTAINER:PATH operand")
    out: List[str] = []
    for (container, path), raw in zip(parsed, pos):
        if container is not None:
            info["container"] = container
            _guard_container(ctx, container, "cp")
            if "\x00" in path:
                raise _bad("bad container path")
            out.append(raw)
        else:
            if raw == "-":
                raise Refusal("path-denied", "docker cp: '-' (stdin/stdout streams) is not allowed")
            real = ctx.paths.resolve_strict(raw, ctx.cwd, "docker cp host path")
            info["host_path"] = real
            out.append(real)
    return out


def _build(pos: List[str], flags: F.Flags, ctx: DockerCtx, info: Dict[str, Any]) -> Tuple[List[str], F.Flags]:
    ctxdir = pos[0]
    if ctxdir == "-" or "://" in ctxdir or ctxdir.startswith(("git@", "github.com/")):
        raise Refusal("path-denied", "docker build: remote or stdin contexts are not allowed")
    real_ctx = ctx.paths.resolve_strict(ctxdir, ctx.cwd, "docker build context")
    info["context"] = real_ctx.rstrip("/") or "/"
    out: F.Flags = []
    info["dockerfile"] = None
    for c, v in flags:
        if c == "--file":
            assert v is not None
            if v == "-":
                raise Refusal("path-denied", "docker build -f - is not allowed")
            real_df = ctx.paths.resolve_strict(v, ctx.cwd, "Dockerfile")
            if not under(real_df, info["context"]):
                raise Refusal("path-denied", "Dockerfile must be inside the build context")
            info["dockerfile"] = real_df
            v = real_df
        elif c == "--tag":
            _match(v or "", IMG_RE, "tag")
        elif c == "--build-arg":
            _match(v or "", ENV_RE, "build arg")
        elif c == "--target":
            _match(v or "", NAME_RE, "target")
        elif c == "--progress" and v not in ("auto", "plain", "quiet", "tty"):
            raise _bad("bad --progress")
        out.append((c, v))
    return [info["context"]], out
