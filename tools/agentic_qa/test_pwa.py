# SPDX-License-Identifier: MPL-2.0
"""Synthetic interaction and proof checks. Never install or remove an application."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import contract
from cases import OPERATIONS, STABLE, discover
import pwa
from test_cases import PATHS, TRACKED, matrix
from test_contract import TARGET, plan_for, simulated_case


CASE = TRACKED["pwa.cancel-removal"]


class WebApps(unittest.TestCase):
    def test_separate_profile_on_all_products(self):
        self.assertTrue(CASE["required"])
        self.assertEqual(set(CASE["targets"]), STABLE)
        self.assertEqual(set(CASE["modes"]), {"pr", "stable"})
        self.assertEqual(CASE["steps"], ["startup", "pwa-cancel"])
        self.assertEqual(CASE["fixture"], "fresh")
        self.assertFalse(pwa.PREFS["floorp.browser.ssb.enabled"])
        for steps in (["startup", "pwa-cancel", "tabs"], ["startup", "navigate", "pwa-cancel"]):
            expected = {key: True for step in steps for key in OPERATIONS[step]}
            with self.subTest(steps=steps), self.assertRaises(ValueError):
                discover(matrix(steps=steps, expect=expected), PATHS)

    def test_reset_fixture_avoids_default_container_collision(self):
        apps = json.loads(pwa.reset_fixture())
        blue, red = sorted(apps.values(), key=lambda app: app["name"])
        self.assertEqual(blue["userContextId"], 0)
        self.assertNotIn(red["start_url"] + ":0", apps)
        self.assertIn(red["start_url"] + ":1", apps)
        case = TRACKED["pwa.reset-deleted-container"]
        self.assertTrue(case["required"])
        self.assertEqual(case["automation"], "browser")
        self.assertIn("Rename App", case["steps"][2])
        self.assertIn("QA Ocean", case["expect"]["criterion"])
        self.assertEqual(set(case["targets"]), STABLE)

    def test_manual_edit_profile_enables_manager_before_first_launch(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())) / "qa-edit"
        pwa.write_edit_fixture(root)
        prefs = dict(json.loads("[" + line[len("user_pref("):-2] + "]")
                     for line in (root / "user.js").read_text().splitlines())
        self.assertIs(prefs["floorp.browser.ssb.enabled"], True)
        self.assertIs(pwa.PREFS["floorp.browser.ssb.enabled"], False)
        self.assertEqual(prefs["floorp.experiments.participationPolicy"], "default")
        self.assertEqual(json.loads(prefs["floorp.experiments.disabled"]), [])
        assignment = json.loads(prefs["floorp.experiments.assignments.v1"])
        self.assertEqual(assignment["pwa_container_support"]["variantId"], "enabled")
        self.assertEqual((root / "ssb/ssb.json").read_text(), pwa.reset_fixture())
        with self.assertRaises(FileExistsError):
            pwa.write_edit_fixture(root)

    def test_confirmation_uses_same_page_in_an_isolated_guest_profile(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())) / "qa-remove"
        pwa.write_edit_fixture(root, same_page=True)
        self.assertEqual((root / "ssb/ssb.json").read_bytes(), pwa.STORE)
        self.assertIn('user_pref("floorp.browser.ssb.enabled", true)', (root / "user.js").read_text())
        self.assertFalse(pwa.PREFS["floorp.browser.ssb.enabled"])
        with self.assertRaises(FileExistsError):
            pwa.write_edit_fixture(root, same_page=True)
        item = TRACKED["pwa.confirm-removal"]
        self.assertTrue(item["required"])
        self.assertEqual(item["automation"], "browser")
        self.assertEqual(set(item["targets"]), STABLE)
        self.assertEqual(set(item["modes"]), {"pr", "stable"})
        self.assertIn("Click Uninstall once", item["steps"][2])
        self.assertIn("restart", item["steps"][3])
        for expected in ("before navigation", "qa-sample-1", pwa.URL + ":1", "only QA Red App"):
            self.assertIn(expected, item["expect"]["criterion"])

    def test_dialog_can_only_be_cancelled(self):
        client = Mock()
        client.command.return_value = {"value": {"element-6066-11e4-a52e-4f735466cecf": "button"}}
        client.script.side_effect = lambda js: 1280 if "innerWidth" in js else True
        capture = Mock()
        self.assertEqual(dict(ready=True, **pwa.cancel(client, capture)), CASE["expect"])
        capture.assert_called_once_with("sidebar", 1280)
        buttons = [c.args[1]["value"] for c in client.command.call_args_list if c.args[0] == "WebDriver:FindElement"]
        self.assertEqual(len(buttons), 3)
        self.assertEqual(buttons[0], '//a[@href="/features/webapps"]')
        self.assertIn('"QA Blue App"', buttons[1])
        self.assertTrue(buttons[1].endswith('//button[normalize-space(.)="Uninstall App"]'))
        self.assertEqual(buttons[2], '//*[@role="dialog"]//button[normalize-space(.)="Cancel"]')
        client.context.assert_called_with("chrome")

    def test_each_list_observation_requires_two_visible_rows(self):
        client = Mock()
        wait = Mock(return_value=True)
        client.script.return_value = 1280
        with patch("pwa.controls", return_value=(Mock(return_value=True), wait, Mock(), Mock())):
            pwa.cancel(client, Mock())
        listed = [c.args[1] for c in wait.call_args_list if c.args[0] != "wrong-app"]
        self.assertEqual(len(listed), 3)
        self.assertEqual(len(set(listed)), 1)
        js = """
        const assert = require('node:assert/strict');
        const location = {hash:'#/features/webapps'}, window = {NRGetInstalledApps(){}};
        const row = name => ({innerText:name, checkVisibility:()=>true,
                              getBoundingClientRect:()=>({width:10,height:10})});
        const blue = row('QA Blue App'), red = row('QA Red App');
        const rows = [blue, red];
        const document = {querySelector:()=>null, querySelectorAll:()=>rows};
        const listed = () => (""" + listed[0] + """);
        assert.equal(listed(),true);
        rows.push(red);
        assert.equal(listed(),false);
        rows.pop();
        red.checkVisibility = () => false;
        assert.equal(listed(),false);
        red.checkVisibility = () => true;
        blue.getBoundingClientRect = () => ({width:10, height:0});
        assert.equal(listed(),false);
        """
        subprocess.run(["node", "-e", js], check=True, timeout=10)

    def test_collapsed_navigation_is_opened_before_the_web_apps_link(self):
        client = Mock()
        client.command.return_value = {"value": {"element-6066-11e4-a52e-4f735466cecf": "button"}}
        client.script.side_effect = lambda js: 1024 if "innerWidth" in js else (
            "getClientRects" not in js or "dialog" in js
        )
        capture = Mock()
        self.assertEqual(dict(ready=True, **pwa.cancel(client, capture)), CASE["expect"])
        capture.assert_called_once_with("menu", 1024)
        commands = client.command.call_args_list
        self.assertEqual([c.args[0] for c in commands], ["WebDriver:FindElement", "WebDriver:ElementClick"] * 4)
        actions = [c.args[1]["value"] for c in commands[::2]]
        self.assertEqual(actions[:2], ['//button[@aria-label="Open navigation" and @aria-expanded="false"]',
                                       '//a[@href="/features/webapps"]'])
        self.assertIn('"QA Blue App"', actions[2])
        self.assertEqual(actions[3], '//*[@role="dialog"]//button[normalize-space(.)="Cancel"]')
        client.context.assert_called_with("chrome")

    def test_closed_or_unavailable_navigation_cannot_skip_to_the_page(self):
        for has_trigger in (False, True):
            client, capture = Mock(), Mock()
            client.command.return_value = {"value": {"element-6066-11e4-a52e-4f735466cecf": "button"}}
            client.script.side_effect = lambda js: (
                "getClientRects" not in js or ("Open navigation" in js and has_trigger)
            )
            with self.subTest(trigger=has_trigger), patch("settings_ui.time.sleep"), \
                    patch("settings_ui.time.monotonic", side_effect=range(100)), self.assertRaises(pwa.Mismatch):
                pwa.cancel(client, capture)
            client.navigate.assert_called_once_with("about:hub")
            self.assertEqual(client.command.call_count, 2 if has_trigger else 0)
            capture.assert_not_called()
            client.context.assert_called_with("chrome")

    def test_unavailable_settings_do_not_count(self):
        client = Mock()
        client.script.return_value = False
        with self.assertRaises(pwa.Mismatch):
            pwa.cancel(client, Mock())
        client.navigate.assert_not_called()
        client.script.return_value = True
        with patch("settings_ui.time.monotonic", side_effect=[0, 16]), self.assertRaises(pwa.Mismatch):
            pwa.cancel(client, Mock())
        client.command.assert_not_called()
        client.context.assert_called_with("chrome")

    def test_interaction_errors_only_identify_the_control(self):
        client = Mock()
        client.script.return_value = True
        client.command.side_effect = RuntimeError("private page data")
        with self.assertRaisesRegex(pwa.ControlUnavailable, "^open-web-apps$"):
            pwa.cancel(client, Mock())
        client.context.assert_called_with("chrome")

    def test_unsettled_dialog_is_neither_captured_nor_cancelled(self):
        client, capture = Mock(), Mock()
        client.script.side_effect = lambda js: "getAnimations" not in js
        client.command.return_value = {"value": {"element-6066-11e4-a52e-4f735466cecf": "button"}}
        with patch("settings_ui.time.sleep"), patch("settings_ui.time.monotonic", side_effect=range(100)), \
                self.assertRaisesRegex(pwa.Mismatch, "wrong-app"):
            pwa.cancel(client, capture)
        self.assertEqual(client.command.call_count, 4)
        capture.assert_not_called()
        client.context.assert_called_with("chrome")

    def test_deleted_or_modified_store_is_a_regression(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = root / "ssb.json"
        with self.assertRaises(pwa.Mismatch):
            pwa.check_store(store)
        store.write_bytes(pwa.STORE)
        self.assertEqual(pwa.check_store(store), pwa.STORE_DIGEST)
        apps = json.loads(pwa.STORE)
        self.assertEqual(len(apps), 2)
        self.assertEqual({app["userContextId"] for app in apps.values()}, {0, 1})
        store.write_bytes(pwa.STORE.replace(b"Blue", b"Grey"))
        with self.assertRaises(pwa.Mismatch):
            pwa.check_store(store)

    def test_a_claim_of_cancellation_needs_matching_disk_evidence_after_exit(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        plan = plan_for()
        plan["cases"].append(CASE)
        plan["order"].append(CASE["key"])
        plan["audit"]["digest"] = contract.digest(plan["cases"])
        contract.check_plan(plan, contract.digest(plan), plan["run"], plan["attempt"])
        row = simulated_case(root, CASE, plan["candidates"][TARGET], 0, plan)
        contract.record(plan, TARGET, [row], root)
        log = root / "0.json"
        original = contract.read_json(log)

        def check(tail, change=None):
            data = dict(original, events=[*original["events"], *tail])
            if change:
                data["events"][2] = dict(data["events"][2], **change)
            log.write_bytes(contract.canonical(data))
            row["evidence"][log.name] = contract.proof_file(root, log.name)
            contract.check_proof(row, CASE, root, set(), {}, contract.binding(plan, TARGET, CASE))

        valid = [{"pwa_store_sha256": pwa.STORE_DIGEST}]
        check(valid)
        check(valid, dict(navigation="sidebar", viewport_css_px=1280))
        for change in (dict(navigation="direct"), dict(viewport_css_px=True), dict(prompt="0-2.png"),
                       dict(prompt="missing-prompt.png")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                check(valid, change)
        for tail in ([], [{"pwa_store_sha256": "0" * 64}]):
            with self.subTest(tail=tail), self.assertRaises(ValueError):
                check(tail)
        (root / "0-prompt.png").write_bytes((root / "0-2.png").read_bytes())
        row["evidence"]["0-prompt.png"] = original["screens"]["0-prompt.png"] = original["screens"]["0-2.png"]
        with self.assertRaises(ValueError):
            check(valid)
