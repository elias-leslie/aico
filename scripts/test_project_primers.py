import json
import tempfile
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

import project_primers as p


class Catalog(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.library = Path(temp.name).resolve()
        self.local = self.library / "local"
        (self.library / ".git").mkdir()
        self.rows = [{"id": name, "root_path":str(self.library)} for name in ("app", "old")]
        p.update(self.library / "guides.json", b'{"app":{"purpose":"Sample"}}')

    def test_refresh_flags_changed_evidence_without_copying_private_project_text(self):
        with patch("subprocess.run") as run:
            run.return_value = CompletedProcess([], 0, b"100644 blob a\tREADME.md\x00")
            result = p.catalogue(self.rows, {"app"}, self.library, self.local)
            self.assertEqual(result, {"active":1,"archived":1,"changed":2,"review":[]})
            self.assertIn("Retired", (self.local/"old.md").read_text())
            self.assertEqual(p.catalogue(self.rows, {"app"}, self.library, self.local)["changed"], 0)
            self.assertEqual(run.call_count, 2)
            run.return_value = CompletedProcess([], 0, b"100644 blob b\tREADME.md\x00")
            self.assertEqual(p.catalogue(self.rows, {"app"}, self.library, self.local)["review"], ["app"])
            self.assertIn("Setup files changed", (self.local/"app.md").read_text())
            self.assertEqual(p.read(self.library/"guides"/"app.md"), p.read(self.local/"app.md"))
            self.assertNotIn("blob", (self.local/"app.md").read_text())
            self.assertTrue(json.loads(p.read(self.library/"inventory.json"))["app"]["active"])

    def test_new_registration_does_not_replace_a_local_guide_or_follow_links(self):
        rows = [{"id":"new", "root_path":None}]
        self.assertEqual(p.catalogue(rows, {"new"}, self.library, self.local)["review"], ["new"])
        local = self.local / "new.md"
        local.write_text("Manual edits")
        before = (self.library / "guides/new.md").read_bytes()
        result = p.catalogue([*rows, {"id":"another"}], {"another"}, self.library, self.local)
        self.assertIn("new", result["review"])
        self.assertTrue((self.local/"another.md").exists())
        self.assertEqual(before, (self.library / "guides/new.md").read_bytes())
        self.assertEqual(local.read_text(), "Manual edits")
        local.unlink()
        local.symlink_to(self.library / "guides.json")
        self.assertIn("new", p.catalogue(rows, {"new"}, self.library, self.local)["review"])
        self.assertTrue(local.is_symlink())
        with self.assertRaises(ValueError):
            p.catalogue([{"id":"../escape"}], {"../escape"}, self.library, self.local)

    def test_operating_details_are_project_scoped_and_outside_the_startup_summary(self):
        guide = {"app": {"purpose":"Sample", "access":"Use the sample deployment.",
                         "recovery":"Check the synthetic archive."}}
        p.update(self.library / "guides.json", json.dumps(guide).encode())
        p.catalogue(self.rows, {"app"}, self.library, self.local)
        summary, full = (self.local / "app.md").read_text().split("<!-- overview-end -->")
        self.assertNotIn("deployment", summary)
        self.assertIn("Use the sample deployment.", full)
        self.assertIn("Check the synthetic archive.", full)
        self.assertNotIn("sample deployment", (self.local / "old.md").read_text())
        guide["app"]["access"] = "Use the updated deployment."
        p.update(self.library / "guides.json", json.dumps(guide).encode())
        self.assertEqual(p.catalogue(self.rows, {"app"}, self.library, self.local)["changed"], 1)
        self.assertIn("updated deployment", (self.library / "guides/app.md").read_text())
