"""Broker configuration: one JSON file, validated, fail closed."""
from __future__ import annotations

import os
import stat
from typing import Any, Dict, List

from .errors import ConfigError
from .jsonio import StrictJSONError, strict_loads

DEFAULT_CONFIG_PATH = "/etc/remotecli/broker.json"

DEFAULTS: Dict[str, Any] = {
    "project_dirs": [],
    "excluded_paths": [
        "/etc/remotecli", "/home", "/root", "/var/lib/docker", "/var/lib/remotecli",
        "/var/log/remotecli", "/usr/local/lib/remotecli-broker",
    ],
    "protected_containers": ["remotecli*", "cloudcli*"],
    "max_request_bytes": 65536,
    "max_argv": 64,
    "max_arg_len": 4096,
    "max_output_bytes": 1048576,
    "timeout_seconds": 120,
    "verb_timeouts": {"wrangler dev": 900},
    "policy_dir": "/etc/remotecli/policy.d",
    "policy_owner_uids": [0],
    "policy_admins": ["dev"],
    "audit_file": "/var/log/remotecli/rx-audit.jsonl",
    "audit_min_free_bytes": 52428800,
    "audit_direct": False,
    "audit_command": ["sudo", "-n", "/usr/bin/python3", "-I", "-S",
                      "/usr/local/lib/remotecli-broker/rx-docker", "--audit"],
    "logger_bin": "logger",
    "rate_limit_per_minute": 120,
    "rate_state_file": "/var/lib/remotecli/rx/rate.json",
    "path": "/usr/local/bin:/usr/bin:/bin",
    "binaries": {},
    "child_env": {},
    "home_dir": "/var/lib/remotecli/home",
    "docker_home_dir": "/var/lib/remotecli/docker-home",
    "forge_hosts": ["github.com", "gitlab.com"],
    "allow_output_templating": False,
    "protected_images": ["remotecli*", "cloudcli*"],
    "require_nonroot_user": False,
    "compose_external_networks": [],
    "bind_owner_uids": [],
    "stdin_timeout_seconds": 10,
    "scratch_dir": "/var/lib/remotecli/scratch",
    "docker_config_dir": "/var/lib/remotecli/docker-config",
    "rx_docker_command": ["sudo", "-n", "/usr/bin/python3", "-I", "-S",
                          "/usr/local/lib/remotecli-broker/rx-docker"],
    "rx_docker_env": {},
    "authorized_keys_file": "/etc/remotecli/authorized_keys.rx",
    "wrangler_dev_ports": [8787, 8799],
    "compose_max_bytes": 262144,
    "dockerfile_max_bytes": 1048576,
}

# Always excluded, whatever the config says (the config can only add to this list).
ALWAYS_EXCLUDED = ["/etc", "/home", "/root", "/proc", "/sys", "/dev", "/boot", "/run", "/var/run",
                   "/var/lib/docker", "/usr/local/lib/remotecli-broker"]

# Directories that may never be a project dir (nor contain an excluded path as a whole).
_FORBIDDEN_ROOTS = {"/", "/etc", "/var", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot",
                    "/dev", "/proc", "/sys", "/run", "/root", "/home", "/opt", "/tmp", "/u01"}

_INT_LIMITS = {
    "max_request_bytes": (1024, 8 * 1024 * 1024),
    "max_argv": (1, 1024),
    "max_arg_len": (16, 1024 * 1024),
    "max_output_bytes": (1024, 1 << 30),
    "timeout_seconds": (1, 86400),
    "audit_min_free_bytes": (0, 1 << 40),
    "rate_limit_per_minute": (1, 100000),
    "compose_max_bytes": (1024, 8 * 1024 * 1024),
    "dockerfile_max_bytes": (1024, 8 * 1024 * 1024),
    "stdin_timeout_seconds": (1, 600),
}
_STR_LISTS = ("project_dirs", "excluded_paths", "protected_containers", "policy_admins", "forge_hosts",
              "protected_images", "compose_external_networks")
_CMD_LISTS = ("audit_command", "rx_docker_command")
_STR_MAPS = ("binaries", "child_env", "rx_docker_env")


def _is_str_list(v: Any) -> bool:
    return isinstance(v, list) and all(isinstance(i, str) for i in v)


def _norm_abs(path: str, what: str) -> str:
    if not path.startswith("/") or "\x00" in path:
        raise ConfigError("%s must be an absolute path: %r" % (what, path))
    norm = os.path.normpath(path)
    if norm != path.rstrip("/") and path != "/":
        raise ConfigError("%s must be normalised (no '..', '.', '//'): %r" % (what, path))
    return norm


def _under(path: str, base: str) -> bool:
    return path == base or path.startswith(base.rstrip("/") + "/")


class Config:
    def __init__(self, data: Dict[str, Any]) -> None:
        self.data = data
        for k, v in data.items():
            setattr(self, k, v)

    def timeout_for(self, verb_key: str) -> int:
        return int(self.verb_timeouts.get(verb_key, self.timeout_seconds))  # type: ignore[attr-defined]


def validate(raw: Dict[str, Any]) -> Config:
    unknown = set(raw) - set(DEFAULTS)
    if unknown:
        raise ConfigError("unknown config keys: %s" % ", ".join(sorted(unknown)))
    data = dict(DEFAULTS)
    data.update(raw)
    for key in _STR_LISTS:
        if not _is_str_list(data[key]):
            raise ConfigError("%s must be a list of strings" % key)
    for key in _CMD_LISTS:
        if not _is_str_list(data[key]) or not data[key]:
            raise ConfigError("%s must be a non-empty list of strings" % key)
    for key in _STR_MAPS:
        m = data[key]
        if not isinstance(m, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in m.items()):
            raise ConfigError("%s must be an object of strings" % key)
    vt = data["verb_timeouts"]
    if not isinstance(vt, dict) or not all(isinstance(k, str) and isinstance(v, int) and not isinstance(v, bool)
                                           and 1 <= v <= 86400 for k, v in vt.items()):
        raise ConfigError("verb_timeouts must map strings to seconds (1..86400)")
    for key, (lo, hi) in _INT_LIMITS.items():
        v = data[key]
        if not isinstance(v, int) or isinstance(v, bool) or not lo <= v <= hi:
            raise ConfigError("%s must be an integer in [%d, %d]" % (key, lo, hi))
    for key in ("policy_dir", "audit_file", "rate_state_file", "path", "home_dir", "scratch_dir",
                "docker_config_dir", "authorized_keys_file", "logger_bin"):
        if not isinstance(data[key], str) or not data[key]:
            raise ConfigError("%s must be a non-empty string" % key)
    for key in ("audit_direct", "allow_output_templating", "require_nonroot_user"):
        if not isinstance(data[key], bool):
            raise ConfigError("%s must be boolean" % key)
    if not isinstance(data["docker_home_dir"], str) or not data["docker_home_dir"].startswith("/"):
        raise ConfigError("docker_home_dir must be an absolute path")
    bo = data["bind_owner_uids"]
    if not isinstance(bo, list) or not all(isinstance(u, int) and not isinstance(u, bool) for u in bo):
        raise ConfigError("bind_owner_uids must be a list of integers")
    uids = data["policy_owner_uids"]
    if not isinstance(uids, list) or not uids or not all(isinstance(u, int) and not isinstance(u, bool) for u in uids):
        raise ConfigError("policy_owner_uids must be a non-empty list of integers")
    ports = data["wrangler_dev_ports"]
    if (not isinstance(ports, list) or len(ports) != 2
            or not all(isinstance(p, int) and not isinstance(p, bool) and 1024 <= p <= 65535 for p in ports)
            or ports[0] > ports[1]):
        raise ConfigError("wrangler_dev_ports must be [low, high] within 1024..65535")

    excluded: List[str] = [_norm_abs(p, "excluded_paths entry") for p in data["excluded_paths"]]
    excluded += [p for p in ALWAYS_EXCLUDED if p not in excluded]
    projects: List[str] = []
    for p in data["project_dirs"]:
        n = _norm_abs(p, "project_dirs entry")
        if n in _FORBIDDEN_ROOTS or n.count("/") < 2:
            raise ConfigError("project dir too broad: %s" % n)
        real = os.path.realpath(n)
        for ex in excluded:
            exr = os.path.realpath(ex)
            if _under(real, exr):
                raise ConfigError("project dir %s is inside excluded path %s" % (n, ex))
        projects.append(n)
    data["project_dirs"] = projects
    data["excluded_paths"] = excluded
    return Config(data)


def load(path: str) -> Config:
    """Load and validate the config; any problem raises ConfigError (callers fail closed)."""
    try:
        st = os.lstat(path)
    except OSError as exc:
        raise ConfigError("cannot stat config %s: %s" % (path, exc)) from exc
    if not stat.S_ISREG(st.st_mode):
        raise ConfigError("config %s is not a regular file" % path)
    if st.st_mode & 0o022:
        raise ConfigError("config %s is group/world writable" % path)
    if st.st_uid not in (0, os.geteuid()):
        raise ConfigError("config %s has an unexpected owner" % path)
    try:
        with open(path, "rb") as fh:
            raw = strict_loads(fh.read(1 << 20))
    except (OSError, StrictJSONError) as exc:
        raise ConfigError("cannot read config %s: %s" % (path, exc)) from exc
    if not isinstance(raw, dict):
        raise ConfigError("config must be a JSON object")
    return validate(raw)


def config_path(environ: Dict[str, str]) -> str:
    """Root instances ignore the environment; others may use RX_CONFIG (sshd and sudo clean the env)."""
    if os.geteuid() != 0 and environ.get("RX_CONFIG"):
        return environ["RX_CONFIG"]
    return DEFAULT_CONFIG_PATH
