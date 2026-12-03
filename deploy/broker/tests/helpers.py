"""Shared fixtures: a throw-away broker environment with fake host binaries on a private PATH."""
from __future__ import annotations

import io
import json
import os
import shutil
import stat
import sys
import tempfile
import unittest
from typing import Any, Dict, List, NamedTuple, Optional
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from rxlib import broker, config as configmod, dockerd, jsonio  # noqa: E402

FAKE = """#!/bin/sh
LOG=%(log)s
{ printf '%%s' "$(basename "$0")"; for a in "$@"; do printf '\\037%%s' "$a"; done; printf '\\n'; } >> "$LOG"
SIDE=%(dir)s/$(basename "$0").sh
[ -f "$SIDE" ] && . "$SIDE"
echo "fake-ok"
"""
DOCKER_DEFAULT = 'if [ "$1" = inspect ]; then echo "Error: No such object" >&2; exit 1; fi\n'
DEFAULT_POLICY = os.path.join(ROOT, "policy.default.json")
RX_DOCKER = os.path.join(ROOT, "rx-docker")


class Result(NamedTuple):
    out: bytes
    err: bytes
    rc: int
    trailer: Optional[Dict[str, Any]]
    body: bytes


class Env:
    """Directories, config, fake binaries. Everything lives under one temp dir removed on cleanup."""

    def __init__(self, tc: unittest.TestCase, config: Optional[Dict[str, Any]] = None, policy: bool = True) -> None:
        self.tc = tc
        self.root = os.path.realpath(tempfile.mkdtemp(prefix="rxt-"))
        tc.addCleanup(shutil.rmtree, self.root, True)
        tc.addCleanup(os.chdir, ROOT)      # the broker fchdir()s in-process
        j = lambda *p: os.path.join(self.root, *p)  # noqa: E731
        self.proj, self.proj2, self.bin = j("proj"), j("proj2"), j("bin")
        self.keys = os.path.join(self.proj, "keys")
        self.policy_dir, self.log = j("policy.d"), j("calls.log")
        self.audit_file, self.cfg_path = j("audit.jsonl"), j("broker.json")
        self.logger_log = j("logger.log")
        for d in (self.proj, self.proj2, self.bin, self.keys, self.policy_dir, j("scratch"), j("home"), j("dc"), j("dhome")):
            os.makedirs(d)
        for d in (self.proj, self.proj2, self.keys):
            os.chmod(d, 0o755)
        os.chmod(self.policy_dir, 0o755)
        for name in ("gh", "glab", "wrangler"):
            self.fake(name)
        self.fake("docker", DOCKER_DEFAULT)
        self.write_exec(os.path.join(self.bin, "logger"), '#!/bin/sh\necho "$@" >> %s\n' % self.logger_log)
        if policy:
            shutil.copy(DEFAULT_POLICY, os.path.join(self.policy_dir, "00-default.json"))
            os.chmod(os.path.join(self.policy_dir, "00-default.json"), 0o644)
        cfg: Dict[str, Any] = {
            "project_dirs": [self.proj, self.proj2], "excluded_paths": [self.keys],
            "path": "%s:/usr/bin:/bin" % self.bin, "policy_dir": self.policy_dir,
            "policy_owner_uids": [os.getuid()], "audit_file": self.audit_file, "audit_direct": True,
            "audit_min_free_bytes": 0, "logger_bin": os.path.join(self.bin, "logger"),
            "rate_state_file": j("rate.json"), "home_dir": j("home"), "scratch_dir": j("scratch"),
            "docker_config_dir": j("dc"), "docker_home_dir": j("dhome"), "authorized_keys_file": j("authorized_keys"),
            "rx_docker_command": [sys.executable, "-I", "-S", RX_DOCKER],
            "rx_docker_env": {"RX_CONFIG": self.cfg_path},
            "protected_containers": ["remotecli*"],
        }
        cfg.update(config or {})
        self.config = cfg
        self.write_config()

    def write_config(self) -> None:
        with open(self.cfg_path, "w") as fh:
            json.dump(self.config, fh)
        os.chmod(self.cfg_path, 0o644)

    @staticmethod
    def write_exec(path: str, text: str) -> None:
        with open(path, "w") as fh:
            fh.write(text)
        os.chmod(path, 0o755)

    def fake(self, name: str, behaviour: Optional[str] = None) -> None:
        self.write_exec(os.path.join(self.bin, name), FAKE % {"log": self.log, "dir": self.bin})
        if behaviour is not None:
            with open(os.path.join(self.bin, name + ".sh"), "w") as fh:
                fh.write(behaviour)

    def calls(self) -> List[List[str]]:
        if not os.path.exists(self.log):
            return []
        with open(self.log) as fh:
            return [line.rstrip("\n").split("\x1f") for line in fh if line.strip()]

    def policy_file(self, name: str, rules: List[Dict[str, Any]]) -> str:
        path = os.path.join(self.policy_dir, name)
        with open(path, "w") as fh:
            json.dump({"version": 1, "rules": rules}, fh)
        os.chmod(path, 0o644)
        return path

    def call(self, req: Any, environ: Optional[Dict[str, str]] = None) -> Result:
        raw = req if isinstance(req, bytes) else json.dumps(req).encode("utf-8")
        out, err = io.BytesIO(), io.BytesIO()
        env = {"RX_CONFIG": self.cfg_path}
        env.update(environ or {})
        with mock.patch.object(configmod, "DEFAULT_CONFIG_PATH", self.cfg_path):
            rc = broker.main([], io.BytesIO(raw), out, err, env)
        data = out.getvalue()
        parsed = jsonio.parse_trailer(data)
        trailer = parsed[1] if parsed else None
        body = data[:parsed[0]] if parsed else data
        return Result(data, err.getvalue(), rc, trailer, body)

    def argv(self, *argv: str, cwd: Optional[str] = None) -> Result:
        req: Dict[str, Any] = {"v": 1, "argv": list(argv)}
        if cwd is not None:
            req["cwd"] = cwd
        return self.call(req)

    def audit_lines(self) -> List[Dict[str, Any]]:
        if not os.path.exists(self.audit_file):
            return []
        with open(self.audit_file) as fh:
            return [json.loads(l) for l in fh if l.strip()]


def is_root() -> bool:
    return os.geteuid() == 0
