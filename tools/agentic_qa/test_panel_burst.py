# SPDX-License-Identifier: MPL-2.0
"""Supplemental panel preference notifications."""
import unittest
from unittest.mock import MagicMock

import design_schema as design
import dynamic_browser as browser
from settings_ui import Mismatch


class PanelBurst(unittest.TestCase):
    def setUp(self):
        self.steps = [
            dict(op="vertical_on", expect=dict(named=True, tablist=True, vertical=True)),
            dict(op="panel_on", expect=dict(named=True, tablist=True, panel=True)),
            dict(op="panel_burst", expect=dict(named=True, tablist=True, panel=True,
                 panelEnabled=True, vertical=True, writes=4, notifications=2)),
        ]

    def test_supplemental_contract(self):
        self.assertNotIn("panel_burst", design.SCHEMA)
        case = dict(id="writes", rationale="Check repeated external writes", path="ui.ts",
                    line="+pref", targets=["linux-x64"], steps=self.steps)
        changes = [{"filename": "ui.ts", "patch": "+pref"}]
        with self.assertRaises(ValueError):
            design.validate([case], changes)
        design.validate([case], changes, supplemental=True)
        with self.assertRaises(ValueError):
            design.validate_steps(self.steps)
        with self.assertRaises(ValueError):
            design.verification(design.compile_case(case))
        evidence = design.verification(design.compile_case(case), supplemental=True)
        self.assertIn("s2", evidence["visual"])
        self.assertIn("notifications", evidence["assertions"][2]["method"])
        for steps in (self.steps * 2, self.steps[1:]):
            with self.assertRaises(ValueError):
                design.validate_steps(steps, supplemental=True)
            with self.assertRaises(ValueError):
                browser.validate(steps)
        for field, value in (("writes", 2), ("notifications", 4), ("vertical", False), ("panel", 1)):
            steps = self.steps[:2] + [dict(op="panel_burst", expect=self.steps[2]["expect"] | {field: value})]
            with self.assertRaises(ValueError):
                design.validate_steps(steps, supplemental=True)
            with self.assertRaises(ValueError):
                browser.validate(steps)

    def test_single_dispatch_and_missing_or_inconsistent_measurements(self):
        ctx = MagicMock()
        client = ctx.launch.return_value.__enter__.return_value
        state = dict(id="one", tabs=1, page="blank", named=True, tablist=True,
                     vertical=True, panel=True, panelEnabled=True)
        measurements = dict(writes=4, notifications=2)
        client.script.side_effect = [True, state, True, state, True, state, measurements, state]
        self.assertEqual(browser.run(ctx, self.steps)["trace"][-1]["actual"], self.steps[2]["expect"])
        self.assertEqual(ctx.capture.call_count, 3)
        self.assertEqual(sum(c.args[0] == browser.PANEL_BURST for c in client.script.call_args_list), 1)
        for result in (None, False, {}, dict(writes=4, notifications=1), dict(writes=4.0, notifications=2)):
            client.script.side_effect = [True, state, True, state, True, state, result, state]
            with self.assertRaises(Mismatch):
                browser.run(ctx, self.steps)
