# SPDX-License-Identifier: MPL-2.0
import hmac
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import mira_audit as audit
import mira_worker as worker

HEAD = "a" * 40
BASE = "b" * 40
CHANGE = dict(filename="ui.ts", status="modified", additions=1, deletions=1,
              patch="@@ -1 +1 @@\n-old\n+new")
CHANGES = [CHANGE]


class Receipt(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))

        def run(*args):
            return subprocess.check_output(["openssl", *args], cwd=root)

        run("genpkey", "-algorithm", "ED25519", "-out", "private")
        self.enterContext(patch.object(audit, "PUBLIC", run("pkey", "-in", "private", "-pubout").decode()))
        body = audit.header(9, BASE, HEAD, CHANGES, "Passed") + "<pre>Coverage checked</pre>"
        (root / "message").write_bytes(body.encode())
        sig = run("pkeyutl", "-sign", "-inkey", "private", "-rawin", "-in", "message")
        self.row = dict(id=42, user=dict(login="floorp-review[bot]", type="Bot", id=369911452),
                        state="COMMENTED", commit_id=HEAD, body=body + audit.MARK + sig.hex() + " -->")

    def test_delivery_deduplication_binds_revision_scope_and_signed_verdict(self):
        def matched(row):
            return audit.receipt_verdict(row, 9, BASE, HEAD, CHANGES)
        self.assertEqual(matched(self.row), "Passed")
        with patch.object(audit, "POLICY", audit.POLICY + "revision"):
            self.assertIsNone(matched(self.row))
        self.assertIsNone(matched(dict(self.row, body=self.row["body"].replace("checked", "altered"))))
        self.assertIsNone(audit.receipt_verdict(self.row, 9, BASE, HEAD, []))
        for verdict in ("Failed", "Inconclusive"):
            row = dict(self.row, body=self.row["body"].replace("Passed", verdict))
            self.assertIsNone(matched(row))
            with patch.object(audit, "valid_signature", return_value=True):
                self.assertEqual(matched(row), verdict)
                with self.assertRaises(ValueError):
                    audit.verify(9, BASE, HEAD, CHANGES, lambda _: [row])

    def test_paginated_and_bound(self):
        pages = {"pulls/9/reviews?per_page=100&page=1": [dict(self.row, body="Normal")] * 100,
                 "pulls/9/reviews?per_page=100&page=2": [self.row]}
        self.assertEqual(audit.verify(9, BASE, HEAD, CHANGES, pages.__getitem__), 42)
        for inputs in [(10, BASE, HEAD, CHANGES), (9, HEAD, HEAD, CHANGES),
                       (9, BASE, BASE, CHANGES), (9, BASE, HEAD, [])]:
            with self.assertRaises(ValueError):
                audit.verify(*inputs, lambda _: [self.row])

    def test_invalid_or_missing(self):
        for edit in [dict(user=dict(self.row["user"], id=1)), dict(body="Regular review"),
                     dict(state="DISMISSED"), dict(body=self.row["body"].replace("checked", "changed"))]:
            with self.assertRaises(ValueError):
                audit.verify(9, BASE, HEAD, CHANGES, lambda _: [dict(self.row, **edit)])
        for verdict in ("Failed", "Inconclusive", "Pending"):
            newer = dict(self.row, id=43, body=audit.TITLE + "\n" + verdict)
            with self.assertRaises(ValueError):
                audit.verify(9, BASE, HEAD, CHANGES, lambda _: [newer, self.row])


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

    async def test_missing_inputs_and_gaps(self):
        llm = AsyncMock()
        matrix = {"_qa/cases.yaml": "example"}
        for result, files, changes, expected in [
            ("Passed", matrix, CHANGES, "Passed"),
            ("Passed", matrix, [dict(CHANGE, additions=2)], "Inconclusive"),
            ("Passed", {}, CHANGES, "Inconclusive"),
            ("Failed", {}, CHANGES, "Failed"),
        ]:
            llm.complete_with_tools.return_value = json.dumps(dict(verdict=result, report="Static report", reviewed=["1.1"]))
            self.assertEqual((await worker.assess(llm, changes, files, BASE, HEAD))[0], expected)

    async def test_all_portions_and_summary_include_revision_and_mode_policy(self):
        llm = AsyncMock()
        llm.complete_with_tools.side_effect = [
            json.dumps(dict(verdict="Passed", report="Coverage checked", reviewed=ids))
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

    async def test_missing_duplicate_and_cross_portion_ids_block_success(self):
        files = {"_qa/cases.yaml": "matrix", "a": "x"*90000, "b": "y"*90000}
        for index, bad in [(0, []), (1, ["2.1", "2.1"]), (1, ["1.1", "2.2"]), (2, ["1"])]:
            ids = [["1.1"], ["2.1", "2.2"], ["1", "2"]]
            ids[index] = bad
            llm = AsyncMock()
            llm.complete_with_tools.side_effect = [
                json.dumps(dict(verdict="Passed", report="Coverage checked", reviewed=v)) for v in ids]
            verdict, report = await worker.assess(llm, CHANGES, files, BASE, HEAD)
            self.assertEqual(verdict, "Inconclusive")
            self.assertIn("inspection IDs", report)
