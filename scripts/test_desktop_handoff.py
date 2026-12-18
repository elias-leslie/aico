"""Only reviewed files and validated version numbers can reach the shared handoff."""
import hashlib
import io
import json
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

import desktop_handoff as h


class Handoff(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.data = self.root / "docs"
        self.data.mkdir()
        for name in h.POLICY["files"]:
            if name == "PROJECT-PRIMER.md":
                continue
            shutil.copyfile(h.DOCS / name, self.data / name)
        self.pin = "12.13.0"

    def repo(self, project, *args):
        if args[0] == "rev-parse":
            return b"a" * 40
        if args[-1].endswith("pipeline/.python-version"):
            return b"3.14.10"
        if args[-1].endswith("docs/PROJECT-PRIMER.md"):
            return b"Public summary"
        self.assertTrue(args[-1].endswith(":web/package.json"))
        return json.dumps({"name": "seeyousunday-web", "packageManager": "pnpm@" + self.pin,
                           "engines": {"node": "24.x"}, "private": "unwanted"}).encode()

    def test_only_approved_content(self):
        digest = hashlib.sha256(b"Public summary").hexdigest()
        with patch.object(h, "git", self.repo), patch.dict(h.POLICY["files"], {"PROJECT-PRIMER.md": digest}):
            (self.data / "extra.txt").write_text("unwanted")
            data = h.build(self.root, self.data)
            self.assertEqual(data, h.build(self.root, self.data))
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                self.assertEqual(z.namelist(), ["START-HERE.txt", "PROJECT-PRIMER.md", "CHECKS.txt"])
                self.assertNotIn(b"unwanted", data)
            self.pin = "12.14.0"
            self.assertNotEqual(data, h.build(self.root, self.data))
            self.pin = "12.13.0+unwanted"
            with self.assertRaises(ValueError):
                h.build(self.root, self.data)
            self.pin = "12.13.0"
            (self.data / "CHECKS.txt").write_text("unwanted")
            with self.assertRaises(ValueError):
                h.build(self.root, self.data)

    def test_unchanged_mismatch_then_refresh_and_read_back(self):
        folder = self.root / ".config/aico"
        folder.mkdir(parents=True)
        (folder / "team-drive.json").write_text(json.dumps({"projects": {"seeyousunday": {"folderId": "team"}}}))
        data = [b"old"]
        writes = []

        def run(cmd, **kwargs):
            config_copy = Path(kwargs["env"]["RCLONE_CONFIG"])
            self.assertNotEqual(config_copy, config)
            self.assertEqual(config_copy.stat().st_mode & 0o777, 0o600)
            config_copy.write_text("changed by provider")
            if cmd[1] == "copyto":
                writes.append(cmd)
                data[0] = Path(cmd[2]).read_bytes()
            output = json.dumps([{"ID": "zip", "Path": h.POLICY["name"]}]).encode() if cmd[1] == "lsjson" else data[0]
            return CompletedProcess(cmd, 0, stdout=output)

        config = self.root / "fake.conf"
        config.touch(mode=0o600)
        config.write_text("test-only")
        real_sync = h.sync
        def isolated(data, folder, file_id, root, original):
            return real_sync(data, folder, file_id, root, config)
        with patch.object(Path, "home", return_value=self.root), patch("subprocess.run", run), \
                patch.object(h, "sync", isolated):
            for pair in [("team", "different"), ("changed", "zip")]:
                with self.assertRaises(ValueError):
                    h.refresh(b"new", *pair)
            self.assertEqual(h.refresh(b"old", "team", "zip"), "unchanged")
            self.assertEqual(writes, [])
            self.assertEqual(h.refresh(b"new", "team", "zip"), "updated")
            self.assertEqual(h.refresh(b"new", "team", "zip"), "unchanged")
            self.assertEqual(len(writes), 1)
            self.assertEqual(config.read_text(), "test-only")


if __name__ == "__main__":
    unittest.main()
