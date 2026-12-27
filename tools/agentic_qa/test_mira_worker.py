# SPDX-License-Identifier: MPL-2.0
import asyncio
import base64
import hashlib
import hmac
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import daylight_scope as day
import design_schema as schema
import mira_audit as audit
import mira_worker as worker

HEAD = "a" * 40
BASE = "b" * 40
CHANGE = dict(filename="ui.ts", status="modified", additions=1, deletions=1,
              patch="@@ -1 +1 @@\n-old\n+new")
CHANGES = [CHANGE]


def actual_no_newline_fixture_patch():
    """Return the exact GitHub patch for the pinned single-line fixture."""
    import zlib
    encoded = """\
c-rk)+l~`Q5Pjz>M)S&!-
S^9ignd9rNQgw?l80=Bs=KP!6OG4~XABF7e@~6qdt(;@NIV2s$?KWE)aj}|r>o0HM^z&ZM0HnIM@M(=zN_<UxopS!u!hh4s}JhZb~Mz7@9NU6R
-1K$@TO}|7Gu-3{r0pe+pe1}VN)OeCEY<iEI?UzSS%V9Ng3xcWP!S%k>IRG{zj#;v0i1RofS!FH@%`wB^6<k2d(PA4?co-
8r(}~W+QB7r*9e5$xBe<5(MFjE<$Ay6!Ira2qvN_7)#D3s+58(){_m!fykyvG~O#0<ZYl!$k$vn7ig&2m=(f!4K5|pU<lAfbVx`EtWX6cBZfdh
#^43_2J)de9d!&JLHq4#v+dhgv>BkA;qv6Vi&7h7v&@c!7s7fDGs@(OkWh#~pbtKW7+v%tX%(zWV0@G@#)2;6ZJ@8)9#^l2Yi@=ML{frKMv@xY
9!D=xEH+6`DrZQcD9nnolf+L!^SWZ<z>@P(Xl>G`5chl8_QMEWN1GX)5~F)@fgZtX!OoIEW=<#?JQ=i5g3Xb6q$33)ve6kHQ$#>d1qGI%q9NiS
zdxuq)DaA9St@O;^C7bRyr3np5<XnpesII##O9S`0c_U@BfXp&CK==f^gVSv^?VMGp&r+(wjXywNgH;KHuLlT`2*On%X5HDUN|#9GdMe4cGGAW
1{!Z!$TjAj2ZYC+lRZbnTJnWmRa#_EvXp3Tq+9@|X0*KjSt2S;nd#271TR$z5S&0Z$r?J@K{FJ;PMm93J-<seQ*!1m)-
qGvy<2X5?>>K5`=P%a*K#I~>x%lk!nQx*hUd>7HsQFw|Lbvo@66GGAFFErQjKrc#KV?tzuNFjY=?CRZ(dv&e7Flk^<WQOJ?&vVELLNsgmR5kjf
^}E*6YhD(&^nQ*w9#3o8`@(v~4?l^nhC?D^kfQoKQksv!td8H$1<bJ@pG2fmN-ViAW7cQ#WDyCoZTZ^yC$d(00S~KOXa(#W=2q!}<KA9T(d)<1
=`E=4A8xX7vx{aoE4l_uL!iBb>}%-L{rpC^?vG81v#hmTYm|(MSyZ)rhRezFPs_20Q;0H5qhh-
%iVrhMyNOEFNzAJf3X;lhsPKZ+`*Zb{eP*f_B2j;=C(`Fe9f2r$kOcWU$2*@+4$I<+RjU`W$8P6og6z$fMDTGlszeKJvk?B|))#`tUi&IV+dw(
MLxvCI@Jp6k1vzwF#*N8Pah*KcnPci4#@lmt3v+$oQCq&rYnL3jV3!p9=n;Dfsbpef%;3e{jRSDPdH6xzh=fPGp!rI(f}46jRhr3z=A~NjMw8d
S){4C6JP~MQI6H1#?xxJFp*6#NykCSbqN^zE008GIpOS<4{ZlPCCg+tz&jkFpasWprArBEaqsm0xnyG&d!2|k`wE<aLJUliXIdqacZ*CVN9OuA
LFwihavdD#a`4UXtdnub@512KnR(O6;+&&8NNowe?EHh<k^?W_(p+qQ^+LQ8^KNoQy@~zep)*hl*Xa<1kp_ej<MP!AfJ2%EM=d(<Q(KUidTiah
x-AgEWeGE)%P#u4=H*@%;7V|4BASv!YV66EP*6w#rH^4q{-
1{Z#b4&WC7D}1Rz~z#wWgbBGWes1m}Ww(P`FzWyS~LqRyBLrz&PU>z~{tUgEq>DS;|%O>ojD&k5X4JO3YIe*cN8`)u5mqMP@Nhuso7wsYsWda|
l|dd&wQRWPzxuv(RB`lae$O7Z;e
"""
    return zlib.decompress(base64.b85decode("".join(encoded.split()))).decode()


def automation_rows():
    rows = []
    for path, (status, *_pins) in day._DAYLIGHT_AUTOMATION.items():
        row = dict(filename=path, status=status, additions=1, deletions=0, patch="@@ -0,0 +1 @@\n+new")
        if status != "added":
            row.update(deletions=1, patch="@@ -1 +1 @@\n-old\n+new")
        if path == ".github/daylight/fixtures/daylight-update-feed.json":
            row.update(changes=1, sha="0beb8f60c034dab42a83f35c722eafd129810ebe",
                       patch=actual_no_newline_fixture_patch())
        rows.append(row)
    return rows


def automation_trees():
    base, head = dict(tree=[], truncated=False), dict(tree=[], truncated=False)
    for path, (_status, base_mode, base_blob, head_mode, head_blob) in day._DAYLIGHT_AUTOMATION.items():
        if base_blob:
            base["tree"].append(dict(path=path, mode=base_mode, type="blob", sha=base_blob))
        head["tree"].append(dict(path=path, mode=head_mode, type="blob", sha=head_blob))
    return base, head


def beta_row():
    return dict(filename=".github/daylight/beta.json", status="modified", additions=5, deletions=5,
                patch="@@ -1,5 +1,5 @@\n-old\n+new\n-old2\n+new2\n-old3\n+new3\n-old4\n+new4\n-old5\n+new5")


def beta_nodes():
    workflow = ".github/workflows/daylight-os-tests.yml"
    _status, _base_mode, _base_blob, mode, blob = day._DAYLIGHT_AUTOMATION[workflow]
    pinned = dict(path=workflow, mode=mode, type="blob", sha=blob)
    base = dict(path=".github/daylight/beta.json", mode="100644", type="blob", sha="1" * 40)
    head = dict(base, sha="2" * 40)
    return [base, pinned], [head, dict(pinned)]


class DesignFailureTest(unittest.TestCase):
    def test_only_known_design_failures_are_disclosed(self):
        for reason in ("design-unexpressible", "design-invalid-diff-anchor", "design-coverage",
                       "design-audit-inconclusive", "design-missing-reference"):
            self.assertEqual(worker.failure(ValueError(reason)), reason)
        for args in ((), ("design-private",), ("design-coverage\nprivate",),
                     ("design-coverage", "private"), ({"private": True},)):
            self.assertEqual(worker.failure(ValueError(*args)), "ValueError")


class DesignSourcesTest(unittest.TestCase):
    def test_scoped_context_preserves_referenced_tests_and_shared_contracts(self):
        from mira_worker import design_sources
        a, b = "browser-features/panel/", "browser-features/other/"
        files = {"_qa/cases.yaml": " spec: global.md", "global.md": "restart",
                 a+"_qa/cases.yaml": "  spec: external.ts # context", "external.ts": "spec",
                 b+"_qa/cases.yaml": "spec: unrelated.ts", "unrelated.ts": "other"}
        enriched = {**files, a+"source.ts": "source", a+"test.ts": "test"}
        row = dict(filename=a+"source.ts")
        focused = design_sources([row], files, enriched)
        self.assertEqual(set(focused), set(enriched)-{b+"_qa/cases.yaml", "unrelated.ts"})
        for change in (dict(row, previous_filename=b+"old.ts"), dict(filename="shared.ts"),
                       dict(filename=a+"_qa/cases.yaml")):
            self.assertEqual(design_sources([change], files, enriched), enriched)
        self.assertIn("unrelated.ts", files)


class StaticQA(unittest.IsolatedAsyncioTestCase):
    def test_webhook(self):
        data = dict(action="synchronize", number=9, installation=dict(id=worker.INSTALLATION),
                    repository=dict(id=437505831, full_name=audit.REPO, private=False),
                    pull_request=dict(head=dict(sha=HEAD), user=dict(type="Bot")))
        raw = json.dumps(data).encode()
        headers = {b"x-github-event": b"pull_request",
                   b"x-hub-signature-256": b"sha256=" + hmac.digest(b"test", raw, "sha256").hex().encode()}
        self.assertEqual(worker.event(headers, raw, b"test"), (9, HEAD))
        self.assertIsNone(worker.event(headers, raw + b" ", b"test"))

        for changes, wanted in (({"title": {"from": "old"}}, True), ({"body": {"from": None}}, True),
                                ({"base": {}}, False), ({}, False), (None, False)):
            raw = json.dumps(dict(data, action="edited", changes=changes)).encode()
            headers[b"x-hub-signature-256"] = b"sha256=" + hmac.digest(b"test", raw, "sha256").hex().encode()
            with self.subTest(changes=changes):
                self.assertEqual(worker.event(headers, raw, b"test"), (9, HEAD) if wanted else None)
                self.assertIsNone(worker.event(headers, raw, b"wrong"))

    async def test_missing_inputs_and_gaps(self):
        llm = AsyncMock()
        matrix = {"_qa/cases.yaml": "example"}
        for result, files, changes, expected in [
            ("Passed", matrix, CHANGES, "Passed"),
            ("Passed", matrix, [dict(CHANGE, additions=2)], "Inconclusive"),
            ("Passed", {}, CHANGES, "Inconclusive"),
            ("Failed", {}, CHANGES, "Failed"),
        ]:
            llm.complete_with_tools.return_value = json.dumps(dict(verdict=result, report="ui.ts: check changed UI behavior", reviewed=["1.1"]))
            self.assertEqual((await worker.assess(llm, changes, files, BASE, HEAD))[0], expected)

    async def test_reviewer_prompt_binds_the_same_policy_as_the_receipt(self):
        from infra_checks import PROBES
        for filename in ("ui.ts", "tools/agentic_qa/design.py"):
            changes = [dict(CHANGE, filename=filename)]
            llm = AsyncMock()
            llm.complete_with_tools.return_value = json.dumps(dict(
                verdict="Passed", report=filename + ": checked behavior", reviewed=["1.1"]))
            await worker.assess(llm, changes, {"_qa/cases.yaml": "matrix"}, BASE, HEAD)
            self.assertTrue(llm.complete_with_tools.call_count)
            for call in llm.complete_with_tools.call_args_list:
                system = call.args[0][0]["content"]
                self.assertTrue(system.startswith(audit.policy_for(changes) + "\n"))
                self.assertEqual(", ".join(sorted(PROBES)) in system, filename != "ui.ts")

    async def test_generated_plan_is_additive_and_visible_to_every_reviewer(self):
        llm = AsyncMock()
        llm.complete_with_tools.side_effect = [
            json.dumps(dict(verdict="Failed" if i == 0 else "Passed",
                            report="ui.ts, a and b: case live-toggle misses false", reviewed=ids))
            for i, ids in enumerate((["1.1"], ["2.1", "2.2"], ["1", "2"]))]
        proposal = {"cases": [{"id": "live-toggle", "rationale": "untrusted-plan-text"}]}
        files = {"_qa/cases.yaml": "mandatory", "a": "x"*90000, "b": "y"*90000}
        verdict, _ = await worker.assess(llm, CHANGES, files, BASE, HEAD, proposal=proposal)
        self.assertEqual(verdict, "Failed")
        self.assertEqual(llm.complete_with_tools.call_count, 3)
        for call in llm.complete_with_tools.call_args_list:
            system, user = call.args[0]
            self.assertNotIn("untrusted-plan-text", system["content"])
            self.assertIn("never replace", system["content"])
            data = json.loads(user["content"])
            self.assertEqual(data["generated_plan"], proposal)
            self.assertEqual(data["matrix"], {"_qa/cases.yaml": "mandatory"})

    async def test_all_portions_and_summary_include_revision_and_mode_policy(self):
        llm = AsyncMock()
        llm.complete_with_tools.side_effect = [
            json.dumps(dict(verdict="Passed", report="ui.ts, a and b: coverage checked", reviewed=ids))
            for ids in (["1.1"], ["2.1", "2.2"], ["1", "2"])]
        files = {"_qa/cases.yaml": "matrix", "a": "x"*90000, "b": "y"*90000}
        verdict, _ = await worker.assess(llm, CHANGES, files, BASE, HEAD)
        self.assertEqual(verdict, "Passed")
        summary = json.loads(llm.complete_with_tools.call_args.args[0][1]["content"])
        self.assertEqual([[r["path"] for r in m["assigned"]] for m in summary["manifest"]],
                         [["a"], ["b", "ui.ts"]])
        self.assertEqual(llm.complete_with_tools.call_count, 3)
        for call in llm.complete_with_tools.call_args_list:
            system, data = call.args[0]
            self.assertIn("Do not demand Stable-only packages", system["content"])
            snapshot = json.loads(data["content"])
            self.assertEqual((snapshot["base"], snapshot["head"], snapshot["case_revision"]),
                             (BASE, HEAD, HEAD))

    async def test_fixed_report_keeps_long_findings_and_coverage(self):
        from test_flexible import DESIGN
        for verdict in ("Passed", "Failed"):
            llm = AsyncMock()
            text = "ui.ts " + "evidence " * 800
            llm.complete_with_tools.return_value = json.dumps(
                dict(verdict=verdict, reviewed=["1.1"], report=text))
            actual, report = await worker.assess(llm, CHANGES, {"_qa/cases.yaml": "matrix"}, BASE, HEAD, proposal=DESIGN)
            self.assertEqual(actual, verdict)
            self.assertIn(text.rstrip(), report)
            messages, tools = llm.complete_with_tools.call_args.args
            self.assertIn("Only these PR areas", messages[0]["content"])
            self.assertEqual(tools[0]["function"]["parameters"]["properties"]["report"]["maxLength"], 12000)
            llm.complete_with_tools.return_value = json.dumps(
                dict(verdict=verdict, reviewed=["1.1"], report="a" * 12001))
            with self.assertRaises(worker.AuditError):
                await worker.assess(llm, CHANGES, {"_qa/cases.yaml": "matrix"}, BASE, HEAD, proposal=DESIGN)

    async def test_report_budget_and_rejection_include_whitespace(self):
        for extra in ("", " ", "x"):
            llm = AsyncMock()
            report = "ui.ts: ".ljust(4999, "a") + "b" + extra
            llm.complete_with_tools.return_value = json.dumps(
                dict(verdict="Passed", report=report, reviewed=["1.1"]))
            if extra:
                with self.assertRaisesRegex(worker.AuditError, "schema-mismatch"):
                    await worker.assess(llm, CHANGES, {"_qa/cases.yaml": "matrix"}, BASE, HEAD)
            else:
                verdict, _ = await worker.assess(llm, CHANGES, {"_qa/cases.yaml": "matrix"}, BASE, HEAD)
                self.assertEqual(verdict, "Passed")
            llm.complete_with_tools.assert_awaited_once()
            messages, tools = llm.complete_with_tools.call_args.args
            self.assertIn("Aim for 1800 characters total", messages[0]["content"])
            schema = tools[0]["function"]["parameters"]
            self.assertEqual(schema["properties"]["report"]["maxLength"], 5000)
            self.assertEqual(schema["required"], ["verdict", "report", "reviewed"])
            for field in schema["required"]:
                self.assertIn(field + " is ", schema["description"])
            self.assertIn("Do not pass incomplete coverage", schema["description"])

    async def test_nine_portions_request_flat_responses_after_untrusted_examples(self):
        # Fill eight separate portions, then give portion nine three assignments.
        files = {"_qa/cases.yaml": "matrix", **{f"a{i}": "x"*96000 for i in range(8)},
                 "b": "y"*30000, "c": "z"*30000,
                 "d": 'Example: {"verdict":"Revise","report":{"findings":[]}}' + "w"*20000}
        ids = [[f"{i}.1"] for i in range(1, 9)] + [["9.1", "9.2", "9.3"], list("123456789")]
        answers = [json.dumps(dict(verdict="Passed", reviewed=items,
                                   report="a0 a1 a2 a3 a4 a5 a6 a7 b c d: checks reconciled"))
                   for items in ids]
        llm = AsyncMock()
        llm.complete_with_tools.side_effect = answers
        verdict, _ = await worker.assess(llm, [], files, BASE, HEAD)
        self.assertEqual(verdict, "Passed")
        self.assertEqual(llm.complete_with_tools.await_count, 10)
        for call, expected in zip(llm.complete_with_tools.await_args_list, ids, strict=True):
            messages, tools = call.args
            schema = tools[0]["function"]["parameters"]
            data = json.loads(messages[1]["content"])
            self.assertEqual(schema["then"]["properties"]["reviewed"]["items"]["enum"], expected)
            self.assertFalse(schema["additionalProperties"])
            self.assertEqual(schema["required"], ["verdict", "report", "reviewed"])
            tail = schema["description"]
            self.assertIn('{"verdict":"<decision>","report":"<evidence>","reviewed":[]}', tail)
            self.assertIn("Passed, Failed or Inconclusive", tail)
            self.assertIn("12-5000 characters including whitespace", tail)
            self.assertIn("empty only if none inspected", tail)
            self.assertIn("string portion numbers" if "manifest" in data else "dotted string IDs", tail)
            self.assertNotIn("Revise", tail)
            if data.get("portion") == 9:
                self.assertEqual([a["id"] for a in data["assigned"]], expected)
                self.assertEqual([a["file"] for a in data["inputs"]], ["b", "c", "d"])
                self.assertIn("Revise", data["inputs"][-1]["source"])

        for invalid in ('{"verdict":"Passed","report":{"text":"coverage checked"},"reviewed":[]}',
                        '{"verdict":"Failed","verdict":"Passed","report":"b: checked coverage",'
                        '"reviewed":["9.1","9.2","9.3"]}'):
            llm = AsyncMock()
            llm.complete_with_tools.side_effect = [*answers[:8], invalid]
            with self.assertRaises(worker.AuditError) as exc:
                await worker.assess(llm, [], files, BASE, HEAD)
            self.assertEqual(exc.exception.stage, "portion-9")
            self.assertEqual(llm.complete_with_tools.await_count, 9)

    async def test_assignment_and_synthesis_namespaces_are_explicit_and_disjoint(self):
        files = {"_qa/cases.yaml": "matrix", "a": "x"*90000, "b": "y"*90000}
        ids = [["1.1"], ["2.1"], ["1", "2"]]
        for index, wrong in [(0, ["1"]), (1, ["2"]), (2, ["1.1", "2.1"]),
                             (2, [1, 2]), (2, ["1", "1"]), (2, ["2", "1"])]:
            llm = AsyncMock()
            llm.complete_with_tools.side_effect = [
                json.dumps(dict(verdict="Passed", report="a and b: coverage checked",
                                reviewed=wrong if i == index else values))
                for i, values in enumerate(ids)]
            verdict, _ = await worker.assess(llm, [], files, BASE, HEAD)
            self.assertEqual(verdict, "Passed" if wrong == ["2", "1"] else "Inconclusive")
            self.assertEqual(llm.complete_with_tools.await_count, 3)
            for call, expected in zip(llm.complete_with_tools.call_args_list, ids, strict=True):
                messages, tools = call.args
                self.assertIn("Required IDs for complete coverage: " + json.dumps(expected),
                              messages[0]["content"])
                schema = tools[0]["function"]["parameters"]
                self.assertEqual(schema["if"]["properties"]["verdict"], {"const": "Passed"})
                coverage = schema["then"]["properties"]["reviewed"]
                self.assertEqual(coverage["items"]["enum"], expected)
                self.assertTrue(coverage["uniqueItems"])
                self.assertEqual((coverage["minItems"], coverage["maxItems"]),
                                 (len(expected), len(expected)))

    @patch("mira_worker.asyncio.sleep", new_callable=AsyncMock)
    async def test_malformed_answers_and_findings_are_not_retried(self, sleep):
        for raw in ("", "{", "{}", worker.AuditError("portion-1", "schema-mismatch"),
                    worker.AuditError("portion-1", "empty-response")):
            llm = AsyncMock()
            llm.complete_with_tools.side_effect = [raw]
            with self.assertRaises(worker.AuditError):
                await worker.assess(llm, CHANGES, {}, BASE, HEAD)
            llm.complete_with_tools.assert_awaited_once()
        llm = AsyncMock()
        llm.complete_with_tools.return_value = json.dumps(
            dict(verdict="Failed", report="ui.ts: absent assertion", reviewed=["1"]))
        verdict, report = await worker.assess(llm, CHANGES, {}, BASE, HEAD)
        self.assertEqual(verdict, "Failed")
        self.assertIn("absent assertion", report)
        llm.complete_with_tools.assert_awaited_once()
        sleep.assert_not_awaited()

    async def test_static_format_correction_uses_original_deadline_without_retry(self):
        class Provider:
            config = type("Config", (), {"devin_timeout_seconds": 10})

            async def complete_qa_candidate(self, messages, tools):
                return await call(messages, tools)

        valid = dict(verdict="Passed", report="ui.ts checks coverage.", reviewed=["1.1"])
        draft = (json.dumps(dict(valid, reviewed=["1.1", "1.1"])), [("uniqueItems", "reviewed")])
        call = AsyncMock(side_effect=[draft, (json.dumps(valid), [])])
        verdict, _ = await worker.assess(Provider(), CHANGES, {"_qa/cases.yaml": "matrix"}, BASE, HEAD)
        self.assertEqual((verdict, call.await_count), ("Passed", 1))
        malformed = (json.dumps(valid)[:-1] + ",}", [("invalid-json", "other")])
        call = AsyncMock(side_effect=[malformed, TimeoutError()])
        with self.assertRaisesRegex(worker.AuditError, "timeout"):
            await worker.assess(Provider(), CHANGES, {}, BASE, HEAD)
        self.assertEqual(call.await_count, 2)

    async def test_synthesis_syntax_retry_preserves_portions_and_budget(self):
        files = {"_qa/cases.yaml": "matrix", "a": "x"*90000, "b": "y"*90000}
        class Provider:
            config = type("Config", (), {"devin_timeout_seconds": 10})

            async def complete_qa_candidate(self, messages, tools):
                return await call(messages, tools)

        def answer(ids, verdict="Passed"):
            return json.dumps(dict(verdict=verdict, report="a and b and ui.ts checked", reviewed=ids)), []
        parts = [answer(["1.1"]), answer(["2.1", "2.2"])]
        malformed = ('{"verdict":"Passed","report":"unfinished', [("invalid-json", "other")])
        final = answer(["1", "2"])
        call = AsyncMock(side_effect=[*parts, malformed, final])
        budget = worker.FormatBudget()
        # Keep the event loop's real monotonic clock separate from the worker.
        from types import SimpleNamespace
        clock = SimpleNamespace(monotonic=lambda: 9 if call.await_count >= 3 else 0)
        with patch.object(worker, "time", clock), patch.object(
                asyncio, "wait_for", wraps=asyncio.wait_for) as wait:
            verdict, _ = await worker.assess(Provider(), CHANGES, files, BASE, HEAD, formatting=budget)
        self.assertEqual(wait.await_args.kwargs["timeout"], 1)
        self.assertTrue(budget.used)
        self.assertEqual(verdict, "Passed")
        self.assertEqual(call.await_count, 4)
        self.assertEqual(call.await_args_list[2], call.await_args_list[3])
        for responses, count in (([malformed, malformed], 4),
                                 ([(malformed[0].replace("Passed", "Failed"), malformed[1])], 3),
                                 ([TimeoutError()], 3)):
            call = AsyncMock(side_effect=[*parts, *responses, final])
            with self.assertRaises(worker.AuditError):
                await worker.assess(Provider(), CHANGES, files, BASE, HEAD)
            self.assertEqual(call.await_count, count)
        call = AsyncMock(side_effect=[*parts, malformed, final])
        with self.assertRaisesRegex(worker.AuditError, "superseded"):
            await worker.assess(Provider(), CHANGES, files, BASE, HEAD,
                                AsyncMock(side_effect=[True, True, True, False]))
        self.assertEqual(call.await_count, 3)
        for verdict in ("Failed", "Inconclusive"):
            call = AsyncMock(side_effect=[*parts, answer(["1", "2"], verdict), final])
            self.assertEqual((await worker.assess(Provider(), CHANGES, files, BASE, HEAD))[0], verdict)
            self.assertEqual(call.await_count, 3)
        for first, inputs in ((answer(["1.1"], "Inconclusive"), files),
                              (parts[0], {k: v for k, v in files.items() if k in ("a", "b")})):
            call = AsyncMock(side_effect=[first, parts[1], malformed, final])
            with self.assertRaisesRegex(worker.AuditError, "invalid-json"):
                await worker.assess(Provider(), CHANGES, inputs, BASE, HEAD)
            self.assertEqual(call.await_count, 3)
        call = AsyncMock(side_effect=[answer(["1.1"], "Failed"), parts[1], malformed, final])
        self.assertEqual((await worker.assess(Provider(), CHANGES, files, BASE, HEAD))[0], "Failed")
        self.assertEqual(call.await_count, 3)

    async def test_missing_duplicate_and_cross_portion_ids_block_success(self):
        files = {"_qa/cases.yaml": "matrix", "a": "x"*90000, "b": "y"*90000}
        for index, bad in [(0, []), (1, ["2.1", "2.1"]), (1, ["1.1", "2.2"]), (2, ["1"])]:
            ids = [["1.1"], ["2.1", "2.2"], ["1", "2"]]
            ids[index] = bad
            llm = AsyncMock()
            llm.complete_with_tools.side_effect = [
                json.dumps(dict(verdict="Passed", report="ui.ts, a and b: coverage checked", reviewed=v)) for v in ids]
            verdict, report = await worker.assess(llm, CHANGES, files, BASE, HEAD)
            self.assertEqual(verdict, "Inconclusive")
            self.assertIn("inspection IDs", report)


    @patch("mira_worker.asyncio.sleep", new_callable=AsyncMock)
    async def test_failed_portion_survives_synthesis_timeout(self, sleep):
        llm = AsyncMock()
        llm.complete_with_tools.side_effect = [
            json.dumps(dict(verdict="Failed", report="a: absent assertion", reviewed=["1.1"])),
            json.dumps(dict(verdict="Passed", report="b and ui.ts checked", reviewed=["2.1", "2.2"])),
            TimeoutError(), TimeoutError()]
        files = {"_qa/cases.yaml": "matrix", "a": "x"*90000, "b": "y"*90000}
        verdict, report = await worker.assess(llm, CHANGES, files, BASE, HEAD)
        self.assertEqual(verdict, "Failed")
        self.assertIn("absent assertion", report)
        self.assertIn("synthesis incomplete", report)

    async def test_large_assignment_is_complete_and_bounded(self):
        files = {"_qa/cases.yaml": "matrix", **{str(i): "x"*90000 for i in range(12)}}
        llm = AsyncMock()
        llm.complete_with_tools.side_effect = [
            json.dumps(dict(verdict="Passed", report=f"file {path} behavior checked", reviewed=[f"{i}.1"]))
            for i, path in enumerate(sorted(map(str, range(12))), 1)] + [json.dumps(dict(verdict="Passed",
                report="file 0 cross-checked", reviewed=list(map(str, range(1, 13)))))]
        verdict, report = await worker.assess(llm, [], files, BASE, HEAD)
        self.assertEqual(verdict, "Passed")
        self.assertIn("12 specs, 1 case files, 12 portions", report)
        manifest = json.loads(llm.complete_with_tools.call_args.args[0][1]["content"])["manifest"]
        self.assertCountEqual([a["path"] for m in manifest for a in m["assigned"]], map(str, range(12)))
        files["13"] = "z"*90000
        with self.assertRaisesRegex(worker.AuditError, "portion-count-limit"):
            await worker.assess(llm, [], files, BASE, HEAD)


class ReconstructedPatch(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.responses = {}
        self.merge = "c" * 40

        def put(commit, tree, raw):
            sha = hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest()
            self.responses["git/commits/" + commit] = dict(sha=commit, tree=dict(sha=tree))
            node = dict(path="ui.ts", type="blob", mode="100644", sha=sha, size=len(raw))
            self.responses[f"git/trees/{tree}?recursive=1"] = dict(sha=tree, truncated=False, tree=[node])
            self.responses["git/blobs/" + sha] = dict(
                sha=sha, size=len(raw), encoding="base64", content=base64.b64encode(raw).decode())
            return sha

        self.before = put(self.merge, "d"*40, b"old\n")
        self.after = put(HEAD, "e"*40, b"new\n")
        self.row = {k: v for k, v in CHANGE.items() if k != "patch"}
        self.compare = dict(base_commit=dict(sha=BASE), merge_base_commit=dict(sha=self.merge),
                            commits=[dict(sha=HEAD)], files=[dict(self.row, sha=self.after)])
        self.responses[f"compare/{BASE}...{HEAD}"] = self.compare

    async def restore(self, rows=None):
        get = AsyncMock(side_effect=self.responses.__getitem__)
        await worker.restore_patch(get, [self.row] if rows is None else rows, BASE, HEAD, {"ui.ts": self.after})

    def for_path(self, name):
        self.compare["files"][0]["filename"] = name
        for path, response in self.responses.items():
            if path.startswith("git/trees/"):
                response["tree"][0]["path"] = name
        return dict(self.row, filename=name, sha=self.after)

    async def test_controller_recovers_same_verified_product_patch(self):
        import controller
        from daylight_scope import ALL
        row = self.for_path("native/installer/run.cpp")
        with patch.object(controller, "github_api", side_effect=self.responses.__getitem__):
            self.assertEqual(await asyncio.to_thread(controller.device_floor, [row], BASE, HEAD), ALL)
            recovered = await asyncio.to_thread(controller.recovered_changes, [row], BASE, HEAD)
            self.assertTrue(worker.complete(recovered[0]))
            self.assertNotIn("patch", row)
            row["sha"] = self.before
            with self.assertRaisesRegex(worker.AuditError, "head-mismatch"):
                await asyncio.to_thread(controller.device_floor, [row], BASE, HEAD)

    async def test_exact_merge_base_and_verified_pair(self):
        await self.restore()
        self.assertEqual(self.row["patch"], "@@ -1,1 +1,1 @@\n-old\n+new")
        self.assertEqual(self.row["reconstructed"], dict(
            merge_base=self.merge, before=self.before, after=self.after))
        self.assertTrue(worker.complete(self.row))
        self.assertEqual(audit.header(9, BASE, HEAD, [self.row], "Passed"),
                         audit.header(9, BASE, HEAD, CHANGES, "Passed"))

    async def test_reject_unverified_inventory_tree_or_blob(self):
        tree = self.responses[f"git/trees/{'d'*40}?recursive=1"]
        blob = self.responses["git/blobs/" + self.before]
        for target, edit in [
            (self.compare["base_commit"], dict(sha=HEAD)),
            (self.compare["commits"][0], dict(sha=BASE)),
            (self.compare["files"][0], dict(filename="other.ts")),
            (self.compare["files"][0], dict(sha=self.before)),
            (self.responses["git/commits/" + self.merge], dict(sha=BASE)),
            (tree, dict(truncated=True)), (tree, dict(sha=HEAD)),
            (tree["tree"][0], dict(mode="120000")), (tree["tree"][0], dict(size=128001)),
            (blob, dict(content=base64.b64encode(b"bad\n").decode())),
            (blob, dict(encoding="unknown")), (blob, dict(sha=HEAD)),
        ]:
            with self.subTest(edit=edit), patch.dict(target, edit), self.assertRaises(worker.AuditError):
                await self.restore()
            self.assertNotIn("patch", self.row)
        self.row["additions"] = self.compare["files"][0]["additions"] = 2
        with self.assertRaisesRegex(worker.AuditError, "line-count-mismatch"):
            await self.restore()
        self.assertNotIn("patch", self.row)

    async def test_reject_binary_and_unbounded_inputs_even_with_valid_blob_ids(self):
        tree = self.responses[f"git/trees/{'d'*40}?recursive=1"]
        for raw in (b"old\0\n", b"old", b"old\r\n", b"old\n"*1801):
            sha = hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest()
            tree["tree"][0].update(size=len(raw), sha=sha)
            self.responses["git/blobs/" + sha] = dict(
                sha=sha, size=len(raw), encoding="base64", content=base64.b64encode(raw).decode())
            with self.assertRaisesRegex(worker.AuditError, "unsupported-text"):
                await self.restore()
            self.assertNotIn("patch", self.row)

    async def test_never_fill_partial_rename_or_multiple_gaps(self):
        for rows in ([dict(self.row, patch="@@ partial")], [dict(self.row, status="renamed")],
                     [self.row, dict(self.row, filename="two.ts")]):
            with self.assertRaisesRegex(worker.AuditError, "unsupported-gap"):
                await self.restore(rows)

    async def test_unicode_bytes_and_indivisible_hunks(self):
        before = ["A"*40000, *map(str, range(10)), "B"*40000]
        after = ["Ж"*18000, *map(str, range(10)), "Ї"*18000]
        hunks = worker.text_hunks(before, after)
        self.assertEqual(len(hunks), 2)
        row = dict(self.row, additions=2, deletions=2, patch="\n".join(hunks),
                   reconstructed={"merge_base": self.merge, "before": self.before, "after": self.after})
        self.assertTrue(worker.complete(row))
        parts = list(worker.patch_inputs([row]))
        self.assertEqual([part["patch"] for part in parts], hunks)
        self.assertEqual([part["patch_part"] for part in parts], [1, 2])
        self.assertGreater(len(json.dumps(parts[0])), 147000)
        self.assertLess(worker.encoded_size(parts[0]), 80000)
        llm = AsyncMock()
        llm.complete_with_tools.side_effect = [
            json.dumps(dict(verdict="Passed", report="ui.ts translations checked", reviewed=ids))
            for ids in (["1.1"], ["2.1"], ["1", "2"])]
        verdict, report = await worker.assess(llm, [row], {"_qa/cases.yaml": "matrix"}, BASE, HEAD)
        self.assertEqual(verdict, "Passed")
        self.assertIn("1 changed paths, 0 specs", report)
        manifest = json.loads(llm.complete_with_tools.call_args.args[0][1]["content"])["manifest"]
        self.assertEqual([(entry["patch_part"], entry["patch_parts"]) for portion in manifest
                          for entry in portion["assigned"]], [(1, 2), (2, 2)])
        with self.assertRaisesRegex(worker.AuditError, "item-size-limit"):
            await worker.assess(llm, [dict(CHANGE, patch="@@ original\n-old\n+" + "Ж"*80000)],
                                {}, BASE, HEAD)


class Delivery(unittest.IsolatedAsyncioTestCase):
    """Exercise publication and replay with ephemeral OpenSSL keys and no network."""

    def setUp(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import MagicMock

        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.openssl("genpkey", "-algorithm", "ED25519", "-out", "test-key")
        public = self.openssl("pkey", "-in", "test-key", "-pubout").decode()
        self.enterContext(patch.object(audit, "PUBLIC", public))
        self.pr = dict(changed_files=1, additions=1, deletions=1, state="open",
                       head=dict(sha=HEAD), base=dict(sha=BASE))
        self.rows = []
        self.files = CHANGES
        client = MagicMock()
        client.return_value.__aenter__.return_value.request = self.request
        self.model = AsyncMock()
        self.model.complete_with_tools.return_value = json.dumps(
            dict(verdict="Passed", reviewed=["1.1"], report="ui.ts: common.smoke exercises the new UI"))
        self.enterContext(patch.dict(sys.modules, {
            "httpx": SimpleNamespace(AsyncClient=client),
            "mira.llm": SimpleNamespace(create_llm=lambda _: self.model),
        }))
        self.enterContext(patch.object(worker, "sources", AsyncMock(return_value={
            "_qa/cases.yaml": "area: common\nitems:\n  - id: smoke"})))
        self.args = 9, HEAD, AsyncMock(), SimpleNamespace(llm=None), self

    def openssl(self, *args):
        return subprocess.check_output(["openssl", *args], cwd=self.root)

    def sign(self, msg):
        (self.root / "test-message").write_bytes(msg)
        return self.openssl("pkeyutl", "-sign", "-inkey", "test-key", "-rawin", "-in", "test-message")

    async def request(self, method, endpoint, **kwargs):
        from unittest.mock import Mock

        if method == "POST":
            payload = kwargs["json"]
            self.assertEqual((payload["event"], payload["commit_id"]), ("COMMENT", HEAD))
            data = dict(id=len(self.rows)+1, user=dict(login="floorp-review[bot]", type="Bot", id=369911452),
                        state="COMMENTED", commit_id=HEAD, body=payload["body"])
            self.rows.append(data)
        elif endpoint in getattr(self, "responses", {}):
            data = self.responses[endpoint]
        elif endpoint.startswith("pulls/9/reviews?per_page=100&page="):
            page = int(endpoint.rsplit("=", 1)[1])
            data = self.rows[(page - 1) * 100:page * 100]
        else:
            data = {"pulls/9": self.pr, "pulls/9/files?per_page=100&page=1": self.files}[endpoint]
        response = Mock()
        response.raise_for_status.return_value.json.return_value = data
        return response

    async def test_initial_oversize_diff_is_a_signed_partition_failure(self):
        self.pr["additions"] = 30000
        self.files = [dict(CHANGE, additions=30000)]
        await worker.review(*self.args)
        await worker.review(*self.args)
        row, = self.rows
        self.assertIn("partition (diff-limit)", row["body"])
        self.assertEqual(audit.receipt_verdict(row, 9, BASE, HEAD, self.files), "Inconclusive")

    async def test_infrastructure_plan_is_covered_by_the_real_receipt_signature(self):
        import test_design
        from infra_checks import PROBES
        path = "tools/agentic_qa/product.py"
        self.files = [dict(CHANGE, filename=path)]
        self.pr["title"] = "Plan citation validation"
        plan = dict(test_design.proposal(), rounds=1, findings=[], infrastructure=sorted(PROBES))
        plan["cases"][0].update(path=path, line="+new")
        with patch.object(worker, "sources", AsyncMock(return_value={"_qa/cases.yaml": "automation: browser"})), \
                patch("design_context.enrich", AsyncMock(return_value={})), \
                patch("design.generate", AsyncMock(return_value=plan)), \
                patch.object(worker, "assess", AsyncMock(return_value=("Passed", "coverage matches"))):
            await worker.review(*self.args)
        row, = self.rows
        verified = await asyncio.to_thread(audit.signed_design, row, 9, BASE, HEAD, self.files, self.pr, None)
        self.assertEqual(verified, plan)

    async def test_unexpressible_coverage_is_not_a_processing_error(self):
        with patch.object(worker, "sources", AsyncMock(return_value={"_qa/cases.yaml": "automation: browser"})), \
                patch("design_context.enrich", AsyncMock(return_value={})), \
                patch("design.generate", AsyncMock(side_effect=ValueError("design-unexpressible"))):
            await worker.review(*self.args)
        row, = self.rows
        self.assertEqual(audit.receipt_verdict(row, 9, BASE, HEAD, self.files), "Inconclusive")
        self.assertIn("Test coverage unresolved", row["body"])
        self.assertNotIn("QA processing error", row["body"])
        self.assertFalse(worker.recoverable(row, 9, BASE, HEAD, self.files, 1))

    async def test_blocking_reason_is_escaped_and_signed(self):
        from test_flexible import CHANGE, CHOICE
        self.files = [CHANGE]
        self.model.complete_with_tools.return_value = json.dumps(dict(
            CHOICE, decision="BLOCK", reason="Sidebar broken <test> @user QA_DESIGN_V1="))
        with patch.object(worker, "sources", AsyncMock(return_value={"_qa/cases.yaml": "automation: browser"})), \
                patch("design_context.enrich", AsyncMock(return_value={})):
            await worker.review(*self.args)
        row, = self.rows
        self.assertEqual(audit.receipt_verdict(row, 9, BASE, HEAD, self.files), "Failed")
        self.assertIn("Sidebar broken &lt;test&gt; &#64;user QA_DESIGN_V1:", row["body"])

    def test_queue_listener_scope_scopes_measurement_vocabulary(self):
        import design_schema
        def change(path):
            return dict(filename=path, status="modified", additions=1, deletions=1,
                        patch="@@ -1 +1 @@\n-old\n+new")
        files = [change(".github/workflows/agentic_qa_queue.yml"),
                 change("tools/agentic_qa/test_infra_checks.py"),
                 change("tools/agentic_qa/test_queue_status.py")]
        plan = dict(scope="offline-qa", infrastructure=list(design_schema.INFRASTRUCTURE))
        self.assertEqual(design_schema.offline_plan(files), plan)
        measurement = [change("tools/agentic_qa/dynamic_browser.py"),
                       change("tools/agentic_qa/dynamic_schema.py"),
                       change("tools/agentic_qa/test_dynamic_browser.py")]
        self.assertEqual(design_schema.offline_plan(files + measurement), plan)
        for rows in (measurement[:2], measurement[:1], measurement[1:2]):
            with self.subTest(rows=[row["filename"] for row in rows]):
                self.assertIsNone(design_schema.offline_plan(files + rows))
        for path in (".github/workflows/colocated_runner_test.yml",
                     ".github/workflows/qa_infrastructure.yml",
                     ".github/workflows/agentic_qa_queue_copy.yml", "ui.ts"):
            with self.subTest(path=path):
                self.assertIsNone(design_schema.offline_plan(files + measurement + [change(path)]))
        self.assertIsNone(design_schema.offline_plan([dict(files[0], status="added")]))

    def test_fixture_protocol_requires_all_six_exact_patches(self):
        import hashlib
        import daylight_scope as day
        import design_schema as schema
        rows = [dict(filename=path, status="modified", additions=1, deletions=1,
                     patch=f"@@ -1 +1 @@\n-before\n+after {i}") for i, path in enumerate(day._FIXTURE_PROTOCOL)]
        self.assertEqual(len(rows), 6)
        self.assertIsNone(schema.offline_plan(rows))
        expected = {r["filename"]: hashlib.sha256(r["patch"].encode()).hexdigest() for r in rows}
        with patch.object(day, "_FIXTURE_PROTOCOL", expected):
            plan = dict(scope="offline-qa", infrastructure=list(schema.INFRASTRUCTURE))
            self.assertEqual(len(plan["infrastructure"]), 18)
            self.assertEqual(schema.offline_plan(rows[::-1]), plan)
            self.assertIn(", ".join(schema.INFRASTRUCTURE), audit.policy_for(rows))
            for i, row in enumerate(rows):
                others = rows[:i] + rows[i + 1:]
                self.assertIsNone(schema.offline_plan(others))
                for edit in (dict(status="added"), dict(previous_filename="other"), dict(patch=None),
                             dict(filename=others[0]["filename"]), dict(deletions=2),
                             dict(patch=row["patch"].replace("after", "other"))):
                    altered = others + [dict(row, **edit)]
                    self.assertFalse(day.offline_paths(altered))
                    self.assertIsNone(schema.offline_plan(altered))
                    self.assertEqual(audit.policy_for(altered), audit.POLICY)
            for path in ("tools/agentic_qa/controller.py", "browser-features/ui.ts", *day._RUNNER_PROTOCOL):
                self.assertIsNone(schema.offline_plan(rows + [dict(rows[0], filename=path)]))

    def test_host_runner_protocol_binds_every_patch_after_recovery(self):
        import hashlib
        import daylight_scope as day
        import design_schema as schema
        rows = [dict(filename=path, status="modified", additions=1, deletions=1,
                     patch=f"@@ -1 +1 @@\n-before\n+after {i}") for i, path in enumerate(day._RUNNER_PROTOCOL)]
        expected = {r["filename"]: hashlib.sha256(r["patch"].encode()).hexdigest() for r in rows}
        self.assertIsNone(schema.offline_plan(rows))
        with patch.object(day, "_RUNNER_PROTOCOL", expected):
            plan = dict(scope="offline-qa", infrastructure=list(schema.INFRASTRUCTURE))
            self.assertEqual(schema.offline_plan(rows[::-1]), plan)
            for i, row in enumerate(rows):
                others = rows[:i] + rows[i + 1:]
                self.assertIsNone(schema.offline_plan(others))
                missing = others + [dict(row, patch=None)]
                self.assertEqual(audit.policy_for(missing), audit.policy_for(rows))
                self.assertIsNone(schema.offline_plan(missing))
                for edit in (dict(status="added"), dict(status="renamed"), dict(previous_filename="other"),
                             dict(additions=2), dict(patch=row["patch"].replace("-1 ", "-2 ")),
                             dict(patch=row["patch"] + " changed"), dict(patch=row["patch"] + "\n+extra", additions=2)):
                    self.assertIsNone(schema.offline_plan(others + [dict(row, **edit)]))
            for path in ("tools/agentic_qa/controller.py", "tools/src/defines.ts",
                         ".github/workflows/qa_infrastructure.yml", "browser-features/ui.ts"):
                self.assertIsNone(schema.offline_plan(rows + [dict(rows[0], filename=path)]))
            self.assertIsNone(schema.offline_plan([rows[0], rows[1], rows[1]]))

    def test_daylight_automation_pin_inventory_is_closed_and_regular(self):
        self.assertEqual(len(day._DAYLIGHT_AUTOMATION), 33)
        encoded = json.dumps(day._DAYLIGHT_AUTOMATION, sort_keys=True, separators=(",", ":")).encode()
        self.assertEqual(hashlib.sha256(encoded).hexdigest(),
                         "5467b2f87bc1bc98649aa05bba8f6f4eccc368347c2f570ddd75d1f234b86fbb")
        readme = Path(__file__).with_name("README.md").read_text(encoding="utf-8")
        self.assertRegex(readme, rf"(?<!\d){len(day._DAYLIGHT_AUTOMATION)}-file release-automation migration")
        self.assertNotIn("tools/agentic_qa/test_daylight_scope.py", day._DAYLIGHT_AUTOMATION)
        for path, (status, base_mode, base_blob, head_mode, head_blob) in day._DAYLIGHT_AUTOMATION.items():
            self.assertNotIn("/_qa/", path)
            self.assertFalse(path.startswith(("tools/agentic_qa/", "browser-features/", "noraneko/")))
            self.assertIn(status, ("modified", "added"))
            self.assertIn(head_mode, ("100644", "100755"))
            self.assertRegex(head_blob, r"^[0-9a-f]{40}$")
            self.assertNotEqual(head_blob, "0" * 40)
            if status == "added":
                self.assertIsNone(base_mode)
                self.assertIsNone(base_blob)
            else:
                self.assertIn(base_mode, ("100644", "100755"))
                self.assertRegex(base_blob, r"^[0-9a-f]{40}$")
                self.assertNotEqual(base_blob, "0" * 40)

    def test_daylight_automation_protocol_requires_exact_complete_migration(self):
        rows = automation_rows()
        plan = schema.offline_plan(rows[::-1])
        self.assertEqual((plan["protocol"], plan["cases"], plan["fixed"]["areas"]), ("migration", [], ["common"]))
        self.assertEqual(set(plan["fixed"]["targets"]), schema.TARGETS)
        self.assertIn("common.two-window-restart", plan["fixed"]["reason"])
        self.assertIn("excluded, not claimed", plan["fixed"]["reason"])
        self.assertEqual(day.automation_protocol(rows), "migration")
        policy = audit.policy_for(rows)
        self.assertIn("cryptographically pinned Daylight automation migration", policy)
        self.assertIn("citations, execution, final, format", policy)
        self.assertIn("signed_scope, stale", policy)
        base, head = automation_trees()
        self.assertTrue(day.automation_tree_valid("migration", rows, base, head))
        for index, row in enumerate(rows):
            others = rows[:index] + rows[index + 1:]
            with self.subTest(missing=row["filename"]):
                self.assertIsNone(schema.offline_plan(others))
            incomplete = others + [dict(row, patch=None)]
            self.assertIsNone(schema.offline_plan(incomplete))
            self.assertEqual(audit.policy_for(incomplete), policy)
            for edit in (dict(status="removed"), dict(status="renamed", previous_filename="old"),
                         dict(previous_filename="old"), dict(patch=None), dict(deletions=2),
                         dict(filename=".github/daylight/_qa/cases.yaml"),
                         dict(filename="tools/agentic_qa/controller.py")):
                altered = others + [dict(row, **edit)]
                self.assertIsNone(schema.offline_plan(altered), (row["filename"], edit))
        self.assertIsNone(schema.offline_plan(rows + [dict(rows[0], filename="browser-features/ui.ts")]))
        self.assertIsNone(schema.offline_plan(rows + [rows[0]]))
        old = [row for row in rows if not row["filename"].endswith(("check.py", "test_admission.py"))]
        self.assertIsNone(schema.offline_plan(old))
        self.assertFalse(day.automation_tree_valid("migration", old, base, head))

    def test_migration_static_policy_separates_static_and_execution_phases(self):
        rows = automation_rows()
        policy = audit.policy_for(rows)
        compact = " ".join(policy.split())
        for required in (
            "both sides of every pinned patch",
            "This audit covers static evidence only",
            "verifies this signed design before collecting measurements",
            "only then requires deterministic PR and merge-queue workflow evidence",
            "Do not demand existing runtime results as a precondition for this static decision",
            "actual assertions and failure handling",
            "coverage of new or serious regressions",
            "XML and MAR digest byte domains, sizes and mismatches",
            "ownership map, portion reports and synthesis",
            "never assume correct values or successful execution",
            "Failed for demonstrated defects",
            "Inconclusive when static evidence or dependencies are missing",
            "Never hardcode a decision",
            "grants no execution, signing, native-device, import, release or merge authorization",
            "Deterministic Python, shell and host-tool evidence is mandatory in the PR and queue",
        ):
            self.assertIn(required, compact)
        self.assertNotIn("evidence first", compact)
        self.assertIn(hashlib.sha256(policy.encode()).hexdigest(),
                      audit.header(9, BASE, HEAD, rows, "Passed"))

        def digest(changes):
            return hashlib.sha256(audit.policy_for(changes).encode()).hexdigest()
        offline = [dict(CHANGE, filename="tools/agentic_qa/controller.py")]
        self.assertEqual(digest([beta_row()]),
                         "49fafa7d28d5180c56c0d330e89179523f76f580bc957df1ea30fc3198a76101")
        self.assertEqual(digest(offline),
                         "709990ffe739c781fdba9ded88b8af38e47c62d121f6c9d04629150fe76904f7")
        self.assertEqual(digest([CHANGE]), hashlib.sha256(audit.POLICY.encode()).hexdigest())

    def real_no_newline_fixture_row(self):
        path = ".github/daylight/fixtures/daylight-update-feed.json"
        return next(row for row in automation_rows() if row["filename"] == path)

    def test_real_no_newline_fixture_patch_is_bound_to_the_exact_pinned_blob(self):
        fixture = self.real_no_newline_fixture_row()
        rows = automation_rows()
        self.assertEqual(len(fixture["patch"]), 4851)
        self.assertTrue(fixture["patch"].endswith("\n\\ No newline at end of file"))
        self.assertFalse(day._complete(fixture, scan=False, product=True))
        self.assertTrue(day._complete_pinned_no_newline_fixture(fixture))
        self.assertEqual(day.automation_protocol(rows), "migration")
        plan = schema.offline_plan(rows[::-1])
        self.assertEqual(plan["protocol"], "migration")
        schema.validate_design(plan, rows)
        base, head = automation_trees()
        self.assertTrue(day.automation_tree_valid("migration", rows, base, head))

        sentinel = "\n\\ No newline at end of file"
        original = fixture["patch"]

        def with_fixture(patch=None, **edit):
            replacement = dict(fixture, **edit)
            if patch is not None:
                replacement["patch"] = patch
            return schema.offline_plan([replacement if row["filename"] == fixture["filename"] else row
                                        for row in rows])
        for label, patch in (
            ("missing-sentinel", original.replace(sentinel, "", 1)),
            ("duplicate-sentinel", original + sentinel),
            ("trailing-content", original + "\n+extra"),
            ("trailing-newline", original + "\n"),
            ("extra-added-line", original.replace(sentinel, "\n+extra" + sentinel, 1)),
            ("wrong-hunk", original.replace("@@ -0,0 +1 @@", "@@ -0,0 +1,2 @@", 1)),
            ("altered-content", original.replace('"commit":"aaaaaaaa', '"commit":"baaaaaaa', 1)),
        ):
            with self.subTest(label=label):
                self.assertIsNone(with_fixture(patch=patch))
        for edit in (dict(status="modified"), dict(additions=2), dict(deletions=1),
                     dict(changes=2), dict(previous_filename="fixture.old")):
            with self.subTest(edit=edit):
                self.assertIsNone(with_fixture(**edit))
        other = ".github/daylight/beta.json"
        self.assertIsNone(schema.offline_plan([
            dict(row, patch=original) if row["filename"] == other else row for row in rows]))

    async def test_missing_no_newline_fixture_patch_cannot_be_recovered(self):
        row = self.real_no_newline_fixture_row()
        path = row.pop("filename")
        row["filename"] = path
        blob = row.pop("sha")
        row.pop("patch")
        get = AsyncMock()
        with self.assertRaisesRegex(worker.AuditError, "unsupported-gap"):
            await worker.restore_patch(get, [row], BASE, HEAD, {path: blob})
        get.assert_not_called()

    def test_daylight_automation_tree_pins_reject_substitution_and_bad_modes(self):
        rows = automation_rows()
        base, head = automation_trees()
        path = ".github/workflows/daylight-os-tests.yml"
        head_node = next(node for node in head["tree"] if node["path"] == path)
        base_node = next(node for node in base["tree"] if node["path"] == path)
        for tree, node, edit in (
            (head, head_node, dict(sha="0" * 40)), (head, head_node, dict(mode="100755")),
            (head, head_node, dict(type="symlink", mode="120000")),
            (base, base_node, dict(sha="0" * 40)), (base, base_node, dict(mode="000000")),
        ):
            with self.subTest(edit=edit):
                original = dict(node)
                node.update(edit)
                self.assertFalse(day.automation_tree_valid("migration", rows, base, head))
                node.clear()
                node.update(original)
        for current_base, current_head in (
            (dict(base, truncated=True), head), (base, dict(head, truncated=True)),
            (dict(base, tree=base["tree"] + [base["tree"][0]]), head),
            (base, dict(head, tree=[n for n in head["tree"] if n["path"] != path])),
        ):
            self.assertFalse(day.automation_tree_valid("migration", rows, current_base, current_head))

    def test_standalone_beta_lock_requires_pinned_verification_workflow(self):
        row = beta_row()
        plan = schema.offline_plan([row])
        self.assertEqual((plan["protocol"], plan["cases"], plan["fixed"]["areas"]), ("beta-update", [], ["common"]))
        self.assertEqual(set(plan["fixed"]["targets"]), schema.TARGETS)
        base_nodes, head_nodes = beta_nodes()
        base, head = dict(truncated=False, tree=base_nodes), dict(truncated=False, tree=head_nodes)
        self.assertTrue(day.automation_tree_valid("beta-update", [row], base, head))
        self.assertIsNone(schema.offline_plan([dict(row, patch=None)]))
        self.assertEqual(audit.policy_for([dict(row, patch=None)]), audit.policy_for([row]))
        for edit in (dict(status="added"), dict(status="removed"), dict(previous_filename="beta.old"),
                     dict(patch=None), dict(additions=81)):
            self.assertIsNone(schema.offline_plan([dict(row, **edit)]))
        for tree, index, edit in ((base, 1, dict(sha="0" * 40)), (head, 1, dict(sha="0" * 40)),
                                  (head, 1, dict(mode="120000", type="symlink")),
                                  (head, 0, dict(mode="120000", type="symlink"))):
            original = dict(tree["tree"][index])
            tree["tree"][index].update(edit)
            self.assertFalse(day.automation_tree_valid("beta-update", [row], base, head))
            tree["tree"][index].update(original)
        for mixed in (".github/workflows/daylight-os-tests.yml", "tools/agentic_qa/controller.py",
                      ".github/daylight/_qa/cases.yaml", "native/signing.cc"):
            self.assertIsNone(schema.offline_plan([row, dict(row, filename=mixed)]))

    def test_automation_pin_literal_uses_exact_git_objects_and_rejects_drift(self):
        import ast
        base, head = "c" * 40, "d" * 40
        raw = "".join(
            ":{} {} {} {} {}\t{}\n".format(
                base_mode or "000000", head_mode,
                base_blob or "0" * 40, head_blob, "A" if status == "added" else "M", path)
            for path, (status, base_mode, base_blob, head_mode, head_blob) in day._DAYLIGHT_AUTOMATION.items())
        calls = []
        def responder(data, merge_base=base):
            def run(args, **_kwargs):
                calls.append(args)
                if args[:3] == ["git", "cat-file", "-e"]:
                    return b""
                if args == ["git", "merge-base", base, head]:
                    return (merge_base + "\n").encode()
                self.assertEqual(args, ["git", "diff", "--raw", "--no-abbrev", "--no-renames", base, head, "--"])
                return data.encode()
            return run
        run = responder(raw)
        text = day.automation_pin_literal(base, head, run=run)
        self.assertEqual(ast.literal_eval(text.split("=", 1)[1]), day._DAYLIGHT_AUTOMATION)
        source = Path(day.__file__).read_text()
        self.assertIn(text + "\n\nDAYLIGHT_TEST_WORKFLOW", source)
        self.assertEqual(calls[0][:3], ["git", "cat-file", "-e"])
        self.assertIn(["git", "merge-base", base, head], calls)
        broken = raw.replace("M\t.github/daylight/README.md", "D\t.github/daylight/README.md", 1)
        added_line = next(line for line in raw.splitlines() if line.endswith("A\t.github/daylight/beta.json"))
        modified_line = next(line for line in raw.splitlines() if line.endswith("M\t.github/daylight/README.md"))
        bad_added = raw.replace(added_line, added_line.replace("0" * 40, "3" * 40, 1), 1)
        bad_zero = raw.replace(modified_line, modified_line.replace("10cb745501c284766221a723aa99635f586da1f3", "0" * 40), 1)
        readme_head = day._DAYLIGHT_AUTOMATION[".github/daylight/README.md"][4]
        wrong_status = raw.replace(modified_line,
            ":000000 100644 " + "0" * 40 + " " + readme_head + " A\t.github/daylight/README.md", 1)
        for data, reason in ((broken, "status"), (wrong_status, "status-drift"),
                             (raw + broken.splitlines()[0] + "\n", "path set"),
                             (raw.replace("100644", "120000", 1), "mode"),
                             (raw.replace("653c1ad2ee53056622911ba4ae8a1f46203044a9", "653c1ad", 1), "blob"),
                             (bad_added, "added-base"), (bad_zero, "zero-head")):
            with self.subTest(reason=reason), self.assertRaises(ValueError):
                day.automation_pin_literal(base, head, run=responder(data))
        with self.assertRaisesRegex(ValueError, "merge base"):
            day.automation_pin_literal(base, head, run=responder(raw, "e" * 40))
        for invalid in ("x" * 40, head[:-1] + "g"):
            with self.assertRaises(ValueError):
                day.automation_pin_literal(invalid, head, run=run)

    async def test_signed_offline_scope(self):
        import design_schema
        row = dict(filename="tools/agentic_qa/controller.py", status="modified",
                   additions=1, deletions=1, patch="@@ -1 +1 @@\n-old\n+new")
        measurement = [dict(row, filename="tools/agentic_qa/" + path) for path in (
            "dynamic_browser.py", "dynamic_schema.py", "test_dynamic_browser.py")]
        self.files = [row, *measurement]
        self.pr.update(changed_files=len(self.files), additions=len(self.files), deletions=len(self.files))
        for changes in ([row, dict(row, filename="ui.ts")], [dict(row, previous_filename="ui.ts")],
                        [dict(row, additions=2)], [dict(row, filename="tools/agentic_qa/other.py")],
                        [dict(row, status="removed")], [row, row],
                        [row, *measurement[:2]], [row, *measurement[:1]], [row, *measurement[1:2]]):
            self.assertIsNone(design_schema.offline_plan(changes))
        with patch.object(worker, "sources", AsyncMock(return_value={"_qa/cases.yaml": "automation: browser"})), \
                patch("design.generate", side_effect=AssertionError("unexpected generation")), \
                patch.object(worker, "text_blob", AsyncMock(return_value=(HEAD, ["assertion"]))) as blob, \
                patch.object(worker, "assess", AsyncMock(return_value=("Passed", "no product impact"))) as check:
            await worker.review(*self.args)
        self.assertEqual([c.args[1:] for c in blob.await_args_list],
                         [(HEAD, "tools/agentic_qa/" + f) for f in ("infra_checks.py", "test_controller.py")])
        self.assertEqual(check.await_args.args[2]["tools/agentic_qa/test_controller.py"], "assertion\n")
        receipt, = self.rows
        self.assertIn("DAYLIGHT_SCOPE=UNAFFECTED\n<pre>", receipt["body"])
        verified = await asyncio.to_thread(audit.signed_design, receipt, 9, BASE, HEAD, self.files, self.pr, None)
        self.assertEqual(verified["scope"], "offline-qa")
        self.assertEqual(verified, check.await_args.kwargs["proposal"])

    async def test_daylight_reviewer_prompt_does_not_claim_device_unaffectedness(self):
        rows = automation_rows()
        proposal = schema.offline_plan(rows)
        llm = AsyncMock()
        reviewed = [f"1.{index}" for index in range(1, len(rows) + 1)]
        llm.complete_with_tools.return_value = json.dumps(dict(
            verdict="Passed", report="beta.py and daylight-os-tests.yml: pinned deterministic automation reviewed",
            reviewed=reviewed))
        verdict, _ = await worker.assess(llm, rows, {"_qa/cases.yaml": "matrix"}, BASE, HEAD, proposal=proposal)
        self.assertEqual(verdict, "Passed")
        system = llm.complete_with_tools.call_args.args[0][0]["content"]
        self.assertIn("cryptographically pinned Daylight automation migration", system)
        self.assertIn("common packaged-browser", system)
        self.assertIn("never claim native, release or signing proof", system)
        self.assertIn("must not be claimed", system)
        self.assertNotIn("confirm no shipping or device impact", system)

    async def test_migration_portion_and_synthesis_prompts_keep_runtime_evidence_downstream(self):
        rows = automation_rows()
        files = {
            "_qa/cases.yaml": "matrix",
            "xml-evidence.md": "x" * 90000,
            "mar-evidence.md": "y" * 90000,
        }
        prompts = {}

        async def answer(messages, _tools):
            data = json.loads(messages[1]["content"])
            if "manifest" in data:
                stage = "synthesis"
                reviewed = [str(portion["portion"]) for portion in data["manifest"]]
                first = data["manifest"][0]["assigned"][0]["path"]
            else:
                stage = f"portion-{data['portion']}"
                reviewed = [entry["id"] for entry in data["assigned"]]
                first = data["assigned"][0]["path"]
            prompts[stage] = messages[0]["content"]
            return json.dumps(dict(
                verdict="Passed",
                report=Path(first).name + ": static XML and MAR evidence traced",
                reviewed=reviewed))

        llm = AsyncMock()
        llm.complete_with_tools.side_effect = answer
        verdict, _ = await worker.assess(llm, rows, files, BASE, HEAD,
                                         proposal=schema.offline_plan(rows))
        self.assertEqual(verdict, "Passed")
        portions = sorted(stage for stage in prompts if stage.startswith("portion-"))
        self.assertGreaterEqual(len(portions), 2)
        self.assertIn("synthesis", prompts)
        for stage in portions:
            prompt = prompts[stage]
            self.assertTrue(prompt.startswith(audit.policy_for(rows) + "\n"), stage)
            for required in (
                "This is the static review phase",
                "verifies the signed design before collecting measurements",
                "do not require existing PR or merge-queue runtime results here",
                "deterministic workflow evidence remains mandatory later",
                "Record ownership for XML and MAR digest byte domains, sizes or mismatches",
                "A static pass does not authorize execution, signing, native-device, import, release or merge",
            ):
                self.assertIn(required, prompt, stage)
            self.assertNotIn("evidence first", prompt, stage)
        synthesis = prompts["synthesis"]
        self.assertTrue(synthesis.startswith(audit.policy_for(rows) + "\n"))
        for required in (
            "Reconcile XML and MAR digest byte domains, sizes and mismatches across portion reports",
            "missing cross-portion static evidence is Inconclusive",
            "demonstrated defects are Failed",
            "A static pass does not authorize execution, signing, native-device, import, release or merge",
        ):
            self.assertIn(required, synthesis)
        self.assertNotIn("evidence first", synthesis)

    async def test_beta_prompt_preserves_existing_downstream_wording(self):
        rows = [beta_row()]
        llm = AsyncMock()
        llm.complete_with_tools.return_value = json.dumps(dict(
            verdict="Passed", report="beta.json: pinned deterministic automation reviewed",
            reviewed=[f"1.{index}" for index in range(1, len(rows) + 1)]))
        verdict, _ = await worker.assess(llm, rows, {"_qa/cases.yaml": "matrix"}, BASE, HEAD,
                                         proposal=schema.offline_plan(rows))
        self.assertEqual(verdict, "Passed")
        system = llm.complete_with_tools.call_args.args[0][0]["content"]
        self.assertIn("Deterministic PR and merge-queue Daylight workflow evidence is additionally mandatory",
                      system)
        self.assertNotIn("This is the static review phase", system)

    async def test_migration_companion_source_is_separate_and_pinned(self):
        candidate = "tools/src/experimental_candidate.ts"
        rows = automation_rows()
        original = json.loads(json.dumps(rows))
        smoke = "tools/agentic_qa/packaged-smoke.md"
        restart = "tools/agentic_qa/packaged-restart.md"
        contents = {
            smoke: "common.smoke\nstartup / ready\n",
            restart: "common.two-window-restart\ncriterion\n",
            candidate: "complete candidate source\n",
        }
        matrix = "automation: browser\n" + "".join("  spec: " + path + "\n" for path in (smoke, restart))
        calls = []

        async def blob(_get, _head, path, expected=None):
            calls.append((path, expected))
            return HEAD, contents.get(path, "assertion\n")[:-1].split("\n")

        with patch.object(worker, "text_blob", AsyncMock(side_effect=blob)):
            files = await worker.offline_sources(None, rows, {"_qa/cases.yaml": matrix}, HEAD)
            beta_files = await worker.offline_sources(None, [beta_row()], {"_qa/cases.yaml": matrix}, HEAD)
            ordinary = dict(CHANGE, filename="tools/agentic_qa/controller.py")
            ordinary_files = await worker.offline_sources(None, [ordinary], {"_qa/cases.yaml": matrix}, HEAD)
        self.assertEqual(rows, original)
        self.assertEqual(files[candidate], contents[candidate])
        self.assertIn((candidate, day._DAYLIGHT_AUTOMATION[candidate][4]), calls)
        self.assertNotIn(candidate, beta_files)
        self.assertNotIn(candidate, ordinary_files)

    async def test_migration_companion_wrong_head_blob_fails_before_content_read(self):
        candidate = "tools/src/experimental_candidate.ts"
        rows = automation_rows()
        smoke = "tools/agentic_qa/packaged-smoke.md"
        restart = "tools/agentic_qa/packaged-restart.md"
        matrix = "automation: browser\n" + "".join("  spec: " + path + "\n" for path in (smoke, restart))
        tree = "e" * 40
        responses = {
            "git/commits/" + HEAD: dict(sha=HEAD, tree=dict(sha=tree)),
        }
        nodes = []

        def put(path, text):
            raw = text.encode()
            sha = hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest()
            nodes.append(dict(path=path, type="blob", mode="100644", sha=sha, size=len(raw)))
            responses["git/blobs/" + sha] = dict(
                sha=sha, size=len(raw), encoding="base64", content=base64.b64encode(raw).decode())
            return sha

        put("tools/agentic_qa/infra_checks.py", "assertion\n")
        put(restart, "common.two-window-restart\ncriterion\n")
        put(smoke, "common.smoke\nstartup / ready\n")
        wrong = put(candidate, "candidate source at the wrong blob\n")
        self.assertNotEqual(wrong, day._DAYLIGHT_AUTOMATION[candidate][4])
        responses[f"git/trees/{tree}?recursive=1"] = dict(sha=tree, truncated=False, tree=nodes)
        get = AsyncMock(side_effect=responses.__getitem__)
        with self.assertRaisesRegex(worker.AuditError, "unsupported-blob"):
            await worker.offline_sources(get, rows, {"_qa/cases.yaml": matrix}, HEAD)
        self.assertNotIn("git/blobs/" + wrong, [call.args[0] for call in get.await_args_list])

    async def test_migration_companion_source_and_patch_have_distinct_assignments(self):
        candidate = "tools/src/experimental_candidate.ts"
        rows = automation_rows()
        files = {"_qa/cases.yaml": "matrix", candidate: "complete candidate source\n"}
        llm = AsyncMock()
        seen = []

        async def answer(messages, _tools):
            data = json.loads(messages[1]["content"])
            seen.append(data)
            if "manifest" in data:
                reviewed = [str(portion["portion"]) for portion in data["manifest"]]
            else:
                reviewed = [entry["id"] for entry in data["assigned"]]
            return json.dumps(dict(
                verdict="Passed", report=candidate + ": complete input evidence", reviewed=reviewed))

        llm.complete_with_tools.side_effect = answer
        verdict, _ = await worker.assess(llm, rows, files, BASE, HEAD, proposal=schema.offline_plan(rows))
        self.assertEqual(verdict, "Passed")
        portion = next(data for data in seen if "inputs" in data)
        same = [item for item in portion["inputs"]
                if item.get("file") == candidate or item.get("filename") == candidate]
        self.assertEqual(len(same), 2)
        self.assertEqual(sum("file" in item for item in same), 1)
        self.assertEqual(sum("filename" in item for item in same), 1)
        entries = [entry for entry in portion["assigned"] if entry["path"] == candidate]
        self.assertEqual(sorted(entry["kind"] for entry in entries), ["patch", "spec"])

    async def test_signed_daylight_automation_scope_uses_honest_automation_marker(self):
        beta = beta_row()
        smoke = "tools/agentic_qa/packaged-smoke.md"
        restart = "tools/agentic_qa/packaged-restart.md"
        specs = {smoke: "common.smoke\nstartup / ready\n", restart: "common.two-window-restart\ncriterion\n"}
        matrix = "automation: browser\n" + "".join("  spec: " + path + "\n" for path in specs)
        blob = lambda _get, _head, path, expected=None: (HEAD, specs.get(path, "assertion\n")[:-1].split("\n"))
        model = self.model.complete_with_tools
        for rows, protocol in ((automation_rows(), "migration"), ([beta], "beta-update")):
            self.rows.clear()
            self.files = rows
            self.pr.update(changed_files=len(rows), additions=sum(r["additions"] for r in rows),
                           deletions=sum(r["deletions"] for r in rows))
            model.reset_mock()
            model.return_value = json.dumps(dict(
                verdict="Passed", report="beta.json packaged-smoke.md: deterministic evidence",
                reviewed=[f"1.{i}" for i in range(1, len(rows) + (5 if protocol == "migration" else 4))]))
            with patch.object(worker, "sources", AsyncMock(return_value={"_qa/cases.yaml": matrix})), \
                    patch("design.generate", side_effect=AssertionError("unexpected generation")), \
                    patch.object(worker, "text_blob", AsyncMock(side_effect=blob)), \
                    patch.object(worker, "daylight_assessment", side_effect=AssertionError("unexpected assessment")):
                await worker.review(*self.args)
                receipt, = self.rows
                self.assertIn("DAYLIGHT_SCOPE=AUTOMATION\n<pre>", receipt["body"])
                self.assertNotIn("DAYLIGHT_SCOPE=UNAFFECTED\n<pre>", receipt["body"])
                verified = await asyncio.to_thread(audit.signed_design, receipt, 9, BASE, HEAD, rows, self.pr, None)
                self.assertEqual((verified["protocol"], verified["cases"], verified["fixed"]["areas"]),
                                 (protocol, [], ["common"]))
                data = json.loads(model.call_args.args[0][1]["content"])
                self.assertEqual(verified, data["generated_plan"])
                received = {item["file"]: item["source"] for item in data["inputs"] if "file" in item}
                self.assertEqual({p: received.get(p) for p in specs}, specs)
                # An unchanged redelivery reuses the signed automation evidence.
                await worker.review(*self.args)
                self.assertEqual((len(self.rows), model.call_count), (1, 1))
                # A changed description requires a fresh audit.
                self.pr["title"] = "reworded"
                await worker.review(*self.args)
                self.assertEqual((len(self.rows), model.call_count), (2, 2))
                # Wrong-protocol signed evidence is never reused even with a valid signature.
                plan = schema.offline_plan(rows)
                other = "beta-update" if plan["protocol"] == "migration" else "migration"
                payload = json.dumps(dict(design=dict(plan, protocol=other), description=hashlib.sha256(
                    audit.description(self.pr).encode()).hexdigest()), ensure_ascii=False, separators=(",", ":"))
                body = (self.rows[-1]["body"].split("\nQA_DESIGN_V1=")[0] + "\nQA_DESIGN_V1="
                        + base64.b64encode(payload.encode()).decode() + "</pre>")
                self.rows[-1]["body"] = body + audit.MARK + self.sign(body.encode()).hex() + " -->"
                self.assertEqual(audit.receipt_verdict(self.rows[-1], 9, BASE, HEAD, rows), "Passed")
                await worker.review(*self.args)
                self.assertEqual((len(self.rows), model.call_count), (3, 3))
                self.pr.pop("title")
        specs[smoke] = "startup / ready\n"
        with patch.object(worker, "text_blob", AsyncMock(side_effect=blob)):
            for files in (matrix, ""):
                with self.assertRaises(worker.AuditError):
                    await worker.offline_sources(None, [beta], {"_qa/cases.yaml": files}, HEAD)

    async def test_signed_fixed_scope_requires_independent_audit(self):
        from test_flexible import CHANGE, CHOICE, DESIGN
        self.files = [CHANGE]
        self.model.complete_with_tools.return_value = json.dumps(CHOICE)
        with patch.object(worker, "sources", AsyncMock(return_value={"_qa/cases.yaml": "automation: browser"})), \
                patch("design_context.enrich", AsyncMock(return_value={})), \
                patch("design.generate", side_effect=AssertionError("unexpected generation")), \
                patch.object(worker, "daylight_assessment", AsyncMock(return_value="isolated UI")), \
                patch.object(worker, "assess", AsyncMock(return_value=("Passed", "coverage matches"))) as check:
            await worker.review(*self.args)
        self.assertEqual(check.await_args.kwargs["proposal"], DESIGN)
        row, = self.rows
        self.assertIn("Fixed test proposal (WARN)", row["body"])
        verified = await asyncio.to_thread(audit.signed_design, row, 9, BASE, HEAD, self.files, self.pr, None)
        self.assertEqual(verified, DESIGN)
        with self.assertRaises(ValueError):
            await asyncio.to_thread(audit.signed_design, row, 9, BASE, HEAD, self.files,
                                    dict(self.pr, title="changed"), None)

    async def test_machine_plan_is_bound_to_signed_review_and_exact_diff(self):
        import test_design
        self.pr["title"] = "Tab selection"
        plan = dict(test_design.proposal(), rounds=1, findings=[])
        plan["cases"][0].update(path="ui.ts", line="+new")
        with patch.object(worker, "sources", AsyncMock(return_value={"_qa/cases.yaml": "automation: browser"})), \
                patch("design_context.enrich", AsyncMock(return_value={})), \
                patch("design.generate", AsyncMock(return_value=plan)), \
                patch.object(worker, "assess", AsyncMock(return_value=("Passed", "coverage matches"))):
            await worker.review(*self.args)
        row, = self.rows
        self.assertIn("DAYLIGHT_SCOPE=REVIEW\n<pre>", row["body"])
        def verify(pr, receipt=row):
            return audit.signed_design(receipt, 9, BASE, HEAD, CHANGES, pr, None)
        self.assertEqual(await asyncio.to_thread(verify, self.pr), plan)
        with self.assertRaises(ValueError):
            verify(dict(self.pr, body="altered"))
        with self.assertRaises(ValueError):
            verify(self.pr, dict(row, body=row["body"].replace("QA_DESIGN_V1=", "QA_DESIGN_V1=x")))

    async def test_publication_selection_and_legacy_redelivery(self):
        import controller
        import sys
        import test_design
        from test_cases import TRACKED
        from unittest.mock import Mock
        from daylight_scope import ALL, IMPACT

        matrix = ".github/daylight/_qa/cases.yaml"
        for path, ratings, expected in (
            ("browser-features/chrome/common/pwa/address.ts",
             {"branding": "affected", "shared_updater": "affected"},
             IMPACT["branding"] | IMPACT["shared_updater"]),
            ("browser-features/chrome/common/pwa/address.ts",
             {"branding": "affected", "dependencies": "unknown"}, None),
            ("browser-features/chrome/common/pwa/address.ts", {}, set()),
            ("native/installer/file.cpp", {}, ALL),
            ("browser-features/chrome/common/tab-stacks/product-id.ts", {}, ALL),
        ):
            self.rows.clear()
            self.files = [dict(CHANGE, filename=path)]
            self.responses = {}
            if path.endswith("product-id.ts"):
                fixture = ReconstructedPatch()
                fixture.setUp()
                self.files = [fixture.for_path(path)]
                self.responses = fixture.responses
            report = "coverage matches"
            if expected == set():
                report = "@" * 12000
            elif expected and expected != ALL:
                report = "@" * 11599
            plan = dict(test_design.proposal(), rounds=1, findings=[])
            plan["cases"][0].update(path=path, line="+new")
            answer = self.impact() | ratings | dict(reviewed=[path], reason=path + " affects device routing.")
            independent = AsyncMock()
            independent.complete_with_tools.return_value = json.dumps(answer)
            factory = Mock(side_effect=[self.model, independent] * 5)
            with patch.object(worker, "sources", AsyncMock(return_value={"_qa/cases.yaml": "automation: browser", matrix: "purpose"})), \
                    patch("design_context.enrich", AsyncMock(return_value={matrix: "purpose", path: "new"})), \
                    patch("design.generate", AsyncMock(return_value=plan)), \
                    patch.object(sys.modules["mira.llm"], "create_llm", factory), \
                    patch.object(worker, "assess", AsyncMock(return_value=("Passed", report))):
                await worker.review(*self.args)
                row, = self.rows
                prefix = audit.header(9, BASE, HEAD, self.files, "Passed")
                self.assertTrue(row["body"].startswith(prefix + "DAYLIGHT_SCOPE="), row["body"][:300])
                # Re-sign a legacy design lacking a scope line. Refresh it once only.
                legacy = prefix + "<pre>" + row["body"].split("<pre>", 1)[1].split(audit.MARK)[0]
                if path.endswith("product-id.ts"):
                    legacy = legacy.replace(prefix, prefix + worker.DAYLIGHT_UNAFFECTED, 1)
                row["body"] = legacy + audit.MARK + self.sign(legacy.encode()).hex() + " -->"
                self.assertEqual(audit.receipt_verdict(row, 9, BASE, HEAD, self.files), "Passed")
                if path.endswith("product-id.ts"):
                    for error in (TimeoutError(), worker.AuditError("patch", "head-mismatch")):
                        with patch.object(worker, "restore_patch", AsyncMock(side_effect=error)):
                            with self.assertRaises(type(error)):
                                await worker.review(*self.args)
                        self.assertEqual(self.rows, [row])
                await worker.review(*self.args)
                await worker.review(*self.args)
                self.assertEqual(len(self.rows), 2)
                attempts = independent.complete_with_tools.await_count
                original = self.rows[-1]["body"][len(prefix):].partition("\n<pre>")[0]
                if expected is None:
                    self.assertEqual(original, "DAYLIGHT_SCOPE=REVIEW")
                elif expected == ALL:
                    self.assertEqual(original, "DAYLIGHT_SCOPE=FULL")
                independent.complete_with_tools.return_value = json.dumps(
                    self.impact() | dict(reviewed=[path], reason=path + " now appears unrelated."))
                self.pr["title"] = "Reword the description"
                await worker.review(*self.args)
                self.assertEqual(independent.complete_with_tools.await_count, attempts)
                self.assertTrue(audit.description_matches(self.rows[-1], self.pr))
                self.assertTrue(self.rows[-1]["body"].startswith(prefix + original + "\n<pre>"))
                if expected != set() and expected != ALL:
                    # Repeat the edit from the second signed design, this time
                    # interrupting static review before operator recovery.
                    self.rows.pop()
                    with patch.object(worker, "assess", AsyncMock(
                            side_effect=worker.AuditError("portion-1", "timeout"))):
                        await worker.review(*self.args)
                    failed = self.rows[-1]
                    self.assertTrue(worker.recoverable(failed, 9, BASE, HEAD, self.files, failed["id"]))
                    await worker.review(*self.args, retry_id=failed["id"])
                    self.assertEqual(independent.complete_with_tools.await_count, attempts)
                    self.assertTrue(self.rows[-1]["body"].startswith(prefix + original + "\n<pre>"))
                    self.assertTrue(audit.description_matches(self.rows[-1], self.pr))
                self.pr.pop("title")
            self.responses[f"pulls/9/reviews/{self.rows[-1]['id']}"] = self.rows[-1]
            with patch.object(controller, "github_api", side_effect=self.responses.__getitem__):
                args = list(TRACKED.values()), 9, BASE, HEAD, self.files, self.rows[-1]['id']
                if expected is None:
                    with self.assertRaisesRegex(ValueError, "manual review"):
                        controller.pr_cases(*args)
                else:
                    kept, omitted = await asyncio.to_thread(controller.pr_cases, *args)
                    self.assertEqual(set(omitted), ALL - expected)
                    self.assertIn("pwa.readonly-address", {i["key"] for i in kept})

    async def test_description_refresh_is_signed_deduplicated_and_bounded_per_policy(self):
        import test_design
        plan = dict(test_design.proposal(), rounds=1, findings=[])
        plan["cases"][0].update(path="ui.ts", line="+new")
        self.pr["title"] = "Initial"
        with patch.object(worker, "sources", AsyncMock(return_value={"_qa/cases.yaml": "automation: browser"})), \
                patch("design_context.enrich", AsyncMock(return_value={})), \
                patch("design.generate", AsyncMock(return_value=plan)) as generate, \
                patch.object(worker, "assess", AsyncMock(return_value=("Passed", "coverage matches"))):
            with patch.object(audit, "POLICY", "earlier policy"):
                await worker.review(*self.args)
            for edit in ({}, {"body": "new body"}, {"title": "new title"}):
                self.pr.update(edit)
                await worker.review(*self.args)
                await worker.review(*self.args)
                self.assertTrue(audit.description_matches(self.rows[-1], self.pr))
                if not edit:
                    self.rows.extend(dict(self.rows[0], id=i, body="Ordinary review") for i in range(3, 101))
            self.pr["body"] = "fourth design request"
            await worker.review(*self.args)
            self.assertFalse(audit.description_matches(self.rows[-1], self.pr))
            self.assertEqual(generate.await_count, 4)
            self.assertEqual([call.args[6] for call in generate.await_args_list],
                             ["Initial\n", "Initial\n", "Initial\nnew body", "new title\nnew body"])
        self.assertEqual(len(self.rows), 102)
        for row in [self.rows[1], *self.rows[100:]]:
            self.assertEqual(audit.receipt_verdict(row, 9, BASE, HEAD, CHANGES), "Passed")

    async def test_edits_do_not_retry_negative_receipts(self):
        for verdict in ("Failed", "Inconclusive"):
            self.rows.clear()
            self.pr["title"] = "before"
            with patch.object(worker, "assess", AsyncMock(return_value=(verdict, "missing coverage"))) as assess:
                await worker.review(*self.args)
                self.pr["title"] = "after"
                await worker.review(*self.args)
                assess.assert_awaited_once()
            self.assertEqual(len(self.rows), 1)

    async def test_reported_ancestor_needs_verified_current_merge(self):
        current, merge = "c"*40, "d"*40
        pr = dict(self.pr, merge_commit_sha=merge, base=dict(ref="main", sha=BASE))
        parents = [dict(sha=current), dict(sha=HEAD)]
        async def get(endpoint):
            return {"branches/main": dict(commit=dict(sha=current)),
                    "git/commits/" + merge: dict(sha=merge, parents=parents),
                    f"compare/{current}...{HEAD}?per_page=1": dict(status="diverged", behind_by=1, ahead_by=1,
                        base_commit=dict(sha=current), merge_base_commit=dict(sha=BASE))}[endpoint]
        self.assertEqual(await worker.effective_base(pr, get), current)
        parents.reverse()
        with self.assertRaises(worker.AuditError):
            await worker.effective_base(pr, get)

    def impact(self):
        return dict.fromkeys(worker.DAYLIGHT_AREAS, "unaffected") | {
            "reviewed": ["ui.ts"], "reason": "ui.ts only changes an isolated local test fixture."}

    async def test_daylight_scope_uses_separate_turn_and_signed_field(self):
        import sys
        from unittest.mock import Mock

        independent = AsyncMock()
        independent.complete_with_tools.return_value = json.dumps(self.impact())
        factory = Mock(side_effect=[self.model, independent])
        with patch.object(sys.modules["mira.llm"], "create_llm", factory), \
                patch("daylight_scope.isolated_from_daylight", return_value=True) as eligible:
            await worker.review(*self.args)
            await worker.review(*self.args)
        eligible.assert_called_once_with(CHANGES)
        self.assertEqual(factory.call_count, 2)
        self.model.complete_with_tools.assert_awaited_once()
        independent.complete_with_tools.assert_awaited_once()
        messages, tools = independent.complete_with_tools.call_args.args
        self.assertEqual(json.loads(messages[1]["content"]), dict(base=BASE, head=HEAD, changes=CHANGES))
        self.assertEqual(set(tools[0]["function"]["parameters"]["required"]), set(self.impact()))
        header = audit.header(9, BASE, HEAD, CHANGES, "Passed")
        row, = self.rows
        self.assertTrue(row["body"].startswith(header + "DAYLIGHT_SCOPE=UNAFFECTED\n<pre>"))
        self.assertEqual(audit.verify(9, BASE, HEAD, CHANGES, lambda _: self.rows), 1)
        edited = dict(row, body=row["body"].replace(worker.DAYLIGHT_UNAFFECTED, ""))
        self.assertIsNone(audit.receipt_verdict(edited, 9, BASE, HEAD, CHANGES))

    async def test_daylight_correction_never_overrides_uncertainty_or_coverage(self):
        class Provider:
            def __init__(self, cfg):
                pass

            async def complete_qa_candidate(self, messages, tools):
                return await call()

        good = self.impact()
        for delta in ({}, {"registration": "unknown"}, {"branding": "affected"}, {"reviewed": []}):
            draft = good | {"reviewed": ["ui.ts", "ui.ts"]} | delta
            call = AsyncMock(side_effect=[(json.dumps(draft), [("uniqueItems", "reviewed")]),
                                          (json.dumps(good), [])])
            with patch("daylight_scope.isolated_from_daylight", return_value=True):
                result = await worker.daylight_assessment(Provider, None, CHANGES, BASE, HEAD,
                                                         AsyncMock(return_value=True))
            self.assertEqual(result, None if delta else good["reason"])
            self.assertEqual(call.await_count, 1)

    async def test_device_assessment_uses_only_complete_head_sources_and_device_matrix(self):
        from unittest.mock import Mock
        matrix = ".github/daylight/_qa/cases.yaml"
        evidence = {matrix: "id: update-route", "ui.ts": "new"}
        answer = self.impact()
        model = AsyncMock()
        model.complete_with_tools.return_value = json.dumps(answer)
        factory, current = Mock(return_value=model), AsyncMock(return_value=True)

        async def assess(sources):
            with patch("daylight_scope.isolated_from_daylight", return_value=True):
                return await worker.daylight_assessment(factory, None, CHANGES, BASE, HEAD, current,
                                                        sources=sources)

        for bad in ({}, {"ui.ts": "only"}, {matrix: "only"}, evidence | {"ui.ts": "  "},
                    evidence | {"ui.ts": "X"*120000}, evidence | {"ui.ts": 'password="example"'}):
            self.assertIsNone(await assess(bad))
        factory.assert_not_called()
        self.assertEqual(await assess(evidence | {"unrelated.ts": "ignored"}), answer["reason"])
        messages, tools = model.complete_with_tools.call_args.args
        reason = tools[0]["function"]["parameters"]["properties"]["reason"]
        self.assertEqual((reason["minLength"], reason["maxLength"]), (24, 800))
        self.assertIn("350 characters", reason["description"])
        self.assertIn("800 maximum", messages[0]["content"])
        self.assertEqual(json.loads(messages[1]["content"]),
                         dict(base=BASE, head=HEAD, changes=CHANGES, files_at_head=evidence))
        model.complete_with_tools.return_value = json.dumps(answer | {"dependencies": "unknown"})
        self.assertIsNone(await assess(evidence))
        self.assertEqual(factory.call_count, 2)
        for dependency, expected in (("unknown", []), ("unaffected", ["branding"])):
            model.complete_with_tools.return_value = json.dumps(
                answer | {"branding": "affected", "dependencies": dependency})
            affected = []
            with patch("daylight_scope.isolated_from_daylight", return_value=True):
                reason = await worker.daylight_assessment(factory, None, CHANGES, BASE, HEAD, current,
                                                          sources=evidence, affected=affected)
            self.assertEqual(affected, expected)
            self.assertEqual(reason, answer["reason"] if expected else None)

    async def test_transport_error_after_impact_answer_never_resamples(self):
        answer = self.impact()
        answer["reviewed"] *= 2
        calls = []

        class Client:
            async def complete_qa_candidate(self, messages, tools):
                calls.append(1)
                return json.dumps(answer), [("uniqueItems", "reviewed")]

        current = AsyncMock(side_effect=[True, TimeoutError(), True, True])
        with patch("daylight_scope.isolated_from_daylight", return_value=True), \
                patch("mira_worker.asyncio.sleep", AsyncMock()):
            reason = await worker.daylight_assessment(
                lambda cfg: Client(), None, CHANGES, BASE, HEAD, current, affected=[],
                sources={"ui.ts": "new", ".github/daylight/_qa/cases.yaml": "matrix"})
        self.assertIsNone(reason)
        self.assertEqual(len(calls), 1)
        self.assertEqual(current.await_count, 2)

    async def test_interrupted_format_correction_never_restarts_impact(self):
        evidence = {"ui.ts": "new", ".github/daylight/_qa/cases.yaml": "matrix"}
        formatting = worker.FormatBudget()

        async def interrupted(*args):
            formatting.used = True
            raise TimeoutError()

        formatting.complete = AsyncMock(side_effect=interrupted)
        with patch("daylight_scope.isolated_from_daylight", return_value=True), \
                patch("mira_worker.asyncio.sleep", AsyncMock()):
            reason = await worker.daylight_assessment(
                lambda cfg: self.model, None, CHANGES, BASE, HEAD, AsyncMock(return_value=True),
                sources=evidence, affected=[], formatting=formatting)
        self.assertIsNone(reason)
        formatting.complete.assert_awaited_once()

    async def test_interrupted_scope_rechecks_before_retry(self):
        from unittest.mock import Mock
        evidence = {"ui.ts": "new", ".github/daylight/_qa/cases.yaml": "matrix"}
        for active, first, count, ok in (
            (True, TimeoutError(), 2, True), (False, TimeoutError(), 1, False),
            (True, json.dumps(self.impact() | {"branding": "unknown"}), 1, False),
            (True, "{", 1, False),
        ):
            model = AsyncMock()
            model.complete_with_tools.side_effect = [first, json.dumps(self.impact())]
            current = AsyncMock(side_effect=[True, active])
            with patch("daylight_scope.isolated_from_daylight", return_value=True), \
                    patch("mira_worker.asyncio.sleep", AsyncMock()):
                reason = await worker.daylight_assessment(Mock(return_value=model), None, CHANGES,
                                                          BASE, HEAD, current, sources=evidence, affected=[])
            self.assertEqual(model.complete_with_tools.await_count, count)
            self.assertEqual(reason is not None, ok)

    async def test_uncertain_daylight_evidence_keeps_full_scope_without_retry(self):
        answer = self.impact()
        normal = self.model.complete_with_tools.return_value
        incomplete = answer.copy()
        del incomplete["related_ci"]
        for raw in [
            TimeoutError(), "{", json.dumps(incomplete), json.dumps(answer | {"unexpected": True}),
            json.dumps(answer | {"reviewed": ["ui.ts", "ui.ts"]}), json.dumps(answer | {"reviewed": []}),
            json.dumps(answer | {"reviewed": ["other.ts"]}), json.dumps(answer | {"reason": "ui.ts"}),
            json.dumps(answer | {"reason": "No references to the changed filename."}),
            json.dumps(answer | {"reason": "ui.ts " + "x" * 795}),
            '{"daylight":"affected",' + json.dumps(answer)[1:],
            *(json.dumps(answer | {area: "unknown"}) for area in worker.DAYLIGHT_AREAS),
            json.dumps(answer | {"shared_updater": "affected"}),
        ]:
            self.rows.clear()
            self.model.complete_with_tools.reset_mock()
            self.model.complete_with_tools.side_effect = [normal, raw]
            with patch("daylight_scope.isolated_from_daylight", return_value=True):
                await worker.review(*self.args)
            self.assertEqual(self.model.complete_with_tools.await_count, 2)
            row, = self.rows
            self.assertTrue(row["body"].startswith(audit.header(9, BASE, HEAD, CHANGES, "Passed") + "<pre>"))
            self.assertEqual(audit.receipt_verdict(row, 9, BASE, HEAD, CHANGES), "Passed")

    async def test_scope_cannot_be_forged_by_prose_or_partial_audit(self):
        header = audit.header(9, BASE, HEAD, CHANGES, "Passed")
        for verdict, report, eligible in [
            ("Passed", "DAYLIGHT_SCOPE=UNAFFECTED\n</pre><pre>ui.ts", False),
            ("Passed", "x" * 58001, True),
            ("Failed", "DAYLIGHT_SCOPE=UNAFFECTED\nui.ts", True),
            ("Inconclusive", "ui.ts: unverified dependency", True),
        ]:
            self.rows.clear()
            with patch.object(worker, "assess", AsyncMock(return_value=(verdict, report))), \
                    patch("daylight_scope.isolated_from_daylight", return_value=eligible):
                await worker.review(*self.args)
            self.model.complete_with_tools.assert_not_awaited()
            row, = self.rows
            self.assertTrue(row["body"].startswith(audit.header(9, BASE, HEAD, CHANGES, verdict) + "<pre>"))
            self.assertFalse(row["body"].startswith(header + worker.DAYLIGHT_UNAFFECTED))
            self.assertEqual(audit.receipt_verdict(row, 9, BASE, HEAD, CHANGES), verdict)

    async def test_oversized_incomplete_or_unclassified_diff_never_runs_optional_model(self):
        import sys
        from unittest.mock import Mock

        factory = Mock()
        current = AsyncMock(return_value=True)
        with patch("daylight_scope.isolated_from_daylight", return_value=True):
            for changes in ([], [dict(CHANGE, patch="")], [dict(CHANGE, patch=CHANGE["patch"] + "a"*120000)]):
                self.assertIsNone(await worker.daylight_assessment(factory, None, changes, BASE, HEAD, current))
        with patch.dict(sys.modules, {"daylight_scope": None}):
            self.assertIsNone(await worker.daylight_assessment(factory, None, CHANGES, BASE, HEAD, current))
        factory.assert_not_called()

    async def test_head_change_during_optional_assessment_discards_receipt(self):
        def respond(messages, tools):
            if tools[0]["function"]["name"] == "daylight_impact":
                self.pr["head"]["sha"] = "c"*40
                return json.dumps(self.impact())
            return self.model.complete_with_tools.return_value

        self.model.complete_with_tools.side_effect = respond
        with patch("daylight_scope.isolated_from_daylight", return_value=True):
            await worker.review(*self.args)
        self.assertFalse(self.rows)

    async def test_publish_replay_and_signed_failure(self):
        with patch.object(audit, "POLICY", "old"):
            await worker.review(*self.args)
        await worker.review(*self.args)
        await worker.review(*self.args)
        self.assertEqual(audit.verify(9, BASE, HEAD, CHANGES, lambda _: self.rows), 2)
        self.assertEqual(self.model.complete_with_tools.await_count, 2)
        # An independent later failure must supersede even a valid pass.
        self.rows.append(dict(self.rows[-1], id=3, state="DISMISSED"))
        self.model.complete_with_tools.return_value = json.dumps(
            dict(verdict="Failed", reviewed=["1.1"], report="ui.ts: missing assertion"))
        await worker.review(*self.args)
        await worker.review(*self.args)
        self.assertEqual(len(self.rows), 4)
        self.assertEqual(audit.receipt_verdict(self.rows[-1], 9, BASE, HEAD, CHANGES), "Failed")
        with self.assertRaises(ValueError):
            audit.verify(9, BASE, HEAD, CHANGES, lambda _: self.rows)

    @patch("mira_worker.asyncio.sleep", new_callable=AsyncMock)
    async def test_only_latest_signed_infrastructure_error_can_be_recovered_once(self, sleep):
        self.model.complete_with_tools.side_effect = TimeoutError()
        await worker.review(*self.args)
        self.assertEqual(self.model.complete_with_tools.await_count, 1)
        sleep.assert_not_awaited()
        original = self.rows[0].copy()
        self.assertIn("QA processing error", original["body"])
        self.assertIn("Inconclusive", original["body"])
        for change in [dict(body=original["body"] + "!"), dict(state="DISMISSED")]:
            self.assertFalse(worker.recoverable(dict(original, **change), 9, BASE, HEAD, CHANGES, 1))
        self.assertFalse(worker.recoverable(original, 9, HEAD, HEAD, CHANGES, 1))
        await worker.review(*self.args)
        await worker.review(*self.args, retry_id=2)
        self.assertEqual(self.rows, [original])
        await worker.review(*self.args, retry_id=1)
        await worker.review(*self.args, retry_id=1)
        await worker.review(*self.args, retry_id=2)
        self.assertEqual(len(self.rows), 2)
        self.assertEqual(self.rows[0], original)
        self.assertIn("Recovery of review 1", self.rows[1]["body"])
        self.assertEqual(self.model.complete_with_tools.await_count, 2)
        sleep.assert_not_awaited()

    @patch("mira_worker.asyncio.sleep", new_callable=AsyncMock)
    async def test_recovery_appends_a_fresh_signed_review(self, sleep):
        self.model.complete_with_tools.side_effect = TimeoutError()
        await worker.review(*self.args)
        self.model.complete_with_tools.side_effect = None
        await worker.review(*self.args, retry_id=1)
        await worker.review(*self.args, retry_id=2)
        self.assertEqual(audit.verify(9, BASE, HEAD, CHANGES, lambda _: self.rows), 2)

    async def test_payload_limit_after_failure_signs_failed_and_blocks_recovery(self):
        dumps = json.dumps
        for target in ("portion", "synthesis"):
            self.rows.clear()
            self.model.complete_with_tools.reset_mock()
            self.model.complete_with_tools.side_effect = [
                dumps(dict(verdict="Failed", report="a: absent assertion", reviewed=["1.1"])),
                dumps(dict(verdict="Passed", report="b and ui.ts checked", reviewed=["2.1", "2.2"]))]

            def oversized(data, **kwargs):
                payload = dumps(data, **kwargs)
                if isinstance(data, dict) and (
                    (target == "portion" and data.get("portion") == 2)
                    or (target == "synthesis" and "manifest" in data)
                ):
                    return payload + " " * 160001
                return payload

            files = {"_qa/cases.yaml": "matrix", "a": "x"*90000, "b": "y"*90000}
            with patch.object(worker, "sources", AsyncMock(return_value=files)), \
                    patch.object(worker.json, "dumps", oversized):
                await worker.review(*self.args)
            await worker.review(*self.args, retry_id=1)
            self.assertEqual(len(self.rows), 1)
            self.assertEqual(audit.receipt_verdict(self.rows[0], 9, BASE, HEAD, CHANGES), "Failed")
            self.assertIn("absent assertion", self.rows[0]["body"])
            self.assertIn("payload-limit", self.rows[0]["body"])
            self.assertNotIn("No prior failed portions", self.rows[0]["body"])

    async def test_operator_cannot_replay_a_completed_verdict(self):
        for verdict in ("Failed", "Inconclusive", "Passed"):
            self.rows.clear()
            self.model.complete_with_tools.return_value = json.dumps(dict(
                verdict=verdict, reviewed=["1.1"], report="ui.ts: check assertion"))
            await worker.review(*self.args)
            await worker.review(*self.args, retry_id=1)
            self.assertEqual(len(self.rows), 1)

    async def test_incomplete_inventory_never_signed(self):
        for files in ([], [dict(CHANGE, additions=2)]):
            self.files = files
            with self.assertRaises(worker.AuditError):
                await worker.review(*self.args)
        self.assertFalse(self.rows)
        self.model.complete_with_tools.assert_not_awaited()

    async def test_head_moves_during_review(self):
        def moved(*_):
            self.pr["head"]["sha"] = "c"*40
            return json.dumps(dict(verdict="Passed", reviewed=["1.1"], report="ui.ts: text changed"))
        self.model.complete_with_tools.side_effect = moved
        await worker.review(*self.args)
        self.assertFalse(self.rows)

    @patch("mira_worker.asyncio.sleep", new_callable=AsyncMock)
    async def test_id_only_and_malformed_response(self, sleep):
        for raw in ("{", "{}", json.dumps(dict(verdict="Passed", reviewed=["1.1"],
                                               report="Everything looks good"))):
            self.rows.clear()
            self.model.complete_with_tools.return_value = raw
            await worker.review(*self.args)
            self.assertEqual(audit.receipt_verdict(self.rows[-1], 9, BASE, HEAD, CHANGES), "Inconclusive")

    async def test_retry_is_bounded_and_safe(self):
        with patch.object(worker.asyncio, "sleep", AsyncMock()) as sleep:
            operation = AsyncMock(side_effect=[TimeoutError("private"), "ok"])
            self.assertEqual(await worker.retry("files", operation), "ok")
            operation = AsyncMock(side_effect=TimeoutError("private"))
            with self.assertRaises(worker.AuditError) as error:
                await worker.retry("tree", operation)
            self.assertEqual(str(error.exception), "tree: timeout")
            self.assertEqual(operation.await_count, 3)
            self.assertEqual(sleep.await_count, 3)


class Intake(unittest.IsolatedAsyncioTestCase):
    def test_signed_events_still_require_the_expected_scope(self):
        repo = dict(id=437505831, full_name=audit.REPO, private=False)
        data = dict(action="opened", number=9, installation=dict(id=worker.INSTALLATION),
                    repository=repo, pull_request=dict(head=dict(sha=HEAD)))
        for change in [dict(action="closed"), dict(installation=dict(id=0)),
                       dict(repository=dict(repo, private=True)), dict(repository=dict(repo, id=0)),
                       dict(number=True), dict(pull_request=dict(head=dict(sha="short")))]:
            raw = json.dumps(dict(data, **change)).encode()
            headers = {b"x-github-event": b"pull_request",
                       b"x-hub-signature-256": b"sha256=" + hmac.digest(b"test", raw, "sha256").hex().encode()}
            with self.subTest(change=change):
                self.assertIsNone(worker.event(headers, raw, b"test"))

    async def test_sources_require_complete_tracked_matrix_and_spec(self):
        files = {"_qa/cases.yaml": 'items:\n  - id: first\n    spec: ui.ts\n  - id: second\n'
                                   '    spec: "ui.ts" # source file', "ui.ts": "content"}
        nodes = [dict(path=k, mode="100644", type="blob", sha=str(i)*40, size=len(v))
                 for i, (k, v) in enumerate(files.items())]
        blobs = [dict(sha=n["sha"], content=base64.b64encode(files[n["path"]].encode()).decode())
                 for n in nodes]
        tree = dict(truncated=False, tree=nodes)
        get = AsyncMock(side_effect=[tree, *blobs])
        self.assertEqual(await worker.sources(get, HEAD), files)
        self.assertEqual([call.args[0] for call in get.await_args_list],
                         [f"git/trees/{HEAD}?recursive=1", *["git/blobs/" + n["sha"] for n in nodes]])
        for responses in [[dict(tree, truncated=True)], [dict(tree, tree=nodes[:1]), blobs[0]],
                          [tree, dict(blobs[0], sha=HEAD)], [tree, blobs[0], dict(blobs[1], content="")],
                          [dict(tree, tree=[dict(nodes[0], mode="120000")])]]:
            with self.assertRaises(worker.AuditError):
                await worker.sources(AsyncMock(side_effect=responses), HEAD)

    async def test_recovery_is_claimed_once_even_if_delivery_is_ambiguous(self):
        companion = object.__new__(worker.Companion)
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        companion.queue, companion.args = root, ()
        companion.wake = asyncio.Event()
        job = root / f"retry-9-{HEAD}-17"
        with patch.object(worker, "review", AsyncMock(side_effect=TimeoutError)) as review:
            for _ in range(2):
                job.touch()
                with patch.object(companion.wake, "wait", AsyncMock(side_effect=asyncio.CancelledError)):
                    with self.assertRaises(asyncio.CancelledError):
                        await companion.drain()
                self.assertTrue(job.with_suffix(".claimed").exists())
                self.assertFalse(job.exists())
            review.assert_awaited_once_with(9, HEAD, retry_id=17)

    async def test_edit_arriving_during_design_is_not_lost(self):
        import os
        companion = object.__new__(worker.Companion)
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        companion.queue, companion.args = root, ()
        companion.wake = asyncio.Event()
        job = root / f"9-{HEAD}"
        job.touch()
        os.utime(job, (1, 1))

        async def edited(*args):
            job.touch()

        with patch.object(companion.wake, "wait", AsyncMock(side_effect=asyncio.CancelledError)):
            with patch.object(worker, "review", AsyncMock(side_effect=edited)):
                with self.assertRaises(asyncio.CancelledError):
                    await companion.drain()
            self.assertTrue(job.exists())
            with patch.object(worker, "review", AsyncMock()) as review:
                with self.assertRaises(asyncio.CancelledError):
                    await companion.drain()
                review.assert_awaited_once_with(9, HEAD)
            self.assertFalse(job.exists())

    async def test_queue_persists_failures_across_restarts_and_holds_after_three(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        job = root / f"9-{HEAD}"
        job.touch()

        async def drain_once():
            companion = object.__new__(worker.Companion)
            companion.queue, companion.args = root, ()
            companion.wake = asyncio.Event()
            with patch.object(companion.wake, "wait", AsyncMock(side_effect=asyncio.CancelledError)):
                with self.assertRaises(asyncio.CancelledError):
                    await companion.drain()

        with patch.object(worker, "review", AsyncMock(side_effect=TimeoutError)) as review:
            for count in ("1", "2"):
                await drain_once()
                self.assertEqual(job.read_text(), count)
            await drain_once()
            self.assertFalse(job.exists())
            self.assertTrue(job.with_suffix(".held").exists())
            await drain_once()
            self.assertEqual(review.await_count, 3)
        job.touch()
        with patch.object(worker, "review", AsyncMock()) as review:
            await drain_once()
            review.assert_awaited_once_with(9, HEAD)
            self.assertFalse(job.exists())
