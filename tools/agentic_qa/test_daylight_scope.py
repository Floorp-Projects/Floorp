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
