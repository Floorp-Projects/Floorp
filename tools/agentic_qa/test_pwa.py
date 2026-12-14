# SPDX-License-Identifier: MPL-2.0
"""Synthetic interaction and proof checks. Never install or remove an application."""
import json
from pathlib import Path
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

    def test_dialog_can_only_be_cancelled(self):
        client = Mock()
        client.script.return_value = True
        client.command.return_value = {"value": {"element-6066-11e4-a52e-4f735466cecf": "button"}}
        self.assertEqual(dict(ready=True, **pwa.cancel(client)), CASE["expect"])
        buttons = [c.args[1]["value"] for c in client.command.call_args_list if c.args[0] == "WebDriver:FindElement"]
        self.assertEqual(len(buttons), 3)
        self.assertEqual(buttons[0], '//a[@href="/features/webapps"]')
        self.assertIn('"QA Blue App"', buttons[1])
        self.assertTrue(buttons[1].endswith('//button[normalize-space(.)="Uninstall App"]'))
        self.assertEqual(buttons[2], '//*[@role="dialog"]//button[normalize-space(.)="Cancel"]')
        client.context.assert_called_with("chrome")

    def test_unavailable_settings_do_not_count(self):
        client = Mock()
        client.script.return_value = False
        with self.assertRaises(pwa.Mismatch):
            pwa.cancel(client)
        client.navigate.assert_not_called()
        client.script.return_value = True
        with patch("pwa.time.monotonic", side_effect=[0, 16]), self.assertRaises(pwa.Mismatch):
            pwa.cancel(client)
        client.command.assert_not_called()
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

        def check(tail):
            data = dict(original, events=[*original["events"], *tail])
            log.write_bytes(contract.canonical(data))
            row["evidence"][log.name] = contract.proof_file(root, log.name)
            contract.check_proof(row, CASE, root, set(), {}, contract.binding(plan, TARGET, CASE))

        check([{"pwa_store_sha256": pwa.STORE_DIGEST}])
        for tail in ([], [{"pwa_store_sha256": "0" * 64}]):
            with self.subTest(tail=tail), self.assertRaises(ValueError):
                check(tail)
