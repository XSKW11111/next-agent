"""Durable operation receipts and bounded, descriptor-relative publication."""

import codecs
import errno
import fcntl
import hashlib
import json
import os
import secrets
import sqlite3
import stat
from contextlib import contextmanager

from confinement import Failure, revision

CHUNK = 65536


def authorize(workspace, name, args):
    path = args.get("path")
    if not workspace.allowed(path):
        raise Failure("denied")
    expected = args.get("expectedRevision")
    edit = name == "edit_file"
    required = {"path", "oldText", "newText", "expectedRevision"} if edit else {"path", "content"}
    if "expectedRevision" in args:
        required.add("expectedRevision")
        if not isinstance(expected, str) or len(expected) != 64:
            raise Failure("invalid_argument")
    if set(args) != required:
        raise Failure("invalid_argument")
    fields = ["oldText", "newText"] if edit else ["content"]
    if any(type(args[key]) is not str or "\0" in args[key] for key in fields):
        raise Failure("invalid_argument")
    if sum(len(args[key].encode()) for key in fields) > CHUNK or (edit and not args["oldText"]):
        raise Failure("invalid_argument")
    operations = workspace.config["operations"]
    if expected is None:
        if "create" not in operations:
            raise Failure("denied")
    elif "update" not in operations or workspace.config.get("cooperativeWrites") is not True:
        raise Failure("denied")
    if edit and "read_file" not in workspace.config["tools"]:
        raise Failure("denied")


def stream_edit(source, staged, old, new):
    # Keep the last len(old)-1 bytes so a boundary match is examined exactly
    # once. Advance one byte after a hit to detect overlapping occurrences.
    decoder = codecs.getincrementaldecoder("utf-8")()
    pending = b""
    matched = False
    for block in iter(lambda: source.read(CHUNK), b""):
        if b"\0" in block:
            raise Failure("invalid_argument")
        decoder.decode(block)
        window = pending + block
        end = max(0, len(window) - len(old) + 1)
        position = window.find(old)
        if position >= 0:
            if matched or window.find(old, position + 1) >= 0:
                raise Failure("ambiguous_match")
            matched = True
            staged.write(window[:position])
            staged.write(new)
            staged.write(window[position + len(old):])
            # Retain overlap solely to check uniqueness, never emit it twice.
            pending = window[end:]
            break
        staged.write(window[:end])
        pending = window[end:]
    if not matched:
        raise Failure("no_match")
    for block in iter(lambda: source.read(CHUNK), b""):
        if b"\0" in block:
            raise Failure("invalid_argument")
        decoder.decode(block)
        window = pending + block
        if old in window:
            raise Failure("ambiguous_match")
        pending = window[-(len(old) - 1):] if len(old) > 1 else b""
        staged.write(block)
    decoder.decode(b"", final=True)


@contextmanager
def stage(parent):
    name = ".next-agent-" + secrets.token_hex(20)
    fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
    try:
        with os.fdopen(fd, "w+b") as handle:
            yield name, handle
    finally:
        try:
            os.unlink(name, dir_fd=parent)
        except FileNotFoundError:
            pass  # A successful replacement consumed the staging name.


def verify_revision(source, expected):
    if revision(source) != expected:
        raise Failure("conflict")


def publish(workspace, args):
    path = args["path"]
    directory, name = os.path.split(path)
    expected = args.get("expectedRevision")
    with workspace.directory(directory) as parent, stage(parent) as (temporary, staged):
        if expected is not None:
            with workspace.file(path) as source:
                identity = os.fstat(source.fileno())
                verify_revision(source, expected)
                if "oldText" in args:
                    stream_edit(source, staged, args["oldText"].encode(), args["newText"].encode())
                else:
                    staged.write(args["content"].encode())
                os.fchmod(staged.fileno(), stat.S_IMODE(identity.st_mode) & 0o777)
        else:
            staged.write(args["content"].encode())
        staged.flush()
        os.fsync(staged.fileno())
        result = {"path": path, "revision": revision(staged)}
        with workspace.directory(directory) as current:
            if not os.path.samestat(os.fstat(current), os.fstat(parent)):
                raise Failure("conflict")
            workspace.verify(staged.fileno(), os.path.join(directory, temporary))
            if expected is None:
                try:
                    existing = os.stat(name, dir_fd=parent, follow_symlinks=False)
                except FileNotFoundError:
                    existing = None
                if existing is not None:
                    if not stat.S_ISREG(existing.st_mode) or existing.st_nlink != 1:
                        raise Failure("denied")
                    raise Failure("conflict")
                workspace.check()
                try:
                    os.link(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
                except FileExistsError as error:
                    raise Failure("conflict") from error
            else:
                # All sessions share the executor lock. A non-cooperating editor
                # could still save between this final check and rename on Darwin.
                with workspace.file(path) as current_source:
                    verify_revision(current_source, expected)
                    if not os.path.samestat(identity, os.fstat(current_source.fileno())):
                        raise Failure("conflict")
                workspace.check()
                os.replace(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
            os.fsync(parent)
        return result


def record(workspace, name, args, database):
    operation = hashlib.sha256(workspace.config["operationId"].encode()).hexdigest()
    payload = [workspace.identity, workspace.binding, workspace.scope, name, args]
    fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    database.execute("CREATE TABLE IF NOT EXISTS receipts "
                     "(operation TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT)")
    previous = database.execute("SELECT fingerprint, response FROM receipts WHERE operation = ?",
                                (operation,)).fetchone()
    if previous:
        if previous[0] != fingerprint:
            raise Failure("denied")
        if previous[1] is None:
            raise Failure("outcome_unknown")
        return json.loads(previous[1])
    # An interrupted publication can affect later writes under different
    # operation IDs. Only the trusted operator may reconcile that receipt.
    if database.execute("SELECT 1 FROM receipts WHERE response IS NULL LIMIT 1").fetchone():
        raise Failure("outcome_unknown")

    # Commit uncertainty *before* publication. A crash cannot authorize a
    # second write, even when an editor later changes the destination again.
    with database:
        database.execute("INSERT INTO receipts VALUES (?, ?, NULL)", (operation, fingerprint))
    try:
        result = publish(workspace, args)
    except Failure as error:
        result = {"error": str(error)}
    except FileNotFoundError:
        result = {"error": "conflict"}
    except UnicodeError:
        result = {"error": "invalid_argument"}
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOTDIR, errno.EACCES, errno.EPERM):
            result = {"error": "denied"}
        else:
            raise Failure("outcome_unknown") from error
    with database:
        database.execute("UPDATE receipts SET response = ? WHERE operation = ?",
                         (json.dumps(result), operation))
    return result


def mutate(workspace, name, args):
    authorize(workspace, name, args)
    # The key inode is published once for the lifetime of this private store.
    # Locking it avoids racing two separate lock-file creators on Darwin.
    lock = os.open("cursor.key", os.O_RDWR | os.O_NOFOLLOW, dir_fd=workspace.state)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        workspace.check()
        database = sqlite3.connect(os.path.join(workspace.config["state"], "receipts.sqlite3"))
        try:
            database.execute("PRAGMA synchronous = FULL")
            return record(workspace, name, args, database)
        finally:
            database.close()
    finally:
        os.close(lock)
