# SPDX-License-Identifier: MPL-2.0
"""Supplemental jobs consume only new cases, while still validating the parent."""
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import sys
import unittest
from unittest.mock import Mock, patch

import contract
import design_schema
import product
import transport
import verification
import vision_report
from test_contract import ATTEMPT, RUN, TARGET, plan_for, simulated_case
from test_controller import generated, with_feedback


def plan():
    original = plan_for()
    original["probe"] = design_schema.compile_case(generated())
    original["verification"] = dict(cases=verification.matrix(original["cases"]),
                                    probe=design_schema.verification(original["probe"]))
    with_feedback(original)
    actions = [design_schema.compile_case(dict(generated(), id="additional", targets=[TARGET]))]
    return dict(original, supplement=dict(actions=actions, parent=contract.digest(original),
                verification=verification.matrix(actions), request={}, signature={}))


class Supplements(unittest.TestCase):
    def setUp(self):
        self.plan = plan()
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.validate = Mock()
        self.enterContext(patch.dict(sys.modules, gap_review=SimpleNamespace(validate_supplement=self.validate)))

    def check(self):
        contract.check_plan(self.plan, contract.digest(self.plan), RUN, ATTEMPT)

    def test_parent_and_signed_request_validation(self):
        self.check()
        self.validate.assert_called_once_with(self.plan)
        self.validate.side_effect = ValueError("unsigned")
        with self.assertRaisesRegex(ValueError, "unsigned"):
            self.check()
        self.plan["feedback"]["sessions"].append("mutated")
        with self.assertRaisesRegex(ValueError, "parent"):
            self.check()

    def test_reject_weakened_or_duplicate_supplement(self):
        for change in (dict(required=False), dict(automation="auto"), dict(targets=[]),
                       dict(targets=["other"]), dict(key=self.plan["cases"][0]["key"])):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.plan = plan()
                self.plan["supplement"]["actions"][0].update(change)
                self.check()
        self.plan = plan()
        self.plan["supplement"]["verification"].clear()
        with self.assertRaises(ValueError):
            self.check()

    def test_only_new_actions_and_exact_targets(self):
        action, = self.plan["supplement"]["actions"]
        self.assertEqual(contract.execution_targets(self.plan), [TARGET])
        self.assertEqual(contract.batch(self.plan, TARGET), [action])
        self.assertFalse(contract.batch(self.plan, "windows-x64"))
        row = simulated_case(self.root, action, self.plan["candidates"][TARGET], 0, self.plan)
        contract.record(self.plan, TARGET, [row], self.root)
        roots = {TARGET: self.root}
        self.assertEqual(contract.inspect_results(self.plan, roots)["results"][0]["key"], action["key"])
        with self.assertRaisesRegex(ValueError, "Incomplete runner"):
            contract.inspect_results(self.plan, {})
        with self.assertRaisesRegex(ValueError, "Incomplete runner"):
            contract.inspect_results(self.plan, dict(roots, extra=self.root))
        self.plan["attempt"] += 1
        with self.assertRaisesRegex(ValueError, "identity"):
            contract.inspect_results(self.plan, roots)

    def test_reassessment_binds_only_supplemental_images_to_their_actual_target(self):
        import visual
        case, = self.plan["supplement"]["actions"]
        root = self.root / TARGET
        root.mkdir()
        row = simulated_case(root, case, self.plan["candidates"][TARGET], 0, self.plan)
        contract.record(self.plan, TARGET, [row], root)
        turns = visual.image_turns(visual.frames(self.plan, root, TARGET))
        records = list(verification.manifest(self.plan, TARGET, root, turns).values())
        self.assertEqual(len(records), len(case["steps"]))
        review = dict(session=None, images=records)
        observation = dict(session="fresh", findings=[], visual={TARGET: review})
        verification.verify_observation(self.plan, self.root, observation)
        for reports in ({}, {"windows-x64": review}, {TARGET: review, "windows-x64": review},
                        {TARGET: dict(review, images=records[:-1])},
                        {TARGET: dict(review, images=list(reversed(records)))}):
            with self.assertRaises(ValueError):
                verification.verify_observation(self.plan, self.root, dict(observation, visual=reports))

    def test_product_rejects_wrong_phase_and_target_before_download(self):
        contract.write_plan(self.root / "plan.json", self.plan)
        with (patch.object(product, "WORK", self.root),
              patch.object(product, "fetch_package") as fetch,
              patch.object(sys, "argv", ["product.py", "fetch"]),
              patch.dict(os.environ, GITHUB_RUN_ID=str(RUN), GITHUB_RUN_ATTEMPT=str(ATTEMPT),
                         QA_PLAN_SHA=contract.digest(self.plan), QA_KIND="gate", QA_TARGET="windows-x64")):
            with self.assertRaisesRegex(ValueError, "phase"):
                product.main()
            os.environ["QA_KIND"] = "supplement"
            with self.assertRaisesRegex(ValueError, "target"):
                product.main()
            fetch.assert_not_called()
            os.environ["QA_TARGET"] = TARGET
            product.main()
            fetch.assert_called_once_with(self.plan["candidates"][TARGET], self.root / "current")

    def test_result_failure_never_erased_by_supplement(self):
        action, = self.plan["supplement"]["actions"]
        for status in ("blocked", "fail"):
            row = simulated_case(self.root, action, self.plan["candidates"][TARGET], 0, self.plan)
            row["status"] = status
            contract.record(self.plan, TARGET, [row], self.root)
            with self.subTest(status=status), self.assertRaisesRegex(ValueError, "blocked|Product failure"):
                contract.inspect_results(self.plan, {TARGET: self.root})

    def test_supplement_artifacts_are_separate(self):
        item = dict(name=f"qa-results-{RUN}-{ATTEMPT}-{TARGET}", id=7, expired=False, size_in_bytes=10,
                    workflow_run=dict(id=RUN, head_sha=self.plan["base"]), digest="sha256:"+"1"*64)
        with patch.object(transport, "github_api", return_value=dict(artifacts=[item], total_count=1)):
            with self.assertRaisesRegex(ValueError, "Missing or duplicate"):
                transport.result_artifacts(self.plan)
            item["name"] = f"qa-supplement-{RUN}-{ATTEMPT}-{TARGET}"
            self.assertEqual(transport.result_artifacts(self.plan), {TARGET: item})
        with patch.object(transport, "download") as download, patch.object(transport, "unpack"):
            vision_report.fetch(self.plan, self.root / "pixels", {TARGET: "42:" + "a"*64})
            download.assert_called_once()
