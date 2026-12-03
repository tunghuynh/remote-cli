"""rx-docker: the root-side half. Re-validates with the same grammar, prepares build/compose/cp, runs docker."""
from __future__ import annotations

import json
import os
import re
import shutil
import stat
import sys
import tempfile
from typing import Any, Callable, Dict, IO, List, Optional

from . import audit as auditmod
from . import composecheck
from . import config as configmod
from . import dockerg, executor, poststart
from .errors import ConfigError, Refusal
from .globs import glob_match
from .jsonio import StrictJSONError, strict_loads, trailer_line
from .paths import PathPolicy, under
from .request import parse_request, read_body

COMPOSE_NAMES = ("compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml")
INSPECT_FORMAT = '{"Id":{{json .Id}},"Name":{{json .Name}},"Mounts":{{json .Mounts}}}'


def require_root_owned(path: str) -> None:
    """As root, never use a HOME/config dir that another uid can write (rxuser owns its own dirs)."""
    if os.geteuid() != 0 or not os.path.lexists(path):
        return
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
        raise Refusal("config-invalid", "%s must be a root-owned directory not writable by others" % path)


def docker_env(cfg: Any) -> Dict[str, str]:
    """Clean environment: root-owned HOME, no DOCKER_*/COMPOSE_* from the caller, a credential-free config dir."""
    require_root_owned(cfg.docker_home_dir)
    require_root_owned(cfg.docker_config_dir)
    cfgdir = cfg.docker_config_dir
    return executor.clean_env(cfg, {"DOCKER_CONFIG": cfgdir if os.path.isdir(cfgdir) else "/nonexistent"}, tool="docker")


def resolve_ids(d: dockerg.Docker, inspect: Callable[[str], Optional[Dict[str, Any]]], ctx: dockerg.DockerCtx) -> List[str]:
    """Replace every container reference by its full id and validate again with the id (check at use)."""
    canonical = list(d.canonical)
    skip = len(d.verb.split(" "))
    for ref in d.info.get("containers", []):
        info = inspect(ref)
        if info is None or not info.get("Id"):
            continue
        full = str(info["Id"])
        for i in range(skip, len(canonical)):
            tok = canonical[i]
            if tok.startswith("-"):
                continue
            if tok == ref:
                canonical[i] = full
                break
            if d.verb == "cp" and tok.startswith(ref + ":"):
                canonical[i] = full + tok[len(ref):]
                break
    if canonical != d.canonical:
        dockerg.validate(canonical, ctx)       # protected-name check again, against the id we will use
    return canonical


def guard_compose_project(cfg: Any, docker: str, env: Dict[str, str], project: str,
                          inspect: Callable[[str], Optional[Dict[str, Any]]]) -> None:
    cap = executor.capture([docker, "ps", "-aq", "--no-trunc", "--filter",
                            "label=com.docker.compose.project=" + project], env, 20, 1 << 20)
    if cap.code != 0:
        raise Refusal("docker-unavailable", "cannot list containers of compose project %s" % project)
    for cid in cap.stdout.decode("utf-8", "replace").split():
        info = inspect(cid)
        name = str((info or {}).get("Name", "")).lstrip("/")
        if any(glob_match(p, name) for p in cfg.protected_containers):
            raise Refusal("protected", "compose project %s owns protected container %s" % (project, name))


def make_inspect(cfg: Any, docker: str, env: Dict[str, str]) -> Callable[[str], Optional[Dict[str, Any]]]:
    def inspect(ref: str) -> Optional[Dict[str, Any]]:
        cap = executor.capture([docker, "inspect", "--type=container", "--format", INSPECT_FORMAT, ref],
                               env, 20, 1 << 20)
        if cap.code != 0:
            if b"No such" in cap.stderr:
                return None
            raise Refusal("docker-unavailable", "cannot inspect %s: %s" % (ref, cap.stderr[:200].decode("utf-8", "replace")))
        try:
            obj = strict_loads(cap.stdout)
        except StrictJSONError as exc:
            raise Refusal("docker-unavailable", "unreadable inspect output: %s" % exc)
        return obj if isinstance(obj, dict) else None
    return inspect


def _read_regular(paths: PathPolicy, base_real: str, path: str, max_bytes: int, what: str) -> bytes:
    """Read a regular file that really lies under `base_real`, checking the opened inode itself."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    except OSError as exc:
        raise Refusal("path-denied", "cannot read %s: %s" % (what, exc.strerror))
    try:
        real = os.readlink("/proc/self/fd/%d" % fd)
        if not under(real, base_real) or not paths.allowed(real):
            raise Refusal("path-denied", "%s is outside the allowed directory" % what)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise Refusal("path-denied", "%s is not a regular file" % what)
        if st.st_size > max_bytes:
            raise Refusal("path-denied", "%s is larger than %d bytes" % (what, max_bytes))
        data = os.read(fd, max_bytes + 1)
        if len(data) > max_bytes:
            raise Refusal("path-denied", "%s is larger than %d bytes" % (what, max_bytes))
        return data
    finally:
        os.close(fd)


def _prepare_build(cfg: Any, paths: PathPolicy, d: dockerg.Docker) -> Dict[str, Any]:
    ctx = d.info["context"]
    fd, ctx_real = paths.open_dir(ctx, "docker build context")
    os.fchdir(fd)
    os.close(fd)
    df = d.info["dockerfile"] or os.path.join(ctx_real, "Dockerfile")
    rel = os.path.relpath(os.path.realpath(df), ctx_real)
    data = _read_regular(paths, ctx_real, "./" + rel, cfg.dockerfile_max_bytes, "Dockerfile")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise Refusal("dockerfile-denied", "Dockerfile is not valid UTF-8")
    composecheck.scan_dockerfile(text)
    flags = [a for a in d.canonical[1:-1] if not a.startswith("--file=")]
    return {"args": ["build"] + flags + ["--file=-", "."], "stdin": data}


def _prepare_cp(paths: PathPolicy, d: dockerg.Docker) -> Dict[str, Any]:
    host = d.info["host_path"]
    fd, rel = paths.pin_host_path(host, "docker cp host path")
    os.fchdir(fd)
    os.close(fd)
    return {"args": [rel if a == host else a for a in d.canonical], "stdin": None}


def _compose_files(cfg: Any, paths: PathPolicy, info: Dict[str, Any], cwd_real: str) -> Dict[str, Any]:
    files: List[str] = list(info["files"])
    if not files:
        for name in COMPOSE_NAMES:
            cand = os.path.join(cwd_real, name)
            if os.path.isfile(cand):
                files = [os.path.realpath(cand)]
                break
        if not files:
            raise Refusal("compose-denied", "compose: no compose file found in the working directory (use -f)")
    pdir = info["project_dir"] or (cwd_real if not info["files"] else os.path.dirname(files[0]))
    return {"files": files, "pdir": pdir}


def _prepare_compose(cfg: Any, paths: PathPolicy, d: dockerg.Docker, docker: str, env: Dict[str, str],
                     cwd_real: str, tmp: str) -> Dict[str, Any]:
    info = d.info
    sel = _compose_files(cfg, paths, info, cwd_real)
    pfd, pdir = paths.open_dir(sel["pdir"], "compose project directory")
    os.fchdir(pfd)
    os.close(pfd)
    project = info["project"] or re.sub(r"[^a-z0-9_-]", "", os.path.basename(pdir).lower()) or "project"
    if not dockerg.PROJECT_RE.match(project):
        raise Refusal("compose-denied", "compose: cannot derive a valid project name (use -p)")
    copies: List[str] = []
    for i, f in enumerate(sel["files"]):
        data = _read_regular(paths, "/", f, cfg.compose_max_bytes, "compose file")
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            raise Refusal("compose-unsupported-yaml", "compose file is not valid UTF-8")
        composecheck.scan_raw_compose(text)
        composecheck.check_env_files(text, pdir, paths)
        path = os.path.join(tmp, "in-%d.yaml" % i)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        copies.append(path)
    base = ["compose", "--project-directory", pdir, "--project-name", project, "--env-file", "/dev/null"]
    prof: List[str] = []
    for p in info["profiles"]:
        prof += ["--profile", p]
    cmd = [docker] + base + prof + [a for c in copies for a in ("-f", c)] + ["config", "--no-env-resolution", "--format", "json"]
    cap = executor.capture(cmd, env, 60, cfg.compose_max_bytes * 4)
    if cap.code != 0 or cap.truncated:
        raise Refusal("compose-invalid", "compose config failed: %s" % cap.stderr[:400].decode("utf-8", "replace").strip())
    try:
        model = strict_loads(cap.stdout)
    except StrictJSONError as exc:
        raise Refusal("compose-invalid", "compose config output unreadable: %s" % exc)
    composecheck.validate_model(model, paths, cfg)
    for name, svc in (model.get("services") or {}).items():
        build = svc.get("build")
        if build:
            bctx = build if isinstance(build, str) else build.get("context")
            bdf = "Dockerfile" if isinstance(build, str) else (build.get("dockerfile") or "Dockerfile")
            if bctx and "dockerfile_inline" not in (build if isinstance(build, dict) else {}):
                breal = os.path.realpath(bctx)
                text = _read_regular(paths, breal, os.path.join(bctx, bdf), cfg.dockerfile_max_bytes,
                                     "Dockerfile of service %s" % name).decode("utf-8", "replace")
                composecheck.scan_dockerfile(text)
    if info["sub"] in ("down", "stop", "restart", "rm", "up"):
        guard_compose_project(cfg, docker, env, project, make_inspect(cfg, docker, env))
    resolved = json.dumps(model, separators=(",", ":")).encode("utf-8")
    if len(resolved) > cfg.compose_max_bytes:
        raise Refusal("compose-denied", "compose: resolved model exceeds %d bytes" % cfg.compose_max_bytes)
    rpath = os.path.join(tmp, "resolved.json")
    fd = os.open(rpath, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as fh:
        fh.write(resolved)
    return {"args": base + prof + ["-f", rpath, info["sub"]] + info["sub_args"], "stdin": None, "project": project}


def handle_audit(cfg: Any, stdin: IO[bytes]) -> None:
    raw = stdin.read(65537)
    if len(raw) > 65536:
        raise Refusal("bad-request", "audit entry too large")
    try:
        obj = strict_loads(raw)
    except StrictJSONError as exc:
        raise Refusal("bad-request", "audit entry invalid: %s" % exc)
    if not isinstance(obj, dict):
        raise Refusal("bad-request", "audit entry must be an object")
    line = json.dumps(auditmod.redact_obj(obj), separators=(",", ":"), sort_keys=True)
    warn = auditmod.append_file(cfg.audit_file, line, cfg.audit_min_free_bytes)
    if warn:
        raise Refusal("audit-failed", warn)


def main(argv: Optional[List[str]] = None, stdin: Optional[IO[bytes]] = None, stdout: Optional[IO[bytes]] = None,
         stderr: Optional[IO[bytes]] = None, environ: Optional[Dict[str, str]] = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    environ = dict(os.environ) if environ is None else environ
    stdin = stdin or sys.stdin.buffer
    out = stdout or sys.stdout.buffer
    err = stderr or sys.stderr.buffer
    state: Dict[str, Any] = {"code": 0, "denied": False, "truncated": False, "reason": None}
    tmp: Optional[str] = None

    def say(msg: str) -> None:
        err.write((msg.rstrip("\n") + "\n").encode("utf-8", "replace"))
        err.flush()

    audit_mode = argv == ["--audit"]
    try:
        if argv and not audit_mode:
            raise Refusal("bad-request", "rx-docker takes no arguments")
        try:
            cfg = configmod.load(configmod.config_path(environ))
        except ConfigError as exc:
            raise Refusal("config-invalid", "broker configuration is invalid: %s" % exc)
        if audit_mode:
            handle_audit(cfg, stdin)
            return 0
        req = parse_request(read_body(stdin, cfg.max_request_bytes), cfg.max_argv, cfg.max_arg_len)
        if req.verb is not None or req.argv[0] != "docker":
            raise Refusal("bad-request", "rx-docker only runs docker requests")
        paths = PathPolicy(cfg.project_dirs, cfg.excluded_paths, cfg.bind_owner_uids)
        env = docker_env(cfg)
        docker = executor.find_binary(cfg, "docker")
        home = cfg.docker_home_dir if os.path.isdir(cfg.docker_home_dir) else "/"
        cwd_real = home
        if req.cwd is not None:
            fd, cwd_real = paths.open_dir(req.cwd, "cwd")
            os.fchdir(fd)
            os.close(fd)
        else:
            os.chdir(home)                     # root-owned; never an rxuser-writable cwd
        inspect = make_inspect(cfg, docker, env)
        ctx = dockerg.DockerCtx(cfg, paths, cwd_real if req.cwd is not None else None, inspect)
        d = dockerg.validate(req.argv[1:], ctx)
        d = d._replace(canonical=resolve_ids(d, inspect, ctx))
        if d.verb == "build":
            prep = _prepare_build(cfg, paths, d)
        elif d.verb == "cp":
            prep = _prepare_cp(paths, d)
        elif d.verb.startswith("compose "):
            tmp = tempfile.mkdtemp(prefix="rx-compose-")
            prep = _prepare_compose(cfg, paths, d, docker, env, cwd_real, tmp)
        else:
            prep = {"args": d.canonical, "stdin": None}
        watcher: Optional[poststart.PostStart] = None
        if d.verb in ("run", "create"):
            tmp = tmp or tempfile.mkdtemp(prefix="rx-docker-")
            cidfile = os.path.join(tmp, "cid")
            prep["args"] = [prep["args"][0], "--cidfile=" + cidfile] + prep["args"][1:]
            watcher = poststart.PostStart(docker, env, paths, poststart.cidfile_reader(cidfile))
        elif d.verb == "compose up":
            watcher = poststart.PostStart(docker, env, paths, poststart.compose_ids(docker, env, prep["project"]))
        if watcher is not None:
            watcher.start()
        try:
            res = executor.run([docker] + prep["args"], env, out, err, cfg.timeout_for("docker " + d.verb),
                               cfg.max_output_bytes, stdin=prep["stdin"])
        finally:
            if watcher is not None:
                watcher.finish()
        state.update(code=res.code, truncated=res.truncated)
        if watcher is not None and watcher.mismatch:
            raise Refusal("post-start-mismatch", watcher.mismatch)
        if res.timed_out:
            say("rx-docker: docker %s exceeded its time limit and was killed" % d.verb)
        elif res.truncated:
            say("rx-docker: output exceeded %d bytes and was cut" % cfg.max_output_bytes)
    except Refusal as exc:
        state.update(code=126, denied=True, reason=exc.reason)
        say("rx-docker: refused (%s): %s" % (exc.reason, exc.message))
    except Exception as exc:
        state.update(code=125, denied=False, reason="internal-error")
        say("rx-docker: internal error: %s: %s" % (type(exc).__name__, exc))
    finally:
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)
    if audit_mode:
        return 1 if state["reason"] else 0
    out.write(trailer_line(state["code"], state["denied"], state["truncated"], state["reason"]))
    out.flush()
    return 0
