# SPDX-License-Identifier: MPL-2.0
from copy import deepcopy
import unittest

import gap_review as gr


class Gaps(unittest.TestCase):
    def setUp(self):
        self.plan = dict(mode="pr", candidates={"linux-x64": {}}, change={"diff": [{"path": "file"}]})
        self.summary = dict(results=[dict(target="linux-x64", key="some.case", status="pass", observed={})],
                            investigate=[])
        self.gap = dict(id="g1", reason="Missing interaction with a private window", path="file",
                        targets=["linux-x64"], observed=[dict(target="linux-x64", key="some.case")])

    def test_only_coverage_with_current_measurements(self):
        gr.validate_gaps(self.plan, self.summary, [self.gap])
        for bad in ([], [self.gap]*2, [dict(self.gap, path="other")], [dict(self.gap, targets=[])],
                    [dict(self.gap, targets=["windows-x64"])], [dict(self.gap, observed=[])],
                    [dict(self.gap, observed=[dict(target="linux-x64", key="missing")])]):
            with self.assertRaises(ValueError):
                gr.validate_gaps(self.plan, self.summary, bad)
        for status in ("blocked", "fail", "unknown"):
            summary = deepcopy(self.summary)
            summary["results"][0]["status"] = status
            with self.assertRaises(ValueError):
                gr.validate_gaps(self.plan, summary, [self.gap])
        for plan in (dict(self.plan, supplement={}), dict(self.plan, mode="stable")):
            with self.assertRaises(ValueError):
                gr.validate_gaps(plan, self.summary, [self.gap])

    def test_reassessment_requires_exact_resolution(self):
        steps = [dict(op="window_private"), dict(op="inspect_sidebar")]
        request = dict(gaps=[self.gap], cases=[dict(id="private", steps=steps)])
        row = dict(id="g1", case="generated.private", target="linux-x64", step=1,
                   reason="Measured the private window sidebar on Linux")
        gr.check_resolution(request, [row])
        for bad in ([], [row, row], [dict(row, step=True)], [dict(row, step=2)],
                    [dict(row, target="macos-arm64")], [dict(row, case="other")]):
            with self.assertRaises(ValueError):
                gr.check_resolution(request, bad)


class Closure(unittest.TestCase):
    def test_only_independently_reviewed_same_attempt_can_close(self):
        import os
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from unittest.mock import patch
        import controller as ci
        import gap_mira
        from test_supplement_batch import plan
        from test_controller import generated, TARGET

        parent = plan()
        del parent["supplement"]
        parent["change"] = dict(diff=[dict(path="test.js", patch="+mock")])
        parent["audit"]["design"] = {"risks": "navigation"}
        row = dict(target=TARGET, key="explore.follow-up", status="pass", observed={})
        original = dict(results=[row], investigate=[])
        gap = dict(id="g1", path="test.js", reason="Observe the reverse navigation order",
                   targets=[TARGET], observed=[dict(target=TARGET, key=row["key"])])
        observation = dict(session="observer", visual={}, findings=[], gaps=[gap])
        case = dict(generated(), id="reverse", steps=generated()["steps"][::-1])
        signature = dict(id=20, body="test only")
        self.enterContext(patch.object(ci.verification, "verify_observation"))
        self.enterContext(patch.object(ci, "role", return_value=("designer", dict(cases=[case]))))
        request = ci.design_extra(parent, original, observation)
        extra = gr.compile_plan(parent, request, signature)
        ci.check_plan(extra, ci.digest(extra), parent["run"], parent["attempt"])
        result = dict(results=[dict(row, key="generated.reverse")], receipts={}, investigate=[])
        resolution = dict(id="g1", case="generated.reverse", target=TARGET, step=1,
                          reason="First page was reached from the last page")
        ci.role.return_value = ("fresh", dict(findings=[], resolved=[resolution]))
        self.enterContext(patch.object(ci.visual, "review", return_value=(None, [])))
        full = ci.review_extra(parent, original, observation, extra, result)
        tmp = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, GITHUB_STEP_SUMMARY=str(tmp / "log")))
        self.enterContext(patch.object(ci, "result_artifacts", return_value={}))
        self.enterContext(patch.object(ci, "check_results", return_value=result))
        self.enterContext(patch.object(gap_mira, "verify", return_value=signature))
        ci.verify_closure(parent, original, full)
        for path, value in [
            (["plan", "attempt"], 99), (["plan", "supplement", "signature", "body"], "changed"),
            (["review", "session"], "designer"), (["review", "resolved"], []),
            (["review", "findings"], ["uncertain"]), (["summary", "results"], []),
            (["summary", "results", 0, "status"], "fail"),
        ]:
            changed = deepcopy(full)
            node = changed["closure"]
            for key in path[:-1]:
                node = node[key]
            node[path[-1]] = value
            with self.subTest(path=path), self.assertRaises(ValueError):
                ci.verify_closure(parent, original, changed)
        with self.assertRaises(ValueError):
            ci.verify_closure(parent, dict(original, receipts={"changed": True}), full)
