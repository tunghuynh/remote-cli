"""Project-dir confinement for cwd and host paths.

TOCTOU choice: directories are opened first (O_DIRECTORY), the *opened inode's* real path is read from
/proc/self/fd/N and checked, and the process then fchdir()s into that same fd. A symlink swapped in after
the check cannot redirect us. Where a host path must be handed to docker as text, we hand over a path
relative to the pinned directory ("./name" or "."), never an absolute path that could be re-resolved.
Residual: bind-mount sources are resolved again by dockerd itself (see docs).
"""
from __future__ import annotations

import os
import stat
from typing import Callable, List, Optional, Sequence, Tuple

from .errors import Refusal


def under(path: str, base: str) -> bool:
    return path == base or path.startswith(base.rstrip("/") + "/")


class PathPolicy:
    def __init__(self, project_dirs: List[str], excluded: List[str], owner_uids: Sequence[int] = ()) -> None:
        self.project_cfg = [os.path.normpath(p) for p in project_dirs]
        self.owner_uids = list(owner_uids)
        self.project = [os.path.realpath(p) for p in project_dirs]
        self.excluded = [os.path.realpath(p) for p in excluded]

    def allowed(self, real: str) -> bool:
        return (any(under(real, p) for p in self.project)
                and not any(under(real, e) for e in self.excluded))

    def check_real(self, real: str, what: str) -> str:
        if not self.allowed(real):
            raise Refusal("path-denied", "%s is outside the allowed project directories" % what)
        return real

    def resolve(self, path: str, base: Optional[str], what: str) -> str:
        """realpath() of `path` (relative paths are taken against `base`), confined."""
        if "\x00" in path or not path:
            raise Refusal("path-denied", "%s is not a valid path" % what)
        if not path.startswith("/"):
            if base is None:
                raise Refusal("path-denied", "%s must be an absolute path" % what)
            path = os.path.join(base, path)
        trailing = path.endswith("/") and path != "/"
        real = self.check_real(os.path.realpath(path), what)
        return real + "/" if trailing and real != "/" else real

    def strict(self, path: str, what: str) -> str:
        """Swap-resistant check for paths that dockerd or compose will resolve again (bind sources, cp
        destinations, build contexts, compose files and the paths inside them).

        Rule: starting at the project dir entry, EVERY existing component must be a real file or directory
        (no symlink, also none reached through '..'), none may be world-writable, and when `bind_owner_uids`
        is configured each must be owned by one of those uids. This removes static symlink tricks; it cannot
        stop a writer who swaps a component after this check (see docs: the race stays open).
        """
        if ".." in path.split("/"):
            raise Refusal("path-denied", "%s must not contain '..'" % what)
        norm = os.path.normpath(path)
        for cfg_dir, real in zip(self.project_cfg + self.project, self.project + self.project):
            if under(norm, cfg_dir):
                expected = real + norm[len(cfg_dir):]
                break
        else:
            raise Refusal("path-denied", "%s is outside the allowed project directories" % what)
        if os.path.realpath(path) != expected:
            raise Refusal("path-denied", "%s goes through a symlink or '..'; give the real path" % what)
        cur = real
        rel = expected[len(real):].strip("/")
        for comp in ([""] + (rel.split("/") if rel else [])):
            cur = os.path.join(cur, comp) if comp else cur
            try:
                st = os.lstat(cur)
            except FileNotFoundError:
                break
            if stat.S_ISLNK(st.st_mode):
                raise Refusal("path-denied", "%s: %s is a symlink" % (what, cur))
            if comp and st.st_mode & 0o002:
                raise Refusal("path-denied", "%s: %s is world-writable" % (what, cur))
            if comp and self.owner_uids and st.st_uid not in self.owner_uids:
                raise Refusal("path-denied", "%s: %s has an untrusted owner" % (what, cur))
        return expected

    def resolve_strict(self, path: str, base: Optional[str], what: str) -> str:
        real = self.resolve(path, base, what)
        if not path.startswith("/"):
            path = os.path.join(base or "/", path)
        got = self.strict(path.rstrip("/") or "/", what)
        return got + "/" if real.endswith("/") and got != "/" else got

    def open_dir(self, path: str, what: str = "directory",
                 _after_open: Optional[Callable[[], None]] = None) -> Tuple[int, str]:
        """Open a directory and verify the opened inode lies inside the project dirs."""
        if "\x00" in path or not path.startswith("/"):
            raise Refusal("path-denied", "%s must be an absolute path" % what)
        try:
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        except OSError as exc:
            raise Refusal("path-denied", "cannot open %s: %s" % (what, exc.strerror))
        try:
            if _after_open is not None:
                _after_open()
            real = os.readlink("/proc/self/fd/%d" % fd)
            self.check_real(real, what)
        except BaseException:
            os.close(fd)
            raise
        return fd, real

    def pin_host_path(self, path: str, what: str) -> Tuple[int, str]:
        """Pin the directory that holds (or is) `path`. Returns (dirfd, relative arg to pass on).

        An existing final component that is a symlink is refused. fchdir(dirfd) before use.
        """
        if path == "-":
            raise Refusal("path-denied", "%s: '-' is not allowed" % what)
        if path.endswith("/") or (os.path.isdir(path) and not os.path.islink(path)):
            fd, _ = self.open_dir(path.rstrip("/") or "/", what)
            return fd, "."
        parent, name = os.path.split(path)
        if name in ("", ".", ".."):
            raise Refusal("path-denied", "%s is not a valid path" % what)
        fd, _ = self.open_dir(parent, what)
        try:
            try:
                st = os.lstat(name, dir_fd=fd)
            except FileNotFoundError:
                st = None
            if st is not None and stat.S_ISLNK(st.st_mode):
                raise Refusal("path-denied", "%s is a symlink" % what)
        except BaseException:
            os.close(fd)
            raise
        return fd, "./" + name
