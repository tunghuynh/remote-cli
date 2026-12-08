"""Post-start verification of containers created by rx-docker.

The grammar checks arguments before docker runs; dockerd then resolves bind sources itself, so a path swapped
in between can slip through. After the container exists we read what docker really recorded and remove the
container if it is not what the grammar would have allowed. This NARROWS the window (the container is usually
caught before or just after it starts); it does not close it.
"""
from __future__ import annotations

import json
import os
import threading
from typing import Any, Callable, Dict, List, Optional

from . import executor
from .paths import PathPolicy

SOCKETS = ("docker.sock", "containerd.sock", "podman.sock", "cri-dockerd.sock")


def problems(info: Dict[str, Any], paths: PathPolicy) -> List[str]:
    hc = info.get("HostConfig") or {}
    out: List[str] = []
    nm = str(hc.get("NetworkMode") or "")
    if nm == "host" or nm.startswith("container:"):
        out.append("network mode %s" % nm)
    if hc.get("Privileged"):
        out.append("privileged")
    for key in ("PidMode", "IpcMode", "UTSMode", "UsernsMode", "CgroupnsMode"):
        v = str(hc.get(key) or "")
        if v == "host" or v.startswith("container:"):
            out.append("%s %s" % (key, v))
    for key in ("CapAdd", "Devices", "SecurityOpt"):
        if hc.get(key):
            out.append("%s set" % key)
    for m in info.get("Mounts") or []:
        src = str(m.get("Source") or "")
        if any(src.endswith(s) for s in SOCKETS) or any(s in str(m.get("Destination") or "") for s in SOCKETS):
            out.append("runtime socket mount %s" % src)
        elif m.get("Type") == "bind" and not paths.allowed(os.path.realpath(src)):
            out.append("bind source %s is outside the project dirs" % src)
    return out


class PostStart:
    """Polls for new containers while docker runs and once more afterwards; removes any that fail."""

    def __init__(self, docker: str, env: Dict[str, str], paths: PathPolicy,
                 find_ids: Callable[[], List[str]], interval: float = 0.25) -> None:
        self.docker, self.env, self.paths, self.find_ids, self.interval = docker, env, paths, find_ids, interval
        self.mismatch: Optional[str] = None
        self._seen: set = set()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._loop, daemon=True)

    def _inspect(self, cid: str) -> Optional[Dict[str, Any]]:
        cap = executor.capture([self.docker, "inspect", "--type=container", cid], self.env, 20, 1 << 20)
        if cap.code != 0:
            return None
        try:
            data = json.loads(cap.stdout.decode("utf-8"))
        except ValueError:
            return None
        return data[0] if isinstance(data, list) and data and isinstance(data[0], dict) else None

    def check_once(self) -> None:
        try:
            ids = self.find_ids()
        except Exception:
            return
        for cid in ids:
            if cid in self._seen:
                continue
            info = self._inspect(cid)
            if info is None:
                continue
            self._seen.add(cid)
            bad = problems(info, self.paths)
            if bad:
                executor.capture([self.docker, "rm", "-f", cid], self.env, 30, 1 << 16)
                if self.mismatch is None:
                    self.mismatch = "container %s removed after start: %s" % (cid[:12], "; ".join(bad))

    def _loop(self) -> None:
        while not self._stop.is_set():
            self.check_once()
            self._stop.wait(self.interval)

    def start(self) -> None:
        self._thread.start()

    def finish(self) -> None:
        self._stop.set()
        self._thread.join(timeout=30)
        self.check_once()


def cidfile_reader(path: str) -> Callable[[], List[str]]:
    def read() -> List[str]:
        try:
            with open(path, "r") as fh:
                cid = fh.read(200).strip()
        except OSError:
            return []
        return [cid] if cid else []
    return read


def compose_ids(docker: str, env: Dict[str, str], project: str) -> Callable[[], List[str]]:
    def read() -> List[str]:
        cap = executor.capture([docker, "ps", "-aq", "--no-trunc", "--filter",
                                "label=com.docker.compose.project=" + project], env, 20, 1 << 20)
        return cap.stdout.decode("utf-8", "replace").split() if cap.code == 0 else []
    return read
