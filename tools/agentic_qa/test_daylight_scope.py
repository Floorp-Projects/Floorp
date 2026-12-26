# SPDX-License-Identifier: MPL-2.0
import unittest

from daylight_scope import isolated_from_daylight


ROOT = "browser-features/chrome/common/"
EDIT = dict(filename=ROOT + "split-view/test/splitViewUtilities.test.ts", status="modified",
            additions=1, deletions=0, changes=1, patch="@@ -20,0 +21 @@\n+// Cover reversed pane order.")


class DaylightScope(unittest.TestCase):
    def test_specific_browser_test_changes_only(self):
        self.assertTrue(isolated_from_daylight([EDIT]))
        other = dict(filename=ROOT + "workspaces/test/workspacesBackupHelpers.test.ts", status="modified",
                     additions=2, deletions=1,
                     patch="@@ -20,2 +20,2 @@ function check()\n const tabs = open();\n-old();\n+verify();"
                           "\n@@ -51,0 +52 @@\n+assertEquals(tabs.length, 4);")
        self.assertTrue(isolated_from_daylight([EDIT, other]))
        self.assertTrue(isolated_from_daylight([dict(EDIT, filename=ROOT + "panel-sidebar/test/README.md")]))

    def test_unknown_shared_and_sensitive_paths_veto_the_whole_pr(self):
        for path in (
            ".github/daylight/README.md", ".github/workflows/package.yml",
            ".github/patches/floorp-runtime/daylight/snapshot.patch", "deno.lock", "package.json",
            "floorp-runtime.lock.json", "native/installer/setup.cpp", "libs/shared/register.ts",
            "static/branding/icon.svg", "bridge/loader-features/loader/test/index.ts",
            "tools/agentic_qa/daylight_scope.py", "tools/agentic_qa/test_scope.py", "_qa/cases.yaml",
            ROOT + "workspaces/_qa/cases.yaml",
            ROOT + "split-view/test/unknown.test.ts",
            ROOT + "split-view/test/passkey.test.ts", "other", EDIT["filename"].upper(),
            "../" + EDIT["filename"], EDIT["filename"] + "/../index.ts", EDIT["filename"] + ".js",
            EDIT["filename"].replace("/", "\\"), EDIT["filename"] + "\n", None, [],
        ):
            with self.subTest(path=path):
                self.assertFalse(isolated_from_daylight([EDIT, dict(EDIT, filename=path)]))

    def test_ordinary_ui_requires_complete_non_sensitive_diff(self):
        for name in ("workspaces/utils/backup-layout.ts", "split-view/index.ts", "panel-sidebar/layout.tsx"):
            row = dict(EDIT, filename=ROOT + name)
            self.assertTrue(isolated_from_daylight([row]))
            for term in ("WebAuthn", "signing", "daylight", "passkey", "USB", "updater"):
                self.assertFalse(isolated_from_daylight([dict(row, patch=row["patch"] + term)]))

    def test_incomplete_or_ambiguous_rows(self):
        for rows in (None, [], {}, [None], [EDIT, EDIT], [EDIT] * 300):
            self.assertFalse(isolated_from_daylight(rows))
        for edit in (
            dict(status="added"), dict(status="removed"), dict(status="copied"),
            dict(status="renamed"), dict(previous_filename="src/product.ts"),
            dict(additions=True), dict(deletions=-1), dict(changes=True), dict(changes=3),
            dict(patch=None), dict(patch=""), dict(patch="@@ -0,0 +1,2 @@\n+truncated"),
            dict(patch="@@ -1 +1 @@\n+missing old row"), dict(patch="@@ -0,0 +1 @@\n+foo\n+extra"),
            dict(patch="@@ -0,0 +1 @@\n+foo\x00"), dict(patch="binary"),
        ):
            with self.subTest(edit=edit):
                self.assertFalse(isolated_from_daylight([dict(EDIT, **edit)]))

    def test_review_sensitive_edits_even_under_test_paths(self):
        for word in ("Daylight", "WebAuthn", "register", "update", "branding", "release",
                     "CI", "import", "workflow", "USB", "signing", "installer", "passkey"):
            with self.subTest(word=word):
                self.assertFalse(isolated_from_daylight([dict(EDIT, patch=EDIT["patch"] + " " + word)]))
                deletion = dict(EDIT, patch="@@ -1 +0,0 @@\n-" + word, additions=0, deletions=1)
                self.assertFalse(isolated_from_daylight([deletion]))

    def test_second_hunk_sensitive_content_blocks_whole_ui_change(self):
        ui = ROOT + "panel-sidebar/data/data.ts"
        for before, after, safe in [("false", "true", True), ("USB", "true", False),
                                    ("false", "WebAuthn", False), ("daylight", "signing", False)]:
            with self.subTest(before=before, after=after):
                change = dict(filename=ui, status="modified", changes=4, additions=2, deletions=2,
                              patch="@@ -2 +2 @@\n-old\n+new\n@@ -9 +9 @@\n-" + before + "\n+" + after)
                self.assertIs(isolated_from_daylight([EDIT, change]), safe)

    def test_local_feature_with_helper_tests_and_hosted_steps(self):
        def add(path, line):
            return dict(EDIT, filename=path, status="added", patch="@@ -0,0 +1 @@\n+" + line)
        for feature in ("pwa", "split-view", "workspaces"):
            folder = ROOT + feature + "/"
            ui = dict(EDIT, filename=folder + "window.tsx",
                      patch='@@ -1,0 +2 @@\n+import { select } from "./field.ts";')
            helper = add(folder + "field.ts", "export function select() { input.select(); }")
            test = add(folder + "test/field.test.ts", 'import { select } from "../field.ts";')
            matrix = dict(EDIT, filename=f"browser-features/pages-settings/src/app/{feature}/_qa/cases.yaml",
                          patch="@@ -5,0 +6 @@\n+      - Verify selection on restart.")
            adapter = dict(EDIT, filename="tools/agentic_qa/auto_layout.py",
                           patch='@@ -6,0 +7 @@\n+    require(selected, "selection")')
            rows = [ui, helper, test, matrix, adapter]
            self.assertTrue(isolated_from_daylight(rows))
            self.assertFalse(isolated_from_daylight(rows[1:]))
            self.assertFalse(isolated_from_daylight([ui, test]))
            for text in ('import("./feature.ts")', 'Services.prefs.setStringPref("x", "y")',
                         'ChromeUtils.importESModule("other")', "appUpdateChannel", "productID",
                         'import { load } from "../../other/field.ts";', "signing", "installer"):
                self.assertFalse(isolated_from_daylight([ui, add(helper["filename"], text)]), text)
            self.assertFalse(isolated_from_daylight([ui, helper, dict(matrix, patch="@@ -5,0 +6 @@\n+    required: false")]))
            self.assertFalse(isolated_from_daylight([ui, helper, dict(adapter, patch="@@ -5,0 +6 @@\n+import sys")]))
            self.assertFalse(isolated_from_daylight([ui, helper, dict(ui, filename=folder + "other.ts", patch=None)]))

    def test_patch_line_boundaries(self):
        for separator in ("\u2028", "\u2029", "\f", "\v", "\x85"):
            for side in ("+", "-"):
                change = dict(EDIT, filename=ROOT + "pwa/address.ts",
                              additions=int(side == "+"), deletions=int(side == "-"))
                hunk = "@@ -1,0 +1 @@" if side == "+" else "@@ -1 +1,0 @@"
                change["patch"] = hunk + "\n" + side + "text" + separator + "Services.prefs"
                self.assertFalse(isolated_from_daylight([change]))

    def test_full_only_product_changes(self):
        from daylight_scope import ALL, floor
        renamed = dict(EDIT, status="renamed", previous_filename="native/old.cpp", filename="native/new.cpp")
        self.assertEqual(floor([renamed]), ALL)
        for path in (None, "other.ts", renamed["filename"]):
            self.assertIsNone(floor([dict(renamed, previous_filename=path)]))
        large = dict(EDIT, filename="native/app.cpp", patch="@@ -0,0 +1,501 @@\n" + "+text\n"*501,
                     additions=501, changes=501, deletions=0)
        self.assertEqual(floor([large]), ALL)
        self.assertIsNone(floor([dict(large, patch=large["patch"][:-6])]))
        self.assertIsNone(floor([dict(large, filename=EDIT["filename"])]))

    def test_preference_calls_and_long_identifiers(self):
        from daylight_scope import _critical
        self.assertFalse(_critical("set" * 18000))
        for name in ("setStringPref", "clearUserPref", "xSetBoolPREF", "reset_pref"):
            self.assertTrue(_critical(name))

    def test_product_and_uncertain_inputs_do_not_become_automatic_exclusions(self):
        from daylight_scope import ALL, floor, selected, IMPACT
        from contract import DAYLIGHT
        from mira_worker import DAYLIGHT_AREAS
        self.assertEqual(set(DAYLIGHT), ALL)
        self.assertEqual(set(DAYLIGHT_AREAS), IMPACT.keys())
        for path in (".github/daylight/build.sh", ".github/workflows/package.yml", "native/installer/run.cpp",
                     "static/branding/icon.svg", "tools/signing/check.py", "floorp-runtime.lock.json"):
            row = dict(EDIT, filename=path)
            self.assertEqual(floor([row]), ALL)
            self.assertEqual(floor([row, EDIT]), ALL)
            self.assertIsNone(floor([row, dict(EDIT, patch=None)]))
            self.assertIsNone(floor([row, dict(EDIT, filename="unknown.ts")]))
            self.assertFalse(isolated_from_daylight([EDIT, row]))
        for marker in ("REVIEW", "", "AFFECTED:", "AFFECTED:other", "AFFECTED:branding,branding"):
            with self.assertRaisesRegex(ValueError, "manual review"):
                selected(marker)
        for area in DAYLIGHT_AREAS:
            chosen = selected("AFFECTED:" + area)
            self.assertTrue(chosen)
            self.assertEqual("daylight.scheduled-delivery" in chosen, area != "branding", area)
            self.assertEqual("daylight.update-feed-publication" in chosen, area != "branding", area)
        self.assertEqual(selected("AFFECTED:branding,signing"), ALL)
        self.assertEqual(selected("AFFECTED:shared_updater"), ALL - {"daylight.full-mar-package"})
