"""`bin/apply-look` against a made-up Herdr home. Run: python3 -m unittest discover tests"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bin", "apply-look")

# Only the lines apply-look patches.
TABS = """const enabled = shared("workspace.panels") ?? ["files", "changes"];
(enabled.includes("changes") ? 86 : 0);
enabled.filter(panel => panel === "files" || panel === "changes").length * 32;
.when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
"""

MAIN = {"id": "root", "children": [
    {"id": "tabs", "content": {"mod": "sheet-tabs"}},
    {"id": "main", "content": {"pane": {"focus": {"color": "accent"}}}},
    {"id": "panel-body", "children": []},
    {"id": "work-bottom", "children": []},
]}

GOOD = {
    "layouts/main.json": json.dumps(MAIN),
    "mods/sheet-tabs/main.js": TABS,
    "mods/sheet-tabs/mod.json": "{}",
    "mods/review/main.js": "",
    "keys.json": "{}",
}


def snapshot(home):
    found = {}
    for folder, _, files in os.walk(home):
        found[os.path.relpath(folder, home)] = None
        for name in files:
            path = os.path.join(folder, name)
            with open(path, "rb") as f:
                found[os.path.relpath(path, home)] = f.read()
    return found


class ApplyLook(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)

    def home(self, **changes):
        home = tempfile.mkdtemp(dir=self.temp.name)
        for rel, text in {**GOOD, **changes}.items():
            if text is None:
                continue
            os.makedirs(os.path.dirname(os.path.join(home, rel)), exist_ok=True)
            with open(os.path.join(home, rel), "w") as f:
                f.write(text)
        return home

    def run_script(self, home, *args):
        env = {**os.environ, "HERDR_APP_HOME": home}
        return subprocess.run([sys.executable, SCRIPT, *args], env=env, capture_output=True, text=True)

    def assert_refused(self, home, *args):
        before = snapshot(home)
        result = self.run_script(home, *args)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Nothing was changed.", result.stderr)
        self.assertEqual(snapshot(home), before)

    def test_applies(self):
        home = self.home()
        result = self.run_script(home)
        self.assertEqual(result.returncode, 0, result.stderr)
        for rel in ("layouts/rig-panels.json", "mods/panel-tabs/main.js", "mods/missions/missions.svg",
                    "mods/team/team.svg", "mods/panel-keys/main.js"):
            self.assertTrue(os.path.exists(os.path.join(home, rel)), rel)

    def test_a_bad_herdr_file_changes_nothing_and_can_be_retried(self):
        for rel, text in (("mods/sheet-tabs/mod.json", None), ("mods/sheet-tabs/mod.json", "{"),
                          ("mods/sheet-tabs/mod.json", "[]"), ("layouts/main.json", "{"),
                          ("keys.json", "{"), ("settings.json", "{")):
            with self.subTest(file=rel, text=text):
                home = self.home(**{rel: text})
                self.assert_refused(home)
                os.makedirs(os.path.dirname(os.path.join(home, rel)), exist_ok=True)
                with open(os.path.join(home, rel), "w") as f:
                    f.write(GOOD.get(rel, "{}"))
                self.assertEqual(self.run_script(home).returncode, 0)

    def test_an_incomplete_settings_file_changes_nothing(self):
        look = os.path.join(self.temp.name, "look.json")
        with open(look, "w") as f:
            json.dump({"layout": "rig-panels", "focus_color": "input",
                       "panels": {"missions": {}, "team": {}}}, f)  # no "keys"
        self.assert_refused(self.home(), look)


if __name__ == "__main__":
    unittest.main()
