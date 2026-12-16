# SPDX-License-Identifier: MPL-2.0

import unittest

from scope import assess

ROOT = "browser-features/chrome/common/new-panel/"
CASE = {
    "key": "panel.toggle", "source": ROOT + "_qa/layout.yaml", "spec": "docs/panel.md",
    "required": True, "modes": ["pr", "stable"], "targets": ["linux-x64", "windows-x64"],
    "automation": "auto", "steps": ["startup", "sidebar", "tabs"],
    "expect": {"ready": True, "sidebar_toggled": True, "tab_roundtrip": True},
}
PROSE = {"filename": "docs/README.md", "status": "modified", "changes": 2,
         "patch": "@@ -1 +1 @@\n-Old title\n+新しいタイトル"}


class ScopeTest(unittest.TestCase):
    def test_only_proven_documentation_is_exempt(self):
        self.assertFalse(assess([PROSE], [CASE], [CASE])[0])
        self.assertTrue(assess([], [], [])[0])
        for edit in (
            {"patch": None}, {"changes": 3}, {"filename": "docs/component.mdx"},
            {"filename": "browser-features/pages-settings/README.md"}, {"filename": "docs/panel.md"},
            {"status": "renamed", "previous_filename": "code.ts"},
            {"patch": "@@ -1 +1 @@\n-before\n+<button>Active</button>"},
        ):
            with self.subTest(edit=edit):
                self.assertTrue(assess([PROSE, dict(PROSE, **edit)], [CASE], [CASE])[0])

    def test_new_features_need_new_local_coverage(self):
        change = {"filename": ROOT + "index.ts", "status": "added"}
        self.assertTrue(assess([change], [CASE], [])[0])
        with self.assertRaisesRegex(ValueError, "entrypoint"):
            assess([dict(change, status="renamed", previous_filename="helper.ts")], [], [])
        for items, old in (([], []), ([CASE], [CASE]), ([dict(CASE, required=False)], []),
                           ([dict(CASE, source="other/_qa/cases.yaml")], []),
                           ([dict(CASE, modes=["stable"])], [])):
            with self.assertRaisesRegex(ValueError, "entrypoint"):
                assess([change], items, old)
        for name in ("chrome/static/extra/index.ts", "pages-reader/index.html",
                     "pages-settings/src/app/new-section/page.tsx"):
            with self.assertRaisesRegex(ValueError, "entrypoint"):
                assess([dict(change, filename="browser-features/" + name)], [], [])
        self.assertTrue(assess([dict(change, filename=ROOT + "helper.ts")], [], [])[0])

    def test_stable_id_may_move_but_coverage_cannot_shrink(self):
        self.assertTrue(assess([PROSE], [dict(CASE, source="another/_qa/cases.yaml")], [CASE])[0])
        for items in ([], [dict(CASE, required=False)], [dict(CASE, targets=["linux-x64"])],
                      [dict(CASE, modes=["pr"])], [dict(CASE, automation="manual")],
                      [dict(CASE, expect={"ready": True})]):
            with self.assertRaisesRegex(ValueError, "weakened"):
                assess([PROSE], items, [CASE])

    def test_sidebar_and_tabs_must_still_be_checked_in_combination(self):
        for steps in (["startup", "tabs", "sidebar"], ["startup", "sidebar"]):
            with self.subTest(steps=steps), self.assertRaisesRegex(ValueError, "weakened"):
                assess([PROSE], [dict(CASE, steps=steps)], [CASE])
        extended = dict(CASE, steps=["startup", "navigate", "sidebar", "tabs"])
        self.assertTrue(assess([PROSE], [extended], [CASE])[0])

    def test_required_manual_steps_and_assertions_survive(self):
        case = dict(CASE, automation="manual", steps=["Restart", "Switch workspace"],
                    expect={"criterion": "Last selected"}, observation="Capture both windows")
        assess([PROSE], [case], [case])
        for edit in (dict(steps=["Restart"]), dict(expect={"criterion": "Starts"}),
                     dict(observation="No screenshot")):
            with self.assertRaisesRegex(ValueError, "weakened"):
                assess([PROSE], [dict(case, **edit)], [case])
