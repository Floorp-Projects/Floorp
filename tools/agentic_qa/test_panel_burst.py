# SPDX-License-Identifier: MPL-2.0
"""Supplemental panel preference notifications."""
import subprocess
import unittest
from unittest.mock import MagicMock, patch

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

    def test_burst_script_counts_transitions_and_removes_observer(self):
        # Execute the supplemental operation itself. Initial PR browser plans
        # cannot call a command outside their protected base schema.
        js = """
const assert = require("node:assert/strict");
const run = Function("window", "Services", "ChromeUtils", require("node:fs").readFileSync(0, "utf8"));
const key = "floorp.panelSidebar.enabled";
for (const mode of ["transition", "every-write", "missing", "wrong-key", "throw"]) {
    const writes = [];
    let enabled = true, observer = null;
    const prefs = {
        getBoolPref(name) { assert.equal(name, key); return enabled; },
        addObserver(name, fn) { assert.equal(name, key); assert.equal(observer, null); observer = fn; },
        removeObserver(name, fn) { assert.equal(name, key); assert.equal(observer, fn); observer = null; },
        setBoolPref(name, value) {
            assert.equal(name, key);
            writes.push(value);
            const changed = value !== enabled;
            enabled = value;
            if (mode === "throw") throw Error("write failed");
            if ((changed && mode !== "missing") || mode === "every-write")
                observer(null, "nsPref:changed", mode === "wrong-key" ? "other" : key);
        }
    };
    const invoke = () => run({wrappedJSObject:{gBrowser:{tabContainer:{verticalMode:true}}}},
        {prefs, wm:{getEnumerator:()=>[]}}, {importESModule:()=>({})});
    if (mode === "throw") assert.throws(invoke, /write failed/);
    else if (mode === "transition") {
        assert.deepEqual(invoke(), {writes:4, notifications:2});
        assert.deepEqual(writes, [false, false, true, true]);
        assert.equal(enabled, true);
    } else assert.equal(invoke(), null);
    assert.equal(observer, null);
}
"""
        subprocess.run(["node", "-e", js], input=browser.PANEL_BURST, text=True, check=True, timeout=10)

    def test_live_panel_toggle_is_bound_to_the_current_window_and_preference(self):
        for private in (False, True):
            before = dict(id="source", private=private, windows=2, vertical=True,
                          panel=True, panelEnabled=True, named=True, tablist=True)
            for op in ("panel_off", "panel_off", "panel_on", "panel_on"):
                enabled = op == "panel_on"
                after = dict(before, panel=enabled, panelEnabled=enabled)
                with patch.object(browser, "state", return_value=after):
                    self.assertEqual(browser.settled(None, None, op, before), after)
                for change in (dict(private=not private), dict(id="other"), dict(windows=1), dict(vertical=False)):
                    with patch.object(browser, "state", return_value=dict(after, **change)), self.assertRaises(Mismatch):
                        browser.settled(None, None, op, before)
                for change in (dict(panel=not enabled), dict(panelEnabled=not enabled), dict(panelEnabled=None),
                               dict(panelEnabled=int(enabled))):
                    with patch.object(browser, "state", return_value=dict(after, **change)), \
                            patch.object(browser, "wait", side_effect=lambda probe, _: probe()):
                        self.assertIsNone(browser.settled(None, None, op, before))
                with patch.object(browser, "state", side_effect=[dict(after, panel=not enabled), after]), \
                        patch.object(browser.time, "sleep"):
                    self.assertEqual(browser.settled(None, None, op, before), after)
                before = after

    def test_single_dispatch_and_missing_or_inconsistent_measurements(self):
        ctx = MagicMock()
        client = ctx.launch.return_value.__enter__.return_value
        state = dict(id="one", private=False, windows=1, tabs=1, page="blank", named=True, tablist=True,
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
