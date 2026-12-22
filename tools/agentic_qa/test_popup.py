# SPDX-License-Identifier: MPL-2.0
import os
import platform
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock
import unittest
from unittest.mock import Mock, patch

import popup
from settings_ui import Mismatch


class Popup(unittest.TestCase):
    def test_native_capture_never_reads_local_display(self):
        client = Mock()
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(ValueError):
            popup.snapshot(client, "menu")
        client.command.assert_not_called()

    def test_widget_bounds_and_scaling(self):
        normal = dict(left=0, top=0, width=1366, height=768)
        view = [1366, 768, 1061, 81, 1361, 767]
        self.assertEqual(popup.region(view, normal), dict(left=1061, top=81, width=300, height=686))
        self.assertEqual(popup.region(view, dict(normal, width=2732, height=1536)),
                         dict(left=2122, top=162, width=600, height=1372))
        for bad in (None, [], [1366, 768, 0, 0, 1366, 768], [1366,768,-1,5,299,600],
                    [1366,768,1056,76,1366,772], [1366,768,False,0,300,200]):
            with self.assertRaises(Mismatch):
                popup.region(bad, normal)
        for monitor in (dict(normal, top=15), dict(normal, width=1920)):
            with self.assertRaises(Mismatch):
                popup.region(view, monitor)

    def test_guest_only_capture_requires_stable_widget_and_pixels(self):
        import test_contract
        client = Mock()
        box = [1366, 768, 1061, 81, 1361, 767]
        mss = MagicMock()
        display = mss.mss.return_value.__enter__.return_value
        display.monitors = [None, dict(left=0, top=0, width=1366, height=768)]
        frame = SimpleNamespace(width=300, height=686, size=(300, 686), rgb=b"abcxyz" * (150 * 686))
        display.grab.return_value = frame
        mss.tools.to_png.return_value = test_contract.screenshot()
        with patch.dict(sys.modules, {"mss": mss, "mss.tools": mss.tools}), patch.dict(
                os.environ, GITHUB_ACTIONS="true", RUNNER_ENVIRONMENT="github-hosted",
                QA_OFFLINE=platform.system()):
            client.command.return_value = {"value": box}
            popup.snapshot(client, "menu")
            display.grab.assert_called_once_with(dict(left=1061, top=81, width=300, height=686))
            client.command.side_effect = [dict(value=box), dict(value=None)]
            with self.assertRaisesRegex(Mismatch, "popup-moved"):
                popup.snapshot(client, "menu")
            client.command.side_effect = None
            frame.rgb = b"abc" * (300 * 686)
            with self.assertRaisesRegex(Mismatch, "empty-popup"):
                popup.snapshot(client, "menu")
            mss.tools.to_png.assert_called_once()
