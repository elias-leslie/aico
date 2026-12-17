"""Exercise guest enrollment with temporary config files and an ephemeral signing fixture."""
import base64
import importlib.util
import io
import json
import os
import stat
import subprocess
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

module = importlib.util.spec_from_file_location("guest_maintenance", Path(__file__).with_name("collab-maintenance.py"))
assert module is not None and module.loader is not None
guest = importlib.util.module_from_spec(module)
module.loader.exec_module(guest)

NAME = "collab-test"
HOST = NAME + ".example.org"
TEAM = "example.cloudflareaccess.com"
BROWSER_AUD = "a" * 64
MANAGER_AUD = "b" * 64
OTHER_HOST = "other.example.org"
OTHER_AUD = "c" * 64


def openssl(*argv):
    return subprocess.check_output(["/usr/bin/openssl", *argv], stderr=subprocess.DEVNULL)


class TestEnrollment(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.scratch = Path(temp.name)
        cls.key = cls.scratch / "test-key"
        openssl("genpkey", "-algorithm", "ED25519", "-out", str(cls.key))
        cls.public = base64.b64encode(openssl("pkey", "-in", str(cls.key), "-pubout", "-outform", "DER")).decode()

    def setUp(self):
        directory = TemporaryDirectory(dir=self.scratch)
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.config = self.home / ".config/aico"
        self.config.mkdir(parents=True)
        self.release = self.config / "collab-release.json"
        self.write(self.release, {"keys": [self.public], "directory": "/aico-local-channel"})
        self.identity = self.config / "identity.json"
        self.initial = {"schema_version": 1, "project": {"id": "aico"}, "runtime": {"backend_port": 5142},
                        "hosts": {"preview": "preview", "browser_frontend": "old.example.org"},
                        "access": {"team_domain": TEAM, "audiences": {OTHER_HOST: OTHER_AUD}, "custom": True}}
        self.write(self.identity, self.initial, mode=0o640)
        self.initial_bytes = self.identity.read_bytes()
        self.manager_path = self.config / "maintenance/manager.json"
        self.state_path = self.home / ".local/state/aico/maintenance.json"
        self.browser: dict[str, object] = {"host": HOST, "teamDomain": TEAM, "audience": BROWSER_AUD}
        self.manager: dict[str, object] = {
            "guest": NAME, "hub": "owner-hub", "project": "project",
            "email": "manager@example.org", "publicKey": self.public, "audience": MANAGER_AUD,
        }
        self.profile = {"format": "aico-maintenance-profile-v1", "browser": self.browser, "manager": self.manager}

    @staticmethod
    def write(path, data, mode=0o600):
        path.write_text(json.dumps(data, indent=1) + "\n")
        path.chmod(mode)

    def signed(self):
        payload = json.dumps(self.profile, ensure_ascii=False, indent=1)
        source = self.home / "message"
        source.write_text("aico-maintenance-profile-v1\n" + payload)
        signature = openssl("pkeyutl", "-sign", "-rawin", "-inkey", str(self.key), "-in", str(source))
        return json.dumps({"payload": payload, "signature": base64.b64encode(signature).decode()}).encode()

    def apply(self, profile=None, *, apply=True):
        output = io.StringIO()
        with redirect_stdout(output):
            guest.enroll(self.home, NAME, self.signed() if profile is None else profile, apply)
        return output.getvalue()

    def assert_initial(self):
        self.assertEqual(self.identity.read_bytes(), self.initial_bytes)
        self.assertEqual(stat.S_IMODE(self.identity.stat().st_mode), 0o640)
        self.assertFalse(self.manager_path.parent.exists())

    def test_preview_and_apply_preserve_unrelated_settings_and_modes(self):
        release = self.release.read_bytes()
        self.assertIn("Preview only", self.apply(apply=False))
        self.assert_initial()
        self.assertIn("Saved", self.apply())
        identity = json.loads(self.identity.read_bytes())
        self.assertEqual(identity, {
            **self.initial,
            "hosts": {**self.initial["hosts"], "browser_frontend": HOST},
            "access": {**self.initial["access"], "audiences": {OTHER_HOST: OTHER_AUD, HOST: BROWSER_AUD}},
        })
        self.assertEqual(json.loads(self.manager_path.read_bytes()), self.manager)
        self.assertEqual(stat.S_IMODE(self.manager_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.manager_path.parent.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(self.identity.stat().st_mode), 0o640)
        self.assertEqual(self.release.read_bytes(), release)
        self.assertFalse(self.state_path.exists())
        self.assertIn("already matches", self.apply())

    def test_tampered_signature_and_signed_profile_for_another_guest_fail(self):
        envelope = json.loads(self.signed())
        envelope["payload"] += " "
        with self.assertRaisesRegex(guest.Problem, "pinned release"):
            self.apply(json.dumps(envelope).encode())
        self.manager["guest"] = "collab-other"
        with self.assertRaisesRegex(guest.Problem, "manager connection"):
            self.apply()
        self.assert_initial()

    def test_rejects_signed_extra_fields_and_shared_audience(self):
        self.browser["port"] = 3002
        with self.assertRaisesRegex(guest.Problem, "browser connection"):
            self.apply()
        del self.browser["port"]
        self.manager["audience"] = OTHER_AUD
        with self.assertRaisesRegex(guest.Problem, "distinct audiences"):
            self.apply()
        self.assert_initial()

    def test_rejects_changes_to_shared_team_and_preserves_active_grant(self):
        self.browser["teamDomain"] = "another.cloudflareaccess.com"
        with self.assertRaisesRegex(guest.Problem, "another configured browser audience"):
            self.apply()
        self.browser["teamDomain"] = TEAM
        self.state_path.parent.mkdir(parents=True)
        self.write(self.state_path, {"mode": "standing"})
        state = self.state_path.read_bytes()
        with self.assertRaisesRegex(guest.Problem, "existing maintenance grant"):
            self.apply()
        self.assertEqual(self.state_path.read_bytes(), state)
        self.assert_initial()

    def test_failed_manager_install_rolls_back_identity_bytes_and_permissions(self):
        replace = os.replace

        def fail_manager(source, target):
            if target == self.manager_path:
                raise OSError("fixture rename failure")
            return replace(source, target)

        with mock.patch.object(guest.os, "replace", side_effect=fail_manager), self.assertRaises(OSError):
            self.apply()
        self.assert_initial()
        self.assertEqual(list(self.config.glob(".maintenance-*")), [])

    def test_rollback_preserves_a_concurrent_edit_and_keeps_the_original_for_recovery(self):
        replace = os.replace
        concurrent = {**self.initial, "runtime": {"backend_port": 4040}}

        def edit_then_fail(source, target):
            if target == self.manager_path:
                self.write(self.identity, concurrent, mode=0o640)
                raise OSError("fixture rename failure")
            return replace(source, target)

        with (
            mock.patch.object(guest.os, "replace", side_effect=edit_then_fail),
            self.assertRaisesRegex(guest.Problem, "prior contents are saved"),
        ):
            self.apply()
        self.assertEqual(json.loads(self.identity.read_bytes()), concurrent)
        backups = list(self.config.glob(".maintenance-*"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), self.initial_bytes)
        self.assertFalse(self.manager_path.parent.exists())

    def test_never_overwrites_symlinked_settings(self):
        self.manager_path.parent.mkdir()
        unrelated = self.home / "unrelated"
        unrelated.write_text("preserve")
        self.manager_path.symlink_to(unrelated)
        with self.assertRaises(OSError):
            self.apply()
        self.assertEqual(unrelated.read_text(), "preserve")
        self.assertEqual(self.identity.read_bytes(), self.initial_bytes)

    def test_requires_regular_linux_user_and_selected_hostname(self):
        profile = self.home / "profile.json"
        profile.write_bytes(self.signed())
        for platform, uid, hostname in (("darwin", 1000, NAME), ("linux", 0, NAME), ("linux", 1000, "other")):
            with (
                mock.patch.object(guest.sys, "argv", ["main", "--guest", NAME, "--profile", str(profile)]),
                mock.patch.object(guest.sys, "platform", platform),
                mock.patch.object(guest.os, "geteuid", return_value=uid),
                mock.patch.object(guest.socket, "gethostname", return_value=hostname),
                self.assertRaisesRegex(guest.Problem, "named Linux collaboration guest"),
            ):
                guest.main()
        self.assert_initial()
        with (
            mock.patch.object(guest.sys, "argv", ["main", "--guest", NAME, "--profile", str(profile)]),
            mock.patch.object(guest.sys, "platform", "linux"),
            mock.patch.object(guest.os, "geteuid", return_value=1000),
            mock.patch.object(guest.socket, "gethostname", return_value="lima-" + NAME + ".internal"),
            mock.patch.object(guest.Path, "home", return_value=self.home),
            mock.patch.object(guest, "enroll") as enroll,
        ):
            guest.main()
        enroll.assert_called_once_with(self.home, NAME, profile.read_bytes(), False)
        self.assert_initial()


if __name__ == "__main__":
    unittest.main()
