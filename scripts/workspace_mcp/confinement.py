"""Darwin local executor. Resolve names through pinned directories at each use."""

import fcntl
import hashlib
import os
import secrets
import stat
import sys
import time
from contextlib import contextmanager

DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
BLOCKED = {".git", ".hg", ".svn", ".ssh", ".aws", ".gnupg", ".config", ".npmrc",
           ".netrc", ".gitconfig", ".docker", ".kube", ".codex", ".claude",
           "id_rsa", "id_ed25519", "credentials", "credentials.json"}


class Failure(Exception):
    """Only these codes cross the process boundary."""


def revision(handle):
    original = handle.tell()
    handle.seek(0)
    digest = hashlib.sha256()
    for block in iter(lambda: handle.read(65536), b""):
        digest.update(block)
    handle.seek(original)
    return digest.hexdigest()


def safe_name(name):
    folded = name.casefold()
    return (name not in ("", ".", "..", "~") and "\\" not in name and ":" not in name
            and name.isprintable() and folded not in BLOCKED
            and not folded.startswith((".env", ".next-agent-", ".git", ".ssh"))
            and not folded.endswith((".pem", ".key", ".p12", ".pfx"))
            and len(os.fsencode(name)) <= 255)


def actual_path(fd):
    # Verify the kernel's spelling too. Case-insensitive aliases must not
    # bypass subtree grants or exclusions on a default APFS volume.
    return os.fsdecode(fcntl.fcntl(fd, fcntl.F_GETPATH, bytes(1024)).split(b"\0", 1)[0])


def open_directory(path):
    if not isinstance(path, str) or not os.path.isabs(path) or path.startswith("//"):
        raise Failure("workspace_unavailable")
    fd = os.open("/", DIRECTORY)
    try:
        for part in path[1:].split("/"):
            if part in ("", ".", ".."):
                raise Failure("workspace_unavailable")
            child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        if actual_path(fd) != path:
            raise Failure("workspace_unavailable")
        return fd
    except BaseException:
        os.close(fd)
        raise


def load_secret(state):
    # Publish complete key bytes to all processes, even on concurrent first use.
    name = "cursor.key"
    try:
        fd = os.open(name, READ, dir_fd=state)
    except FileNotFoundError:
        fd = None
    if fd is not None:
        return read_secret(fd)
    temporary = secrets.token_hex(16)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=state)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(secrets.token_bytes(32))
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.link(temporary, name, src_dir_fd=state, dst_dir_fd=state)
        except FileExistsError:
            pass  # Another executor already published the shared key.
    finally:
        os.unlink(temporary, dir_fd=state)
    return read_secret(os.open(name, READ, dir_fd=state))


def read_secret(fd):
    with os.fdopen(fd, "rb") as stream:
        key = stream.read(33)
        if len(key) != 32:
            raise Failure("workspace_unavailable")
        return key


class Workspace:
    def __init__(self, config):
        self.config = config
        self.scope = config["scope"]
        self.binding = config["binding"]
        self.path = config["root"]
        self.secret = None
        self.expires = config["expiresAt"]
        self.identity = (config["dev"], config["ino"])
        self.root = self.state = None

    def __enter__(self):
        if sys.platform != "darwin" or not self.binding or not self.config["operationId"]:
            raise Failure("workspace_unavailable")
        try:
            self.root = open_directory(self.path)
            self.check()
            self.state = open_directory(self.config["state"])
            info = os.fstat(self.state)
            if "stateDev" in self.config and (self.config["stateDev"], self.config["stateIno"]) != (
                    str(info.st_dev), str(info.st_ino)):
                raise Failure("workspace_unavailable")
            if (info.st_uid != os.getuid() or info.st_mode & 0o077
                    or os.path.commonpath([self.path, self.config["state"]]) == self.path):
                raise Failure("workspace_unavailable")
            self.secret = load_secret(self.state)
            if self.scope and not self.allowed(self.scope):
                raise Failure("denied")
            return self
        except OSError as error:
            self.__exit__()
            raise Failure("workspace_unavailable") from error
        except BaseException:
            self.__exit__()
            raise

    def __exit__(self, *unused):
        for fd in (self.root, self.state):
            if fd is not None:
                os.close(fd)

    def check(self):
        if type(self.expires) is not int or time.time_ns() // 1000000 >= self.expires:
            raise Failure("denied")
        info = os.fstat(self.root)
        if ((str(info.st_dev), str(info.st_ino)) != self.identity
                or actual_path(self.root) != self.path):
            raise Failure("workspace_unavailable")

    def allowed(self, path):
        return (isinstance(path, str) and len(path) <= 4096
                and (not self.scope or path == self.scope or path.startswith(self.scope + "/"))
                and all(safe_name(part) for part in path.split("/")))

    def verify(self, fd, path):
        info = os.fstat(fd)
        if (info.st_dev != os.fstat(self.root).st_dev
                or actual_path(fd) != self.path + "/" + path
                or not (stat.S_ISDIR(info.st_mode)
                        or (stat.S_ISREG(info.st_mode) and info.st_nlink == 1))):
            raise Failure("denied")

    @contextmanager
    def directory(self, path):
        self.check()
        if path and not self.allowed(path) and not self.scope.startswith(path + "/"):
            raise Failure("denied")
        fd = os.dup(self.root)
        try:
            prefix = ""
            for part in path.split("/") if path else ():
                child = os.open(part, DIRECTORY, dir_fd=fd)
                os.close(fd)
                fd = child
                prefix = os.path.join(prefix, part)
                self.verify(fd, prefix)
            yield fd
        finally:
            os.close(fd)

    @contextmanager
    def file(self, path):
        if not self.allowed(path):
            raise Failure("denied")
        parent, name = os.path.split(path)
        with self.directory(parent) as fd:
            if not stat.S_ISREG(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
                raise Failure("denied")
            with os.fdopen(os.open(name, READ, dir_fd=fd), "rb") as source:
                self.verify(source.fileno(), path)
                yield source
                self.verify(source.fileno(), path)
                self.check()

    def entries(self, path="", max_depth=64):
        # Deterministic traversal with a hard cap on both sorting and recursion.
        remaining = 50000

        def walk(path, depth):
            nonlocal remaining
            if depth > max_depth:
                return
            if depth > 64:
                raise Failure("scan_limit")
            with self.directory(path) as fd:
                names = []
                with os.scandir(fd) as entries:
                    for entry in entries:
                        remaining -= 1
                        if remaining < 0:
                            raise Failure("scan_limit")
                        if safe_name(entry.name):
                            names.append(entry.name)
                for name in sorted(names):
                    child = os.path.join(path, name)
                    try:
                        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                        if stat.S_ISDIR(info.st_mode):
                            with self.directory(child):
                                yield child, "directory"
                            yield from walk(child, depth + 1)
                        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                            with self.file(child):
                                yield child, "file"
                    except (PermissionError, FileNotFoundError):
                        continue

        start = path or self.scope
        if start:
            if not self.allowed(start):
                raise Failure("denied")
            try:
                with self.file(start):
                    yield start, "file"
                return
            except Failure as error:
                if str(error) != "denied":
                    raise
                # It may be a directory. Its descriptor is checked by walk.
        yield from walk(start, 1)
