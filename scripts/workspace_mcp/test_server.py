import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


def digest(content):
    return hashlib.sha256(content).hexdigest()


class ExecutorTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name).resolve()
        self.root = self.base / "project"
        self.root.mkdir()
        self.state = self.base / "state"
        self.state.mkdir(mode=0o700)
        self.file = self.root / "example.txt"
        self.file.write_bytes(b"old")
        identity = self.root.stat()
        self.config = dict(
            root=str(self.root), dev=str(identity.st_dev), ino=str(identity.st_ino),
            state=str(self.state), binding="grant", operationId="one",
            expiresAt=4102444800000, scope="", cooperativeWrites=True, operations=["create", "update"],
            tools=["write_file", "edit_file", "read_file"],
            schemas={name: {"type": "object"} for name in ["write_file", "edit_file", "read_file"]},
        )

    def call(self, name="write_file", **args):
        requests = [
            {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}},
            {"method": "notifications/initialized"},
            {"id": 2, "method": "tools/list"},
            {"id": 3, "method": "tools/call", "params": {"name": name, "arguments": args}},
        ]
        result = subprocess.run(
            [sys.executable, "-I", "-B", str(Path(__file__).with_name("server.py"))],
            input="".join(json.dumps(dict(request, jsonrpc="2.0")) + "\n" for request in requests),
            text=True, capture_output=True, timeout=10,
            env={"WORKSPACE_MCP": json.dumps(self.config)},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        init, catalog, reply = [json.loads(line)["result"] for line in result.stdout.splitlines()]
        self.assertEqual(init["protocolVersion"], "2025-11-25")
        self.assertEqual([tool["name"] for tool in catalog["tools"]], self.config["tools"])
        response = json.loads(reply["content"][0]["text"])
        self.assertEqual(reply["isError"], "error" in response)
        return response

    def test_restart_recovers_receipt_without_rewriting(self):
        args = dict(path="report", content="first")
        receipt = self.call(**args)
        self.assertEqual(receipt["revision"], digest(b"first"))
        report = self.root / "report"
        report.write_bytes(b"editor")
        self.assertEqual(self.call(**args), receipt)
        self.assertEqual(report.read_bytes(), b"editor")
        self.assertEqual(self.call(path="another", content="x"), {"error": "denied"})
        self.config["operationId"] = "two"
        self.assertEqual(self.call(**args), {"error": "conflict"})

    def test_edit_cross_chunk_and_preserve_exact_bytes(self):
        prefix = b"x" * 65535
        original = prefix + "水\r\n".encode()
        self.file.write_bytes(original)
        result = self.call("edit_file", path=self.file.name, oldText="水", newText="é",
                           expectedRevision=digest(original))
        expected = prefix + "é\r\n".encode()
        self.assertEqual(result["revision"], digest(expected))
        self.assertEqual(self.file.read_bytes(), expected)

    def test_overlapping_and_late_duplicate(self):
        for index, original in enumerate([b"aaa", b"aa" + b"x" * 300000 + b"aa"]):
            self.config["operationId"] = str(index)
            self.file.write_bytes(original)
            result = self.call("edit_file", path=self.file.name, oldText="aa", newText="b",
                               expectedRevision=digest(original))
            self.assertEqual(result, {"error": "ambiguous_match"})
            self.assertEqual(self.file.read_bytes(), original)

    def test_denials(self):
        (self.root / "link").symlink_to(self.base)
        (self.root / "alias").symlink_to(self.file)
        (self.root / "ok").mkdir()
        os.link(self.file, self.root / "hard")
        for path in ("link/new", "alias", "hard", "~/notes", "C:/notes", "C:notes", ".git/config", ".ENV.local", "../foo",
                     str(self.base / "new"), "ok//example", "ok/../foo"):
            with self.subTest(path=path):
                self.config["operationId"] = path
                self.assertEqual(self.call(path=path, content="bad"), {"error": "denied"})
        self.config.update(scope="ok", operationId="scoped")
        self.assertEqual(self.call(path="ok-other", content="bad"), {"error": "denied"})
        self.config.update(scope="", cooperativeWrites=True, operations=["update"], operationId="update")
        self.assertEqual(self.call(path="new", content="bad"), {"error": "denied"})
        self.assertFalse((self.base / "new").exists())
        self.assertEqual(self.file.read_bytes(), b"old")

    def test_root_replacement_and_timeout(self):
        self.root.rename(self.base / "old")
        self.root.mkdir()
        self.assertEqual(self.call(path="new", content="bad"), {"error": "workspace_unavailable"})
        self.config.update(ino=str(self.root.stat().st_ino), expiresAt=1)
        self.assertEqual(self.call(path="new", content="bad"), {"error": "denied"})

    def test_conflicts_and_payload_limits(self):
        self.assertEqual(self.call(path=self.file.name, expectedRevision=digest(b"stale"),
                                   content="bad"), {"error": "conflict"})
        self.config["operationId"] = "big"
        self.assertEqual(self.call(path=self.file.name, expectedRevision=digest(b"old"),
                                   content="x" * 65537), {"error": "invalid_argument"})
        self.assertEqual(self.file.read_bytes(), b"old")

    def test_operator_opt_in_and_scoped_file(self):
        self.config.update(cooperativeWrites=False, tools=["write_file"])
        args = dict(path=self.file.name, content="new", expectedRevision=digest(b"old"))
        self.assertEqual(self.call(**args), {"error": "denied"})
        nested = self.root / "dir"
        nested.mkdir()
        self.config.update(scope="dir/only", operationId="child")
        receipt = self.call(path="dir/only", content="scoped")
        self.assertEqual(receipt["revision"], digest(b"scoped"))
        self.assertEqual(self.call(path="dir/sibling", content="bad"), {"error": "denied"})

    def test_crash_before_receipt(self):
        from confinement import Workspace
        from mutations import mutate

        args = dict(path=self.file.name, content="new", expectedRevision=digest(b"old"))
        rename = os.replace

        def crash(*paths, **kwargs):
            rename(*paths, **kwargs)
            raise SystemExit()

        with Workspace(self.config) as workspace, patch("os.replace", crash), self.assertRaises(SystemExit):
            mutate(workspace, "write_file", args)
        self.assertEqual(self.file.read_bytes(), b"new")
        self.file.write_bytes(b"old")
        self.assertEqual(self.call(**args), {"error": "outcome_unknown"})
        self.config["operationId"] = "fresh-request"
        self.assertEqual(self.call(path="other", content="later"), {"error": "outcome_unknown"})
        self.assertFalse((self.root / "other").exists())
        self.assertEqual(self.file.read_bytes(), b"old")

    def test_editor_save_during_stage(self):
        from confinement import Workspace
        from mutations import mutate

        sync = os.fsync

        def save(fd):
            self.file.write_bytes(b"editor")
            sync(fd)

        args = dict(path=self.file.name, content="new", expectedRevision=digest(b"old"))
        with Workspace(self.config) as workspace, patch("os.fsync", save):
            result = mutate(workspace, "write_file", args)
        self.assertEqual(result, {"error": "conflict"})
        self.assertEqual(self.file.read_bytes(), b"editor")
        self.assertEqual(list(self.root.iterdir()), [self.file])

    def test_concurrent_replacement(self):
        from concurrent.futures import ThreadPoolExecutor

        requests = [dict(self.config, operationId=str(index)) for index in range(2)]
        def race(config):
            instance = ExecutorTest()
            instance.config = config
            return instance.call(path=self.file.name, content=config["operationId"],
                                 expectedRevision=digest(b"old"))

        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(race, requests))
        self.assertEqual(results.count({"error": "conflict"}), 1, results)
        self.assertIn({"path": self.file.name, "revision": digest(self.file.read_bytes())}, results)
