# SPDX-License-Identifier: MPL-2.0
"""Offline control-flow checks. These do not supply product observations."""
from contextlib import contextmanager
from copy import deepcopy
import json
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import auto_layout as layout
from contract import CHECKPOINTS, CHECKPOINT_VIEWS
from settings_ui import Mismatch


class LayoutTest(unittest.TestCase):
    def test_reject_unknown_before_startup(self):
        with self.assertRaisesRegex(Mismatch, "unknown-layout-case"):
            layout.run(SimpleNamespace(key="other"))

    def test_no_workspace_and_rail_pref_replay_on_restart(self):
        key = "workspaces.restored-sidebar-workspaces"
        ctx = SimpleNamespace(key=key, prefs={"marionette.port": 1234})
        attempts = []

        @contextmanager
        def launch():
            attempts.append(deepcopy(ctx.prefs))
            yield Mock()

        ctx.launch = launch
        first, second = Mock(), Mock()
        first.rail.return_value = dict(tabs=["First", "Last"])
        second.rail.return_value = dict(tabs=["First", "Last"], vertical=True, selected="Last")
        second.select.side_effect = ["First", "Last"]
        second.selected.side_effect = ["Last", "Other", "Last", "Closed"]
        second.closed.side_effect = [1, 1, 0]
        second.bookmarks.side_effect = lambda label: bookmarks(second, label)
        second.js.side_effect = [True, True, 1]
        a = second.rail.return_value
        b = dict(tabs=["Other"], selected="Other", vertical=True)
        second.rail.side_effect = [a]*3 + [b]*4 + [a]*5
        bookmarks = layout.UI.bookmarks
        with patch.object(layout, "UI", side_effect=[first, second]), patch.object(layout.time, "sleep"):
            self.assertEqual(layout.run(ctx)["stages"], CHECKPOINTS[key])
        self.assertEqual(len(attempts), 2)
        self.assertEqual(attempts[0]["browser.startup.page"], 3)
        self.assertEqual(attempts[1], {"marionette.port": 1234})
        store = json.loads(attempts[0]["floorp.workspaces.v4.store"])
        self.assertEqual([row["name"] for _, row in store["data"]], ["A", "B"])
        self.assertEqual([c.args[0] for c in second.snap.call_args_list],
                         CHECKPOINT_VIEWS[key].split() + ["contact"])

    def test_bad_stages_cannot_qualify(self):
        for key, method, observations in (
            ("workspaces.reopen-layout", "_layout",
             [dict(restored_labels=[]), dict(hidden=["Two"]), dict(visible_panes=["Right", "Left"])]),
            ("workspaces.archive-history", "_archive",
             [dict(remaining=["B"]), dict(selected=2), dict(forward=[True]*6), dict(containers=[1]*6)]),
        ):
            for delta in observations:
                ctx = SimpleNamespace(key=key, prefs={}, launch=unittest.mock.MagicMock())
                with self.subTest(key=key, delta=delta), patch.object(layout, "UI"), \
                        patch.object(layout, method, return_value=dict(CHECKPOINTS[key], **delta)), \
                        self.assertRaisesRegex(Mismatch, "incorrect-workspace-observations"):
                    layout.run(ctx)
                ctx.launch.assert_called_once()

    def test_missing_control_does_not_repeat_click(self):
        ui = layout.UI.__new__(layout.UI)
        ui.js = Mock(return_value=False)
        with patch.object(layout.time, "monotonic", side_effect=[0, 1, 16]), \
                patch.object(layout.time, "sleep"), self.assertRaisesRegex(Mismatch, "missing-layout-control"):
            ui.click("#workspacesRestoreWorkspaceButton")
        ui.js.assert_called_once()
        self.assertNotIn(".click()", ui.js.call_args.args[0])

    def test_failed_history_flush_stops_before_archiving(self):
        ui = Mock()
        ui.client.command.return_value = {"value": False}
        with self.assertRaisesRegex(Mismatch, "container-flush"):
            layout._flush(ui)
        ui.client.command.assert_called_once()
        ui.click.assert_not_called()
