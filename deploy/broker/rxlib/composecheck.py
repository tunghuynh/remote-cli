"""Content checks run only by rx-docker: raw compose text, the resolved compose model, Dockerfiles."""
from __future__ import annotations

import os
import re
from typing import Any, Dict, List

from .errors import Refusal
from .paths import PathPolicy

_RAW_KEYS = re.compile(r"""(?mi)(?:^[ \t-]*|[{,][ \t]*)["']?(include|extends)["']?[ \t]*:""")
_URLISH = re.compile(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*://|git@|github\.com/|gitlab\.com/|docker-image:|oci:)")


def _deny(msg: str) -> Refusal:
    return Refusal("compose-denied", "compose: " + msg)


def _unsupported(msg: str) -> Refusal:
    return Refusal("compose-unsupported-yaml", "compose file is outside the supported YAML subset: " + msg)


_TAG = re.compile(r"(?m)(?:^|[\s\[{,:-])![^\s]")
_ANCHOR = re.compile(r"(?m)(?:^|[\s\[{,:-])[&*][A-Za-z0-9_]")
_MERGE = re.compile(r"(?m)(?:^|[\s,{])<<[ \t]*:")
_EXPLICIT = re.compile(r"(?m)^[ \t-]*\?(?:[ \t]|$)")


def scan_raw_compose(text: str) -> None:
    """Accept a compose file only if it fits a conservative YAML subset, then check the keys that matter.

    We do not parse YAML with regexes: everything that lets a key be spelled in a way the key check could
    miss (escapes, tags, anchors and aliases, merge keys, explicit keys, BOM, tabs, odd control characters)
    is refused outright. `docker compose config` flattens include/extends, so they are caught here, BEFORE
    it runs (remote includes would be fetched during config). False positives are accepted.
    """
    if not text.isascii():
        raise _unsupported("non-ASCII characters or a BOM")
    if "\t" in text or "\\" in text:
        raise _unsupported("tabs or backslashes")
    if any(ord(c) < 32 and c != "\n" for c in text.replace("\r\n", "\n")):
        raise _unsupported("control characters")
    if _TAG.search(text):
        raise _unsupported("tags (!)")
    if _ANCHOR.search(text) or _MERGE.search(text):
        raise _unsupported("anchors, aliases or merge keys")
    if _EXPLICIT.search(text):
        raise _unsupported("explicit keys (?)")
    m = _RAW_KEYS.search(text)
    if m:
        raise _deny("'%s' is not allowed" % m.group(1).lower())


def env_file_paths(text: str) -> List[str]:
    """Paths named by `env_file:` in a (subset-checked) compose file, so they can be checked BEFORE
    `docker compose config` reads them as root. Anything unclear is refused."""
    lines = text.splitlines()
    out: List[str] = []

    def clean(v: str) -> str:
        v = v.split(" #")[0].strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        if not v or any(c in v for c in "${}[]&*!|>"):
            raise _unsupported("env_file value %r cannot be checked" % v[:60])
        return v

    for i, line in enumerate(lines):
        m = re.match(r"^(\s*)(?:-\s+)?env_file\s*:\s*(.*)$", line)
        if not m:
            continue
        indent, rest = len(m.group(1)), m.group(2).split(" #")[0].strip()
        if rest in ("", "null", "~"):
            if rest:
                continue
            j = i + 1
            while j < len(lines):
                l = lines[j]
                st = l.strip()
                if not st or st.startswith("#"):
                    j += 1
                    continue
                ind = len(l) - len(l.lstrip())
                if ind < indent or (ind == indent and not st.startswith("-")):
                    break
                item = st[1:].strip() if st.startswith("-") else st
                km = re.match(r"^([A-Za-z_]+)\s*:\s*(.*)$", item)
                if km:
                    if km.group(1) == "path":
                        out.append(clean(km.group(2)))
                elif item:
                    out.append(clean(item))
                j += 1
        elif rest.startswith("["):
            if not rest.endswith("]"):
                raise _unsupported("multi-line env_file list")
            out.extend(clean(x) for x in rest[1:-1].split(",") if x.strip())
        elif rest.startswith("{"):
            raise _unsupported("flow mapping for env_file")
        else:
            out.append(clean(rest))
    return out


def check_env_files(text: str, project_dir: str, paths: PathPolicy) -> None:
    for p in env_file_paths(text):
        full = p if p.startswith("/") else os.path.join(project_dir, p)
        _path_ok(paths, os.path.normpath(full), "env_file")


ALLOWED_TOP = {"name", "services", "volumes", "networks", "secrets", "configs", "version"}
ALLOWED_SERVICE = {
    "image", "build", "command", "entrypoint", "environment", "env_file", "container_name", "depends_on",
    "restart", "ports", "expose", "volumes", "networks", "labels", "healthcheck", "working_dir", "user",
    "hostname", "domainname", "stdin_open", "tty", "init", "stop_signal", "stop_grace_period", "tmpfs",
    "read_only", "ulimits", "mem_limit", "memswap_limit", "mem_reservation", "cpus", "cpu_shares",
    "cpu_quota", "cpu_period", "cpuset", "pids_limit", "shm_size", "dns", "dns_search", "extra_hosts",
    "profiles", "scale", "platform", "pull_policy", "deploy", "external_links", "links", "configs",
    "secrets", "group_add", "annotations", "network_mode", "pid", "ipc", "uts", "cgroup",
    "mac_address", "attach",
}
ALLOWED_BUILD = {"context", "dockerfile", "dockerfile_inline", "args", "target", "labels", "tags",
                 "platforms", "no_cache", "pull", "additional_contexts", "shm_size"}
ALLOWED_DEPLOY = {"replicas", "resources", "restart_policy", "update_config", "rollback_config", "labels",
                  "mode", "endpoint_mode"}
_SOCKETS = ("docker.sock", "containerd.sock", "podman.sock")


def _is_empty(v: Any) -> bool:
    return v in (None, "", [], {}, False)


def _check_ns(service: str, key: str, value: Any) -> None:
    """pid/ipc/uts/cgroup/network_mode: only unshared (private) settings are accepted."""
    if value is None or value == "":
        return
    ok = {"network_mode": ("bridge", "none", "default"), "ipc": ("private", "shareable"),
          "cgroup": ("private",)}.get(key, ())
    if value in ok:
        return
    if key == "network_mode" and isinstance(value, str) and value.startswith("service:"):
        return
    raise _deny("service %s: %s=%r is not allowed" % (service, key, value))


def _path_ok(paths: PathPolicy, value: Any, what: str) -> None:
    if not isinstance(value, str) or not value.startswith("/") or _URLISH.match(value):
        raise _deny("%s must be an absolute path inside a project dir (got %r)" % (what, str(value)[:80]))
    real = os.path.realpath(value)
    if not paths.allowed(real) or any(real.endswith(s) for s in _SOCKETS):
        raise _deny("%s %s is outside the project dirs" % (what, value))
    try:
        paths.strict(value, what)
    except Refusal as exc:
        raise _deny(exc.message)


def _check_volume_entry(paths: PathPolicy, svc: str, entry: Any, top_volumes: Dict[str, Any]) -> None:
    if isinstance(entry, str):
        parts = entry.split(":")
        if len(parts) == 1:
            return
        src = parts[0]
        if src[:1] in ("/", ".", "~", "$"):
            _path_ok(paths, src, "service %s bind source" % svc)
        return
    if not isinstance(entry, dict):
        raise _deny("service %s: unreadable volume entry" % svc)
    typ = entry.get("type")
    if typ == "bind":
        _path_ok(paths, entry.get("source"), "service %s bind source" % svc)
    elif typ == "volume":
        if not _is_empty(entry.get("source")) and entry["source"] not in top_volumes and not entry.get("external"):
            raise _deny("service %s: volume %r is not declared" % (svc, entry["source"]))
    elif typ != "tmpfs":
        raise _deny("service %s: volume type %r is not allowed" % (svc, typ))


_NET_BAD = ("host", "none", "bridge")


def _net_name_bad(name: Any) -> bool:
    n = str(name or "")
    return n in _NET_BAD or n.startswith(("container:", "service:"))


def validate_model(model: Any, paths: PathPolicy, cfg: Any = None) -> None:
    """Validate the fully resolved compose model (dict from `docker compose config --format json`)."""
    if not isinstance(model, dict):
        raise _deny("model is not an object")
    for key in model:
        if key not in ALLOWED_TOP and not str(key).startswith("x-"):
            raise _deny("top-level key %r is not allowed" % key)
    top_volumes = model.get("volumes") or {}
    for name, vol in top_volumes.items():
        vol = vol or {}
        if not _is_empty(vol.get("driver_opts")):
            raise _deny("volume %s: driver_opts are not allowed" % name)
        if vol.get("driver") not in (None, "", "local"):
            raise _deny("volume %s: driver %r is not allowed" % (name, vol.get("driver")))
    for name, net in (model.get("networks") or {}).items():
        net = net or {}
        if not _is_empty(net.get("driver_opts")):
            raise _deny("network %s: driver_opts are not allowed" % name)
        if net.get("driver") not in (None, "", "bridge"):
            raise _deny("network %s: driver %r is not allowed" % (name, net.get("driver")))
        real_name = net.get("name") or name
        if _net_name_bad(real_name) or _net_name_bad(name):
            raise _deny("network %s: the name %r reaches a host or shared network" % (name, real_name))
        if net.get("external"):
            allowed = list(getattr(cfg, "compose_external_networks", []) or [])
            if real_name not in allowed:
                raise _deny("external network %r is not in compose_external_networks" % real_name)
    for kind in ("secrets", "configs"):
        for name, obj in (model.get(kind) or {}).items():
            obj = obj or {}
            if "file" in obj:
                _path_ok(paths, obj["file"], "%s %s file" % (kind, name))
    for name, svc in (model.get("services") or {}).items():
        if not isinstance(svc, dict):
            raise _deny("service %s is not an object" % name)
        for key in svc:
            if key not in ALLOWED_SERVICE and not str(key).startswith("x-"):
                raise _deny("service %s: key %r is not allowed" % (name, key))
        if cfg is not None and cfg.require_nonroot_user:
            u = str(svc.get("user", "")).split(":")[0]
            if u in ("", "root", "0") or (u.isdigit() and int(u) == 0):
                raise _deny("service %s needs a non-root user (require_nonroot_user is on)" % name)
        _check_ns(name, "network_mode", svc.get("network_mode"))
        for key in ("pid", "ipc", "uts", "cgroup"):
            _check_ns(name, key, svc.get(key))
        build = svc.get("build")
        if build is not None:
            if isinstance(build, str):
                build = {"context": build}
            if not isinstance(build, dict):
                raise _deny("service %s: unreadable build" % name)
            for key in build:
                if key not in ALLOWED_BUILD:
                    raise _deny("service %s: build.%s is not allowed" % (name, key))
            _path_ok(paths, build.get("context"), "service %s build context" % name)
            df = build.get("dockerfile")
            if df is not None and (not isinstance(df, str) or df.startswith("/") or ".." in df.split("/") or _URLISH.match(df)):
                raise _deny("service %s: build.dockerfile must be a relative path inside the context" % name)
            if "dockerfile_inline" in build:
                scan_dockerfile(str(build["dockerfile_inline"]))
            for cname, cval in (build.get("additional_contexts") or {}).items():
                if isinstance(cval, str) and cval.startswith("/"):
                    _path_ok(paths, cval, "service %s additional context" % name)
                elif not isinstance(cval, str) or _URLISH.match(cval) and not cval.startswith("docker-image://"):
                    raise _deny("service %s: additional context %s is not allowed" % (name, cname))
        deploy = svc.get("deploy")
        if deploy:
            for key in deploy:
                if key not in ALLOWED_DEPLOY:
                    raise _deny("service %s: deploy.%s is not allowed" % (name, key))
            if (((deploy.get("resources") or {}).get("reservations") or {}).get("devices")):
                raise _deny("service %s: device reservations are not allowed" % name)
        for entry in svc.get("volumes") or []:
            _check_volume_entry(paths, name, entry, top_volumes)
        env_file = svc.get("env_file")
        if env_file:
            for ef in (env_file if isinstance(env_file, list) else [env_file]):
                path = ef.get("path") if isinstance(ef, dict) else ef
                _path_ok(paths, path, "service %s env_file" % name)
        for key in ("configs", "secrets"):
            for ref in svc.get(key) or []:
                src = ref.get("source") if isinstance(ref, dict) else ref
                if src not in (model.get(key) or {}):
                    raise _deny("service %s: undeclared %s %r" % (name, key, src))


_DF_REFUSED_RUN = ("--mount", "--security", "--network")


def _logical_lines(text: str) -> List[str]:
    """Dockerfile instructions with continuations joined; comment and blank lines inside a continuation
    are dropped, as the Docker parser does."""
    out: List[str] = []
    cur: Any = None
    for raw in text.splitlines():
        st = raw.strip()
        if cur is not None:
            if not st or st.startswith("#"):
                continue
            body = raw.rstrip()
            if body.endswith("\\"):
                cur += " " + body[:-1]
            else:
                out.append(cur + " " + body)
                cur = None
            continue
        if st.startswith("#"):
            continue
        body = raw.rstrip()
        if body.endswith("\\"):
            cur = body[:-1]
        else:
            out.append(body)
    if cur is not None:
        out.append(cur)
    return out


def scan_dockerfile(text: str) -> None:
    """Refuse custom frontends and privileged RUN options. Conservative; run on the exact bytes built."""
    text = text.lstrip("\ufeff")
    if re.search(r"(?mi)^\s*#\s*syntax\s*=", text):
        raise Refusal("dockerfile-denied", "Dockerfile: '# syntax=' custom frontends are not allowed")
    if re.search(r"(?mi)^\s*#\s*escape\s*=", text):
        raise Refusal("dockerfile-denied", "Dockerfile: '# escape=' is not allowed")
    for line in _logical_lines(text):
        words = line.strip().split()
        if words and words[0].upper() == "ONBUILD":
            words = words[1:]
        if not words or words[0].upper() != "RUN":
            continue
        for w in words[1:]:
            if not w.startswith("--"):
                break
            if w.split("=", 1)[0] in _DF_REFUSED_RUN:
                raise Refusal("dockerfile-denied", "Dockerfile: RUN %s is not allowed" % w.split("=", 1)[0])
