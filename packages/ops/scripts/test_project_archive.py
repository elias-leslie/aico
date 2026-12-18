"""Synthetic project snapshots only. Never touch real backup stores."""
import io
import os
import sqlite3
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import project_archive as engine


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "repo"
        self.archive = self.root.parent / "snapshot.tar"
        self.dest = self.root.parent / "restore"
        self.data = self.root / "data"
        self.data.mkdir(parents=True)
        self.item = self.data / "inventory.txt"
        self.item.write_bytes(b"approved")
        self.config = (self.root, ["data", "pending"], ["data/inventory.txt"])

    def capture(self):
        return engine.capture(*self.config, self.archive)

    def test_scope_private_modes_git_and_roundtrip(self):
        git = ["git", "-C", self.root]
        # Do not allow ambient Git configuration to attach a fixture to the owner checkout.
        with patch.dict(os.environ, {"PATH": os.environ["PATH"], "HOME": str(self.root.parent)}, clear=True):
            subprocess.run([*git, "init", "-q", "--template="], check=True)
            subprocess.run([*git, "-c", "user.name=Fixture", "-c", "user.email=a@example.invalid",
                            "commit", "--allow-empty", "-qm", "fixture"], check=True)
            revision = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()
        (self.root / "outside").write_bytes(b"outside")
        (self.root / "node_modules").symlink_to(self.data, target_is_directory=True)
        (self.data / "cache").mkdir()
        (self.data / "cache/node_modules").symlink_to(self.data, target_is_directory=True)
        (self.data / "run.sh").write_bytes(b"echo done")
        (self.data / "run.sh").chmod(0o755)
        for name in [".env.local", "keys/a.pem", "oauth/credentials.json", "secrets/account",
                     ".git/config", "credentials", "node_modules/package/loader.js", "id_ed25519",
                     "ＳＥＣＲＥＴＳ/config.txt", "personal-ApiKey.json", "  .ENV.production",
                     "Settings/serviceAccountKey.json", "oauth2.json", "Account/Access_TOKEN.txt",
                     "My Personal Secret.json", "private.pem.backup", "token.txt"]:
            path = self.data / name
            if not path.parent.exists():
                path.parent.mkdir(parents=True)
            if not path.exists():
                path.write_bytes(b"excluded")
        receipt = self.capture()
        self.assertEqual(receipt["revision"], revision)
        self.assertEqual(receipt["files"], 2)
        self.assertNotIn(b"excluded", self.archive.read_bytes())
        self.assertEqual(self.archive.stat().st_mode & 0o777, 0o600)
        self.assertEqual(engine.restore(self.archive, self.dest), receipt)
        self.assertEqual((self.dest / "data/run.sh").stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.dest / "data/inventory.txt").read_bytes(), b"approved")
        self.assertFalse((self.dest / "outside").exists())

    def test_selected_source_and_ignored_private_entries_are_distinct(self):
        keep = ["src/auth.ts", "src/env.ts", "src/auth/index.ts", "src/auth/login.tsx",
                "src/auth/styles.css", ".gitignore", "src/.editorconfig", "src/nested/.gitattributes"]
        excluded = ["src/auth.json", "src/auth/settings.json", "src/env.production",
                    "src/legacyApiKey.json", "src/personalSecrets.json", "src/GitHubOAuthToken.txt",
                    "src/backupAccessToken", "src/ownerCredentials.json", "src/sshPrivateKey.txt",
                    "src/CUSTOMToken.json", "src/auth/prod.env.ts", "src/.env.production",
                    "src/config/apiKeyBackup.js", "src/clientSecret.json", "src/auth/private.pem",
                    "src/auth/local.config.js", "src/oauth.settings.ts", "src/auth/production.ts",
                    "src/GitHubSessionCookie.json", "src/userPassphrase.txt", "src/BackupSshKey"]
        for name in keep + excluded + ["src/.git/config", "src/node_modules/index.js"]:
            path = self.root / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_bytes(b"code" if name in keep else b"excluded")
        self.config = (self.root, ["src", ".gitignore", "src/auth"], keep)
        preview = engine.summary(*self.config)
        self.assertEqual(preview["files"], len(keep))
        self.assertEqual(preview["bytes"], len(keep) * 4)
        self.assertEqual(preview["excluded"], len(excluded) + 2)
        self.assertEqual(sum(preview["excludedByCategory"].values()), preview["excluded"])
        self.assertTrue({"private", "hidden", "dependencies"} <= preview["excludedByCategory"].keys())
        self.assertNotIn("clientSecret", str(preview))
        receipt = self.capture()
        self.assertEqual(receipt["files"], preview["files"])
        self.assertNotIn(b"excluded", self.archive.read_bytes())
        self.assertGreaterEqual(preview["estimatedScratchBytes"], self.archive.stat().st_size + receipt["bytes"])
        self.assertEqual(engine.restore(self.archive, self.dest), receipt)
        for name in keep:
            self.assertEqual((self.dest / name).read_bytes(), b"code")
        for name in excluded:
            with self.subTest(name=name), self.assertRaises(ValueError):
                engine.fingerprint(self.root, ["src", name], [])

    def test_normal_journal_names_and_orphan_database_sidecars(self):
        (self.data / "exchange-journal").write_bytes(b"notes")
        (self.data / "exchange").write_bytes(b"catalog")
        receipt = self.capture()
        self.assertEqual(receipt["files"], 3)
        self.assertEqual(engine.restore(self.archive, self.dest), receipt)
        self.assertEqual((self.dest / "data/exchange-journal").read_bytes(), b"notes")
        self.assertEqual(engine.summary(self.root, ["data/exchange-journal"], [])["files"], 1)
        self.assertEqual(engine.summary(self.root, ["data/exchange"], [])["files"], 1)
        for name in ["missing.db-journal", "ledger.sqlite-wal", "pilot.sqlite3-shm", "lost-wal"]:
            orphan = self.data / name
            orphan.write_bytes(b"orphan")
            with self.subTest(name=name), self.assertRaises(ValueError):
                engine.summary(*self.config)
            orphan.unlink()
        (self.data / "ledger-journal").write_bytes(bytes.fromhex("d9d505f920a163d7") + b"truncated")
        with self.assertRaises(ValueError):
            engine.summary(*self.config)

    def test_wal_only_commits_captured_without_writing_live_database(self):
        path = self.data / "pilot.sqlite"
        conn = sqlite3.connect(path)
        self.addCleanup(conn.close)
        conn.executescript("PRAGMA journal_mode=WAL; CREATE TABLE venue(id); PRAGMA wal_checkpoint(TRUNCATE);")
        self.config = (self.root, ["data/pilot.sqlite"], ["data/pilot.sqlite"])
        before = engine.fingerprint(*self.config)
        conn.executescript("INSERT INTO venue VALUES (123);")
        with_data = engine.fingerprint(*self.config)
        preview = engine.summary(*self.config)
        self.assertEqual(preview["files"], 1)
        self.assertEqual(preview["bytes"], path.stat().st_size + (self.data / "pilot.sqlite-wal").stat().st_size)
        self.assertNotEqual(with_data, before)
        conn.execute("INSERT INTO venue VALUES (456)")
        receipt = self.capture()
        self.assertEqual(receipt["files"], 1)
        self.assertEqual(engine.fingerprint(*self.config), with_data)
        self.assertEqual(engine.restore(self.archive, self.dest), receipt)
        self.assertEqual(list((self.dest / "data").iterdir()), [self.dest / "data/pilot.sqlite"])
        check = sqlite3.connect(self.dest / "data/pilot.sqlite")
        self.addCleanup(check.close)
        self.assertEqual(check.execute("SELECT * FROM venue").fetchall(), [(123,)])

    def test_missing_or_changed_sources_are_never_published(self):
        self.item.unlink()
        (self.data / "other").write_bytes(b"x")
        with self.assertRaises(ValueError):
            self.capture()
        self.item.write_bytes(b"ready")
        before = engine.fingerprint(*self.config)
        original = tarfile.TarFile.addfile

        def race(tar, *args, **kwargs):
            result = original(tar, *args, **kwargs)
            self.item.write_bytes(b"changed")
            return result

        with patch.object(tarfile.TarFile, "addfile", race), self.assertRaises(ValueError):
            self.capture()
        self.assertNotEqual(engine.fingerprint(*self.config), before)
        self.assertFalse(self.archive.exists())

    def test_explicit_bad_paths_links_and_corrupt_db_fail(self):
        for name in ["/etc", "..", "../data", ".", "", "data/../data", "data/.env", "data\\file"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                engine.fingerprint(self.root, ["data", name], [])
        for link in [self.data / "ref", self.root / "pending"]:
            link.symlink_to(self.root.parent, target_is_directory=True)
            with self.assertRaises((ValueError, OSError)):
                self.capture()
            link.unlink()
        (self.data / "linked").hardlink_to(self.item)
        with self.assertRaises(ValueError):
            self.capture()
        (self.data / "linked").unlink()
        (self.data / "pilot.db").write_bytes(b"not a database")
        with self.assertRaises(ValueError):
            self.capture()
        self.assertFalse(self.archive.exists())

    def test_optional_and_required_dangling_links_are_never_silently_skipped(self):
        pending = self.root / "pending"
        pending.symlink_to("absent")
        for entry in ["pending", "pending/child"]:
            for required in [[], [entry]]:
                with self.subTest(entry=entry, required=required), self.assertRaises((ValueError, OSError)):
                    engine.capture(self.root, ["data", entry], required, self.archive)
                self.assertFalse(self.archive.exists())
        pending.unlink()
        with self.assertRaises(ValueError):
            engine.fingerprint(self.root, ["data", "pending"], ["pending"])

    def test_directory_swapped_during_capture_cannot_redirect_read(self):
        original = engine._inventory
        foreign = self.root.parent / "foreign"
        foreign.mkdir()
        (foreign / "inventory.txt").write_bytes(b"excluded")

        def race(*args):
            result = original(*args)
            self.data.rename(self.root / "saved")
            self.data.symlink_to(foreign, target_is_directory=True)
            return result

        with patch.object(engine, "_inventory", race), self.assertRaises(OSError):
            self.capture()
        self.assertFalse(self.archive.exists())
        self.assertEqual((foreign / "inventory.txt").read_bytes(), b"excluded")

    def test_rollback_journal_keeps_committed_state_only(self):
        path = self.data / "pilot"
        conn = sqlite3.connect(path)
        self.addCleanup(conn.close)
        conn.executescript("PRAGMA journal_mode=DELETE; CREATE TABLE venue(id); INSERT INTO venue VALUES (123);")
        conn.execute("INSERT INTO venue VALUES (456)")
        self.assertTrue((self.data / "pilot-journal").is_file())
        receipt = self.capture()
        self.assertEqual(receipt["files"], 2)
        self.assertEqual(engine.restore(self.archive, self.dest), receipt)
        check = sqlite3.connect(self.dest / "data/pilot")
        self.addCleanup(check.close)
        self.assertEqual(check.execute("SELECT * FROM venue").fetchall(), [(123,)])

    def test_never_overwrite_a_previous_capture_or_restore(self):
        self.capture()
        self.dest.mkdir()
        with self.assertRaises((ValueError, OSError)):
            self.capture()
        with self.assertRaises((ValueError, OSError)):
            engine.restore(self.archive, self.dest)
        self.assertTrue(self.archive.is_file())
        self.assertFalse(list(self.dest.iterdir()))

    def test_damaged_archive_and_traversal_leave_no_restore(self):
        self.capture()
        self.archive.write_bytes(self.archive.read_bytes().replace(b"approved", b"tampered"))
        with self.assertRaises(ValueError):
            engine.restore(self.archive, self.dest)
        self.assertFalse(self.dest.exists())
        for name, typ in [("files/../../escape", tarfile.REGTYPE), ("files/file", tarfile.SYMTYPE),
                          ("files/.env", tarfile.REGTYPE), ("/absolute", tarfile.REGTYPE)]:
            with tarfile.open(self.archive, "w") as payload:
                item = tarfile.TarInfo(name)
                item.mode = 0o600
                item.type = typ
                item.linkname = "../escape"
                payload.addfile(item, io.BytesIO(b""))
            with self.subTest(name=name), self.assertRaises(ValueError):
                engine.restore(self.archive, self.dest)
            self.assertFalse(self.dest.exists())
            self.assertFalse((self.dest.parent / "escape").exists())


if __name__ == "__main__":
    unittest.main()
