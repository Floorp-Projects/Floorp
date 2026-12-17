# SPDX-License-Identifier: MPL-2.0
"""Synthetic worksheets only. No product execution or GitHub calls."""
from pathlib import Path
import tempfile
import unittest

import contract as qa
from manual_form import prepare, worksheet
from test_cases import TRACKED
from test_contract import TARGET, manual_identity, plan_for, screenshot


class ManualFormTest(unittest.TestCase):
    def test_matrix(self):
        for mode, total in [("pr", 38), ("stable", 40)]:
            plan = plan_for(mode)
            count = 0
            for item in TRACKED.values():
                if mode not in item["modes"] or item["automation"] != "manual":
                    continue
                for target in set(item["targets"]) & plan["candidates"].keys():
                    form = worksheet(plan, target, item)
                    self.assertIsNone(form["status"])
                    self.assertIsNone(form["measured"]["criterion"])
                    self.assertEqual("previous_running" in form, item["fixture"] == "previous-stable")
                    count += 1
            self.assertGreaterEqual(count, total)
            with self.assertRaises(ValueError):
                worksheet(plan, TARGET, TRACKED["common.smoke"])

    def test_local_draft_round_trip(self):
        plan = plan_for()
        item = TRACKED["common.two-window-restart"]
        plan["cases"].append(item)
        plan["order"].append(item["key"])
        plan["audit"]["digest"] = qa.digest(plan["cases"])
        qa.check_plan(plan, qa.digest(plan), plan["run"], plan["attempt"])
        form = worksheet(plan, TARGET, item)
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "form.json"

            def draft(**edits):
                path.write_bytes(qa.canonical(dict(form, **edits)))
                return prepare(plan, TARGET, item, path)

            for index, name in enumerate([form["screenshot"], *form["views"].values()]):
                (path.parent / name).write_bytes(screenshot(index))
            with self.assertRaises(ValueError):
                draft()
            form.update(manual_identity(plan, item), status="pass", observed="Synthetic window check",
                        measured=item["expect"], stages=qa.CHECKPOINTS[item["key"]])
            comment = dict(id=1, user=dict(id=2, type="User"), commit_id=plan["head"],
                           created_at="t", updated_at="t", body=draft())
            proof = form["binding"]
            result = qa.manual_confirmations(plan, {proof: item}, [comment], {2})
            self.assertEqual(result[0]["binding"], proof)
            for edits in [dict(status="fail"), dict(binding="a"*64), dict(screenshot="../private.png"),
                          dict(stages={}), dict(measured={}), dict(running=dict(form["running"], sha256="0"*64))]:
                with self.assertRaises(ValueError):
                    draft(**edits)
            (path.parent / form["screenshot"]).write_bytes(screenshot(1))
            with self.assertRaisesRegex(ValueError, "Repeated checkpoint"):
                draft()
