"""Offline checkout and Ubuntu guest fixtures. Run with python3 -B scripts/collab-toolkit.test.py."""

import contextlib
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("collab-toolkit.py").resolve()
LEGACY = "58e4d90759ba4481ae803e85e3f008b9"


def write(path, text=""):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


class Toolkit(unittest.TestCase):
    def setUp(self):
        scratch = self.enterContext(tempfile.TemporaryDirectory())
        self.home = Path(scratch) / "guest"
        self.home.mkdir()
        self.enterContext(patch.dict(os.environ, {"HOME": str(self.home)}, clear=False))
        spec = importlib.util.spec_from_file_location("toolkit", SCRIPT)
        assert spec and spec.loader
        t = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(t)
        self.t = t
        self.enterContext(patch("os.geteuid", return_value=1000))
        runtime = Path(scratch) / "run"
        runtime.mkdir()
        chrome = write(Path(scratch) / "snap/bin/chromium")
        chrome.chmod(0o755)
        unit = write(Path(scratch) / "systemd-tmpfiles-setup.service")
        self.enterContext(patch.multiple(t, RUNTIME=runtime, CHROME=chrome, SYS_UNIT=unit,
                                         system=self.system, prepare_tools=self.tools, run=self.command))
        self.source = Path(scratch) / "team/toolkit"
        self.source.mkdir(parents=True)
        self.example()
        self.key = self.seal(self.source)

    def example(self):
        t = self.t
        root = self.source
        shutil.copyfile(SCRIPT, root / SCRIPT.name)
        canon = root / "agent-skills"
        write(canon / "manifest.toml", """[profile.general]
exclude = []
[profile.default]
exclude = []
[harness.codex]
skills_dir = "~/.codex/skills"
include = ["tdd", "product-copy"]
exclude = []
[harness.claude]
skills_dir = "~/.claude/skills"
commands_dir = "~/.claude/commands"
include = ["tdd"]
exclude = []
""")
        write(canon / "skills/_shared/workflow.md")
        write(canon / "skills/tdd/SKILL.md", "first")
        write(canon / "skills/product-copy/SKILL.md")
        write(canon / "commands/example.md")
        for owner, pkg in t.PACKAGES.items():
            source = root / "projects" / owner / "source"
            write(source / pkg / "__init__.py")
            project = f'[project]\nname = "{owner}"\n'
            if owner == "uilint":
                write(source / "uilint/capture.js")
                write(source / "bin/uilint").chmod(0o755)
                write(source / "uv.lock")
            else:
                wheel = "vendor/summitflow_st_sdk-1-py3-none-any.whl"
                (source / "vendor").mkdir()
                with zipfile.ZipFile(source / wheel, "w") as archive:
                    archive.writestr("st_sdk/__init__.py", "")
                project += f'[project.scripts]\n{Path(t.ENTRY[owner]).name} = "example:main"\n'
                project += f'[tool.uv.sources]\nsummitflow-st-sdk.path = "{wheel}"\n'
                write(source / "uv.lock", f'[[package]]\nname="summitflow-st-sdk"\nsource.path="{wheel}"')
            write(source / "pyproject.toml", project)
        browser = root / "projects/browser-automation/source"
        write(browser / "st-extension.json", '{"owner":"browser-automation"}')
        write(browser / "src/browser_automation/host/setup.py",
              'QUALIFIED_VERSION = "1.2.3"\nQUALIFIED_INTEGRITY = "sha512-example"')
        pkg = {"dependencies": {"agent-browser": "1.2.3"}}
        locked = {"": pkg, "node_modules/agent-browser": {"version": "1.2.3", "integrity": "sha512-example"}}
        write(root / "engine/package.json", json.dumps(pkg))
        write(root / "engine/package-lock.json", json.dumps({"packages": locked}))

    def seal(self, root):
        t = self.t
        info = {"format": t.VERSION, "files": t.inventory(root),
                "downloads": json.loads(SCRIPT.with_suffix(".json").read_text())["downloads"],
                "sources": {name: {"commit": "a" * 40, "release": "b" * 32} for name in [*t.PACKAGES, t.SKILLS]}}
        t.save(root / "manifest.json", info)
        return t.digest(root / "manifest.json")

    def invoke(self, action, source=None, code=0):
        out = io.StringIO()
        with patch.object(sys, "argv", [str(SCRIPT), action, "--source", str(source or self.source)]), \
                contextlib.redirect_stdout(out):
            result = self.t.main()
        self.assertEqual(result, code, out.getvalue())
        receipt = json.loads(out.getvalue())
        self.assertEqual(receipt["status"], "error" if code else "ok")
        self.assertEqual(receipt["action"], action)
        return receipt

    def tools(self, downloads, machine, env):
        self.assertIn(machine, ("x86_64", "aarch64"))
        self.assertEqual(env["ST_BROWSER_DISABLE_DEFAULT_VM_HOST"], "1")
        self.assertNotIn("ST_BROWSER_HOST", env)
        return {name: write(self.t.BASE / "bin" / name) for name in [*downloads, "npm", "python3.13"]}

    def command(self, program, *args, cwd, env, label):
        if program.name == "npm":
            self.assertEqual(args[0], "ci")
            write(cwd / self.t.ENGINE)
        elif program.name == "agent-browser":
            return b"agent-browser 1.2.3\n"
        elif program.name == "uv":
            self.assertEqual(args[:3], ("sync", "--frozen", "--no-dev"))
            write(cwd / self.t.ENTRY[cwd.parents[2].name])
        else:
            self.assertTrue(program.is_file())
            self.assertIn(args[0], ("--help", "--version"))
        return b""

    def system(self, *args):
        if args[0] == "systemd-tmpfiles":
            self.assertEqual(self.t.TMP_CONFIG.read_text(), self.t.TMPFILES)
            (self.t.RUNTIME / "snap.chromium/st-browser-checks").mkdir(parents=True, exist_ok=True)
        else:
            self.assertEqual(args, ("systemctl", "--user", "--no-ask-password", "daemon-reload"))

    def test_offline_check_and_tampering(self):
        self.assertEqual(self.invoke("check"), {"action": "check", "status": "ok", "id": self.key,
                                               "changed": False, "preserved": []})
        self.assertEqual(list(self.home.iterdir()), [])
        write(self.source / "agent-skills/commands/example.md", "changed")
        self.invoke("apply", code=1)
        self.assertEqual(list(self.home.iterdir()), [])
        (self.source / "link").symlink_to(self.home)
        self.invoke("check", code=1)
        (self.source / "link").unlink()
        write(self.source / "engine/package.json", '{"dependencies":{"agent-browser":"latest"}}')
        self.seal(self.source)
        self.invoke("check", code=1)

    def test_guest_preflight_reports_active_manifest_without_installing(self):
        t = self.t
        self.assertIsNone(self.invoke("preflight")["installed"])
        self.assertEqual(list(self.home.iterdir()), [])
        t.CHROME.chmod(0o600)
        self.assertIn("Chromium", self.invoke("preflight", code=1)["error"])
        t.CHROME.chmod(0o755)
        with patch.object(t, "SYS_UNIT", self.home / "missing"):
            self.assertIn("systemd", self.invoke("preflight", code=1)["error"])
        self.assertEqual(list(self.home.iterdir()), [])
        self.invoke("apply")
        self.assertEqual(self.invoke("preflight")["installed"], self.key)

    def test_general_selection(self):
        scopes = {"general": {"exclude": ["pi-only"]}, "default": {"exclude": ["local"]}}
        config = {"include": ["tdd", "local", "pi-only", "excluded", "special"], "exclude": ["excluded"]}
        harness = {"codex": {**config, "skills_dir": "~/.codex/skills"},
                   "private": {**config, "skills_dir": "/absolute/skills"}}
        rows = self.t.skill_rows({"profile": scopes, "harness": harness}, config["include"][:-1])
        self.assertEqual(list(rows), [("codex", ("~/.codex/skills", ""), ["tdd"])])
        for bad in (".env", "src/.git/config", "node_modules/x", "tests/a", "out/a", "dist/a",
                    "docs/test.md", "build/b", "user.ZIP", "user.bundle", "../escape", "src/__pycache__/x"):
            self.assertFalse(self.t.usable(Path(bad)), bad)

    def test_export_only_approved_general_git_blobs(self):
        t = self.t
        manifest = (self.source / "agent-skills/manifest.toml").read_bytes()
        manifest += b'\n[harness.specialist]\nskills_dir="/private/project"\ninclude=["other"]\n'
        tree = ["100644 blob a\tskills/tdd/SKILL.md", "100644 blob b\tskills/other/SKILL.md",
                "120000 blob c\tskills/tdd/linked.md", "100644 blob d\tcommands/example.md",
                "100644 blob e\tcommands/private.md", "100644 blob f\tskills/_shared/workflow.md"]
        policy = {"skills": ["tdd", "other"], "commands": ["example.md"]}
        dest = self.home / "export"
        with patch.object(t, "git", side_effect=[manifest, "\0".join(tree).encode(), b"body", b"cmd", b"shared"]):
            t.pack_skills(self.home, "HEAD", dest, policy)
        self.assertEqual(set(t.inventory(dest)), {"manifest.toml", "skills/_shared/workflow.md",
                                                  "skills/tdd/SKILL.md", "commands/example.md"})
        self.assertNotIn("/private", (dest / "manifest.toml").read_text())
        self.assertIn(Path(".claude/commands/example.md"), t.discovery(dest))

    def test_interrupted_activation_recovers_before_reapply(self):
        t = self.t
        with patch.object(t, "reload_browser", side_effect=KeyboardInterrupt()), \
                self.assertRaises(KeyboardInterrupt):
            self.invoke("apply")
        self.assertTrue((t.BASE / "pending.json").exists())
        self.assertTrue(self.invoke("apply")["changed"])
        self.assertEqual((self.home / ".profile").read_bytes(), t.PROFILE)
        self.assertTrue(self.invoke("rollback")["changed"])
        self.assertFalse((self.home / ".profile").exists())
        self.assertFalse((t.BASE / "current").is_symlink())

    def test_migrate_update_and_rollback(self):
        t = self.t
        node = self.home / ".local/bin/node"
        old_node = write(self.home / ".local/share/aico-browser-tools/node_modules/node/bin/node", "old")
        node.parent.mkdir(parents=True)
        node.symlink_to(old_node)
        uv = write(node.with_name("uv"), "local uv")
        managed = write(self.home / ".local/share/agent-browser-managed/package.json", "yesterday")
        browser = t.PROJECTS / t.BROWSER
        legacy = browser / "releases" / LEGACY
        write(legacy / "source/st-extension.json", "{}")
        current = browser / "current"
        current.symlink_to(legacy)
        profile = write(self.home / ".profile", "".join(f"export {s}\n" for s in t.ENVIRONMENT.splitlines()))
        original = profile.read_bytes()
        write(t.TMP_CONFIG, t.TMPFILES)
        write(self.home / ".config/environment.d/80-aico-collab-browser.conf", t.ENVIRONMENT)
        (t.RUNTIME / "st-browser-checks").symlink_to(t.RUNTIME / "snap.chromium/st-browser-checks")
        local = write(self.home / ".claude/skills/tdd/SKILL.md", "local")
        foreign = self.home / ".claude/commands/example.md"
        foreign.parent.mkdir()
        foreign.symlink_to("unrelated")
        one = self.invoke("apply")
        self.assertTrue(one["changed"])
        self.assertIn(".local/bin/node", one["preserved"])
        self.assertFalse(self.invoke("apply")["changed"])
        for owner, entry in t.ENTRY.items():
            self.assertTrue((t.PROJECTS / owner / "current/source" / entry).is_file())
        skill = self.home / ".codex/skills/tdd/SKILL.md"
        retired = self.home / ".codex/skills/product-copy"
        self.assertEqual(skill.read_text(), "first")
        self.assertTrue(retired.is_symlink())
        self.assertEqual(node.readlink(), old_node)
        self.assertEqual(uv.read_text(), "local uv")
        self.assertEqual(managed.read_text(), "yesterday")
        self.assertEqual(profile.read_bytes(), original)
        self.assertNotEqual(current.readlink(), legacy)
        installed = current.readlink()
        new = self.source.with_name("update")
        shutil.copytree(self.source, new)
        write(new / "agent-skills/skills/tdd/SKILL.md", "second")
        manifest = new / "agent-skills/manifest.toml"
        write(manifest, manifest.read_text().replace(', "product-copy"', ""))
        self.seal(new)
        self.assertTrue(self.invoke("apply", new)["changed"])
        self.assertEqual(current.readlink(), installed)
        self.assertEqual(skill.read_text(), "second")
        self.assertFalse(retired.is_symlink())
        self.assertFalse(self.invoke("rollback")["changed"])
        self.assertTrue(self.invoke("rollback", new)["changed"])
        self.assertEqual(skill.read_text(), "first")
        self.assertTrue(retired.is_symlink())
        self.assertTrue(self.invoke("rollback")["changed"])
        self.assertFalse(self.invoke("rollback")["changed"])
        self.assertFalse(skill.parent.is_symlink())
        self.assertEqual(current.readlink(), legacy)
        self.assertEqual(profile.read_bytes(), original)
        self.assertTrue(t.TMP_CONFIG.is_file())
        self.assertEqual(local.read_text(), "local")
        self.assertEqual(str(foreign.readlink()), "unrelated")

    def test_fresh_guest_automatic_undo_and_later_local_edits(self):
        profile = write(self.home / ".profile", "existing")
        command = self.home / ".claude/commands/example.md"
        with patch.object(self.t, "system", side_effect=[OSError(), None]):
            self.invoke("apply", code=1)
        self.assertEqual(profile.read_text(), "existing")
        self.assertFalse(command.is_symlink())
        self.assertFalse((self.t.PROJECTS / "uilint/current").is_symlink())
        with patch("platform.machine", return_value="aarch64"):
            self.assertTrue(self.invoke("apply")["changed"])
        self.assertTrue(command.is_symlink())
        command.unlink()
        write(command, "user version")
        write(profile, profile.read_text() + "new lines")
        self.assertTrue(self.invoke("rollback")["changed"])
        self.assertEqual(profile.read_text(), "existingnew lines")
        self.assertEqual(command.read_text(), "user version")
        self.assertFalse((self.t.RUNTIME / "st-browser-checks").is_symlink())

    def test_keep_unrelated_installed_service(self):
        current = self.t.PROJECTS / self.t.SEARCH / "current"
        current.parent.mkdir(parents=True)
        current.symlink_to("releases/other")
        self.invoke("apply", code=1)
        self.assertEqual(str(current.readlink()), "releases/other")
        self.assertFalse((self.home / ".profile").exists())


if __name__ == "__main__":
    unittest.main()
