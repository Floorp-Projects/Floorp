# SPDX-License-Identifier: MPL-2.0
import hashlib
import tempfile
import unittest
from unittest.mock import patch

import local_pages
from cases import STABLE
from test_cases import TRACKED


class ContainerProfile(unittest.TestCase):
    def test_container_profile_preserves_an_intentional_blank_entry(self):
        import browser
        item = TRACKED["workspaces.container-history"]
        self.assertTrue(item["required"])
        self.assertEqual(set(item["targets"]), STABLE)
        self.assertEqual(set(item["modes"]), {"pr", "stable"})
        with tempfile.TemporaryDirectory() as root, patch.object(tempfile, "tempdir", root), local_pages.serve() as pages:
            profile, record, checksum = local_pages.container_profile(pages)
            self.assertEqual(record.parent, profile / "workspaces" / "backup")
            self.assertRegex(record.name, r"^backup-[0-9]{8}-[0-9]{6}-[0-9a-f]{8}\.jsonlz4$")
            data = record.read_bytes()
            self.assertEqual(hashlib.sha256(data).hexdigest(), checksum)
            self.assertEqual(data[:8], b"mozLz40\0")
            backup = browser.session.decode(data)
            self.assertEqual((backup["version"], backup["mode"], backup["kind"]), (2, "tabs", "manual"))
            self.assertGreater(backup["capturedAt"], 0)
            window, = backup["windows"]
            self.assertTrue(window["isFocused"])
            tab, = window["tabs"]
            self.assertTrue(tab["isSelected"])
            self.assertEqual((tab["userContextId"], tab["state"]["userContextId"], tab["state"]["index"]), (1, 1, 3))
            self.assertEqual([e["url"] for e in tab["state"]["entries"]], ["about:blank", pages.first, pages.last])
            self.assertEqual((tab["url"], tab["title"], tab["pinned"]), (pages.last, "Last", False))
            self.assertEqual(tab["state"]["entries"], [
                {"url": url, "title": url} for url in ("about:blank", pages.first, pages.last)])
            self.assertEqual(tab["state"]["entries"][tab["state"]["index"] - 1]["url"], tab["url"])
