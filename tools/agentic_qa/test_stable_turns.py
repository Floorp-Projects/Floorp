# SPDX-License-Identifier: MPL-2.0
"""Run the real full-patch partitioner with synthetic ACP turns."""
import asyncio
from copy import deepcopy
import unittest

import controller
from contract import check_plan, digest
import devin
import stable_turns
import test_controller


class FullReview(unittest.TestCase):
    def setUp(self):
        self.fixture = test_controller.Controller()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.setUp()
        self.data = self.fixture.stable_input()
        self.rows = [dict(path=str(i), patch=str(i) * 60000, incomplete=False, status="modified")
                     for i in range(3)]
        self.data["context"]["diff"] = self.rows
        self.calls = []
        self.bad = {}
        self.fixture.ask.side_effect = self.ask

    def ask(self, prompt, payload, *, dialogue=None):
        if not dialogue:
            return "executor", dict(order=[c["key"] for c in payload["cases"]], explore=[], probe=['startup','tabs'])
        stage = "create" if not self.calls else "audit"

        async def send(instructions, data):
            devin._prompt(instructions, data)
            self.calls.append((stage, deepcopy(data)))
            if "part" in data:
                response = dict(part=data["part"], summary="Checked migration", findings=[])
            elif stage == "create":
                response = dict(impact="No migration effects", additions=[], reviewed_full=data["receipt"])
            else:
                response = dict(approved=True, findings=[], reviewed_full=data["receipt"])
            response.update(self.bad.get(len(self.calls), {}))
            return response

        return stage, asyncio.run(dialogue(send))

    def test_full_records_both_sessions_and_pinned_receipts(self):
        plan = controller.instructions(self.data)
        for role in ("create", "audit"):
            self.assertEqual([row for stage, data in self.calls if stage == role
                              for row in data.get("diff", [])], self.rows)
        self.assertEqual(len(self.calls), 8)
        for role in ("create", "audit"):
            for field in ("part", "summary", "prompt"):
                changed = deepcopy(plan)
                changed["audit"]["full_review"][role]["records"][0][field] = "stale"
                with self.assertRaises(ValueError):
                    check_plan(changed, digest(changed), changed["run"], changed["attempt"])

    def test_stop_at_first_invalid_turn(self):
        for n, bad in ((1, dict(summary=" ")), (2, dict(findings=["risk"])), (3, dict(part="stale")),
                       (4, dict(reviewed_full="wrong")), (5, dict(extra=True)), (6, dict(findings=None)),
                       (7, dict(summary="x"*2049)), (8, dict(approved=False)), (8, dict(reviewed_full=""))):
            self.calls.clear()
            self.bad = {n: bad}
            with self.subTest(n=n), self.assertRaises(ValueError):
                controller.instructions(deepcopy(self.data))
            self.assertEqual(len(self.calls), n)

    def test_bounds(self):
        for rows in ([], self.rows * 2, [dict(self.rows[0], incomplete=True)],
                     [dict(self.rows[0], patch="x"*116001)],
                     [dict(self.rows[0], path=str(i)) for i in range(9)]):
            with self.assertRaises(ValueError):
                stable_turns.batches(rows)
