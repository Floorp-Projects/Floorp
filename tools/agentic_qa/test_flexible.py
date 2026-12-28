# SPDX-License-Identifier: MPL-2.0
import asyncio
import json
import unittest
from copy import deepcopy
from unittest.mock import AsyncMock, patch

import controller
import design_schema
import mira_worker
import scope
import test_controller
from contract import batch, check_plan, digest
from test_contract import RUN, ATTEMPT, TARGET

CHANGE = dict(filename="browser-features/chrome/common/panel-sidebar/components/header.css",
              status="modified", additions=1, deletions=1, changes=2,
              patch="@@ -1 +1 @@\n-color: blue;\n+color: red;")
CHOICE = dict(areas=["common", "panel-sidebar"], targets=[TARGET],
              reason="Check the sidebar on Linux. Minor theme differences remain.", decision="WARN")
DESIGN = dict(cases=[], fixed=CHOICE)


class Selection(unittest.IsolatedAsyncioTestCase):
    def test_scope(self):
        design_schema.validate_design(DESIGN, [CHANGE])
        css = dict(CHANGE, filename="browser-features/chrome/common/workspaces/toolbar/styles.css",
                   patch="@@ -1 +1 @@\n-.foo,\n+.workspaceRestoreToggle,")
        design_schema.validate_design(DESIGN, [css])
        self.assertFalse(design_schema.fixed_eligible([dict(css, filename=css["filename"] + ".ts")]))
        for edit in (dict(filename="native/main.ts"), dict(status="renamed"),
                     dict(patch="@@ -1 +1 @@\n-ok\n+restoreSession()"), dict(patch=""),
                     dict(filename=".github/workflows/agentic_qa.yml")):
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                design_schema.validate_design(DESIGN, [dict(CHANGE, **edit)])
        for edit in (dict(targets=[]), dict(targets=["other"]), dict(areas=["common"]),
                     dict(decision="BLOCK"), dict(targets=[TARGET, TARGET])):
            with self.assertRaises(ValueError):
                design_schema.validate_design(dict(cases=[], fixed=dict(CHOICE, **edit)), [CHANGE])

    def test_readme(self):
        row = dict(CHANGE, filename="README.md", changes=1,
                   patch="@@ -0,0 +1 @@\n+- Nix flake (NixOS): https://github.com/Floorp-Projects/Floorp-Nix")
        self.assertFalse(scope.assess([row], [], [])[0])
        self.assertTrue(scope.assess([dict(row, patch=row["patch"] + "<script>")], [], [])[0])

    async def test_malformed_choice_falls_back_before_decision(self):
        for value in ([], None, {}, {"decision": "BLOCK"}, dict(CHOICE, decision="UNKNOWN"),
                      dict(CHOICE, decision="BLOCK", reason=""), dict(CHOICE, targets=[{}]),
                      dict(CHOICE, decision="BLOCK", areas=["unknown"]), dict(CHOICE, extra=True)):
            with self.subTest(value=value):
                client = AsyncMock()
                client.complete_with_tools.return_value = json.dumps(value)
                result = await mira_worker.choose_fixed(lambda _: client, None, [CHANGE], {}, "",
                                                        AsyncMock(return_value=True))
                self.assertIsNone(result)

    async def test_stylesheet_guidance_keeps_full_and_block(self):
        client = AsyncMock()
        css = dict(CHANGE, filename="browser-features/chrome/common/workspaces/toolbar/styles.css")
        for row, hint in ((css, True), (dict(CHANGE, filename=CHANGE["filename"][:-4] + ".ts"), False)):
            client.complete_with_tools.return_value = json.dumps(dict(CHOICE, decision="FULL"))
            self.assertIsNone(await mira_worker.choose_fixed(lambda _: client, None, [row], {}, "",
                                                             AsyncMock(return_value=True)))
            self.assertTrue(design_schema.fixed_eligible([row]))
            prompt = client.complete_with_tools.await_args.args[0][0]["content"]
            self.assertEqual("Prefer existing cases" in prompt, hint)
            if hint:
                self.assertIn("workspaces", prompt)
        self.assertEqual(client.complete_with_tools.await_count, 2)
        mixed = [CHANGE, dict(CHANGE, filename=CHANGE["filename"][:-4] + ".ts")]
        self.assertTrue(design_schema.fixed_eligible(mixed))
        client.complete_with_tools.reset_mock()
        self.assertIsNone(await mira_worker.choose_fixed(lambda _: client, None, mixed, {}, "",
                                                         AsyncMock(return_value=True)))
        client.complete_with_tools.assert_awaited_once()
        self.assertNotIn("Prefer existing cases", client.complete_with_tools.await_args.args[0][0]["content"])

    async def test_model(self):
        for first in (TimeoutError(), "{", '{"decision":"PASS","decision":"BLOCK"}'):
            client = AsyncMock()
            client.complete_with_tools.side_effect = [first, json.dumps(CHOICE)]
            result = await mira_worker.choose_fixed(lambda _: client, None, [CHANGE], {}, "",
                                                    AsyncMock(return_value=True))
            self.assertEqual(result, DESIGN)
            self.assertEqual(client.complete_with_tools.await_count, 2)
        client = AsyncMock()
        client.complete_with_tools.return_value = json.dumps(dict(CHOICE, decision="BLOCK"))
        with self.assertRaisesRegex(ValueError, "blocking-finding"):
            await mira_worker.choose_fixed(lambda _: client, None, [CHANGE], {}, "", AsyncMock(return_value=True))
        self.assertEqual(client.complete_with_tools.await_count, 1)

        class ProviderTimeoutError(Exception):
            pass

        client = AsyncMock()
        client.complete_with_tools.side_effect = ProviderTimeoutError()
        timed_out = asyncio.Event()
        result = await mira_worker.choose_fixed(lambda _: client, None, [CHANGE], {}, "",
                                                AsyncMock(return_value=True), selection_timed_out=timed_out)
        self.assertIsNone(result)
        self.assertEqual(client.complete_with_tools.await_count, 2)
        self.assertTrue(timed_out.is_set())


class Execution(unittest.TestCase):
    def test_non_linux_summary(self):
        import os
        from pathlib import Path
        from tempfile import TemporaryDirectory
        for target in ("windows-x64", "macos-arm64"):
            with self.subTest(target=target), TemporaryDirectory() as folder:
                path = Path(folder) / "summary"
                plan = dict(mode="pr", audit={}, run=RUN, attempt=ATTEMPT, head="a" * 40,
                            candidates={target: dict(run=RUN, artifact=1, build_id="123")})
                with patch.dict(os.environ, GITHUB_STEP_SUMMARY=str(path)):
                    controller.write_summary(plan, dict(results=[], investigate=[]),
                                             {target: dict(artifact=2, digest="a" * 64)})
                self.assertIn(target, path.read_text(encoding="utf8"))

    def test_timeout_keeps_every_pr_target_and_case(self):
        import cases
        fixture = test_controller.Controller()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        # The device scope is audited separately. Exercise all remaining tracked rows.
        rows = [c for c in test_controller.TRACKED.values() if c["automation"] != "device"]
        self.enterContext(patch("cases.local", return_value=rows))
        self.enterContext(patch("controller.inventory", return_value=rows))
        fixture.changes = [CHANGE]
        proposal = mira_worker.timeout_proposal(fixture.changes)
        with patch("mira_audit.signed_design", return_value=proposal):
            plan = controller.instructions(fixture.pr_input())
            self.assertEqual(plan["audit"]["design"]["fixed"]["decision"], "WARN")
            self.assertEqual(set(plan["candidates"]), set(design_schema.TARGETS))
            target, = plan["probe"]["targets"]
            row = dict(target=target, key="common.smoke", observed={}, status="pass")
            summary = dict(results=[row], investigate=[], receipts={})
            final = controller.adapt(plan, summary)
            check_plan(final, digest(final), RUN, ATTEMPT)
            controller.recheck(final)
            expected = {c["key"] for c in cases.local() if "pr" in c["modes"]
                        and c["automation"] != "device"}
            for target in design_schema.TARGETS:
                self.assertEqual({c["key"] for c in batch(final, target)}, expected)
            # Missing evidence is still a hard failure.
            with self.assertRaises((FileNotFoundError, ValueError)):
                controller.check_results(final)
            with self.assertRaises(ValueError):
                controller.adapt(plan, dict(summary, results=[dict(row, status="fail")]))

    def test_signed_fixed_plan(self):
        fixture = test_controller.Controller()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        fixture.changes = [dict(CHANGE, patch=CHANGE["patch"] + " " * 3100)]
        with patch("mira_audit.signed_design", return_value=DESIGN):
            plan = controller.instructions(fixture.pr_input())
            self.assertEqual(set(plan["candidates"]), {TARGET})
            self.assertNotIn("exploration", plan)
            self.assertEqual([c["key"] for c in batch(plan, TARGET)], ["common.smoke"])
            row = dict(target=TARGET, key="common.smoke", observed={}, status="pass")
            summary = dict(results=[row], investigate=[], receipts={})
            final = controller.adapt(plan, summary)
            controller.verification.validate_plan(final)
            check_plan(final, digest(final), RUN, ATTEMPT)
            controller.recheck(final)
            self.assertNotIn("action", final["feedback"])
            self.assertIn("panel-sidebar.vertical-tabs", [c["key"] for c in batch(final, TARGET)])
            fixture.ask.assert_not_called()
            fixture.evidence(final)
            verified = controller.check_results(final)
            controller.recheck_evidence(final, verified)
            self.assertEqual(len(verified["results"]), len(final["cases"]))
            altered = deepcopy(final)
            altered["audit"]["design"]["fixed"]["targets"].append("windows-x64")
            with self.assertRaises(ValueError):
                check_plan(altered, digest(altered), RUN, ATTEMPT)
            with self.assertRaises(ValueError):
                controller.adapt(plan, dict(summary, results=[dict(row, status="fail")]))
            with self.assertRaises(ValueError):
                controller.validated_verdict(final, summary, dict(session="observer", findings=["broken"]))
