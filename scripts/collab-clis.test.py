"""Isolated checks for the optional guest installer. No network or software installs."""
import importlib.util
import io
import json
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

module = importlib.util.spec_from_file_location("guest_clis", Path(__file__).with_name("collab-clis.py"))
assert module is not None and module.loader is not None
guest = importlib.util.module_from_spec(module)
module.loader.exec_module(guest)


class TestInstaller(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.bin = self.home / ".local/bin"
        self.bin.mkdir(parents=True)
        self.commands = []
        self.tools = {"codex": {"slug": "codex", "is_default": True, "enabled": True, "argv": ["codex"]},
                      "pi": {"slug": "pi", "enabled": True, "argv": ["pi"]}}
        self.present = set()
        self.unavailable = set()
        self.wrong_version = set()
        self.out = io.StringIO()
        self.patch(guest.shutil, "which", side_effect=self.which)
        self.patch(guest.http.client, "HTTPConnection", side_effect=self.connection)
        self.patch(guest.subprocess, "run", side_effect=self.process)

    def patch(self, obj, method, **kwargs):
        patch = mock.patch.object(obj, method, **kwargs)
        self.addCleanup(patch.stop)
        return patch.start()

    def which(self, slug, path=None):
        if path:
            self.assertIn(str(self.bin), path.split(":"))
        return str(self.bin / slug) if slug in self.present else None

    def connection(self, hostname, port, timeout):
        self.assertEqual((hostname, port), ("127.0.0.1", 3002))
        conn = mock.Mock()
        def request(method, url):
            self.assertEqual((method, url), ("GET", "/api/agent-tools?availability=1"))
        conn.request.side_effect = request
        rows = [dict(row, launchable=slug in self.present and slug not in self.unavailable)
                for slug, row in self.tools.items()]
        conn.getresponse.return_value = mock.Mock(status=200, read=lambda: json.dumps(rows))
        return conn

    def process(self, argv, env, cwd, **kwargs):
        self.assertEqual(kwargs["stdin"], guest.subprocess.DEVNULL)
        command = Path(argv[0]).name
        self.commands.append(command)
        values = tuple(argv[1:])
        if command == "tether":
            self.assertEqual(values, ("tools", "add", "gemini", "Gemini CLI", "--", "gemini"))
            self.assertNotIn("gemini", self.tools)
            self.assertEqual(env["HOME"], str(self.home))
            self.tools["gemini"] = {"slug": "gemini", "enabled": True, "argv": ["gemini"]}
        else:
            self.assertEqual(set(env), {"HOME", "LANG", "PATH"})
            self.assertEqual(env["HOME"], cwd)
            self.assertNotEqual(env["HOME"], str(self.home))
        text = ""
        if command == "npm":
            self.assertEqual(values[0], "install")
            self.assertIn("--ignore-scripts", values)
            self.assertIn("--global", values)
            self.assertEqual(values[values.index("--prefix") + 1], str(self.home / ".local"))
            for slug, spec in guest.PACKAGES.items():
                self.assertEqual(spec in values, slug not in self.present)
                self.present.add(slug)
        elif command == "node":
            self.assertEqual(values, ("--version",))
            text = "v24.24.0"
        elif command != "tether":
            self.assertIn(command, self.present)
            self.assertEqual(values, ("--version",))
            text = "0.0.0" if command in self.wrong_version else guest.PACKAGES[command].rsplit("@", 1)[1]
            if command == "codex":
                text = "codex-cli " + text
        return guest.subprocess.CompletedProcess(argv, 0, text.encode(), b"")

    def setup_guest(self, apply=True):
        with redirect_stdout(self.out):
            return guest.setup(self.home, apply, 3002, list(guest.PACKAGES))

    def test_preview(self):
        self.assertTrue(self.setup_guest(False))
        self.assertIn("Preview only", self.out.getvalue())
        self.assertEqual(self.commands, [])

    def test_install_then_rerun(self):
        self.assertTrue(self.setup_guest())
        self.assertEqual(self.commands, ["node", "npm", "codex", "pi", "gemini", "tether"])
        self.assertEqual(self.out.getvalue().count(" ready"), 3)
        self.commands.clear()
        self.assertTrue(self.setup_guest())
        self.assertEqual(self.commands, ["codex", "pi", "gemini"])

    def test_existing_preserved(self):
        self.present.add("codex")
        self.assertTrue(self.setup_guest())
        self.assertIn("Keep existing codex", self.out.getvalue())

    def test_disabled_preserved(self):
        self.tools["gemini"] = {"slug": "gemini", "enabled": False, "argv": ["gemini"]}
        self.assertFalse(self.setup_guest())
        self.assertNotIn("tether", self.commands)
        self.assertIn("disabled", self.out.getvalue())

    def test_conflicting_alias_preserved(self):
        self.tools["pi"]["aliases"] = ["gemini"]
        self.assertFalse(self.setup_guest())
        self.assertNotIn("tether", self.commands)

    def test_unlaunchable(self):
        self.unavailable.add("pi")
        self.assertFalse(self.setup_guest())
        self.assertIn("launchability unverified", self.out.getvalue())

    def test_version_mismatch(self):
        self.wrong_version.add("gemini")
        with self.assertRaises(guest.Problem):
            self.setup_guest()
        self.assertNotIn("tether", self.commands)

    def test_existing_broken_link_preserved(self):
        link = self.bin / "gemini"
        link.symlink_to("missing")
        with self.assertRaises(guest.Problem):
            self.setup_guest()
        self.assertTrue(link.is_symlink())
        self.assertEqual(self.commands, [])

    def test_selected_tools_only(self):
        self.present.add("pi")
        with redirect_stdout(self.out):
            self.assertTrue(guest.setup(self.home, True, 3002, ["pi"]))
        self.assertEqual(self.commands, ["pi"])
        self.assertNotIn("gemini", self.tools)

    def test_no_arbitrary_package_names(self):
        with self.assertRaises(guest.Problem):
            guest.setup(self.home, True, 3002, ["unlisted"])
        self.assertEqual(self.commands, [])

    def test_wrong_machine(self):
        self.patch(guest.socket, "gethostname", return_value="wrong-guest")
        with mock.patch.object(guest.sys, "argv", ["collab-clis.py", "--guest", "collab-example", "--install"]), self.assertRaises(guest.Problem):
            guest.main()
        self.assertEqual(self.commands, [])


if __name__ == "__main__":
    unittest.main()
