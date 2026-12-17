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
            llm.complete_with_tools.return_value = json.dumps(dict(verdict=result, report="ui.ts: check changed UI behavior", reviewed=["1.1"]))
            self.assertEqual((await worker.assess(llm, changes, files, BASE, HEAD))[0], expected)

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
        else:
            data = {"pulls/9": self.pr, "pulls/9/files?per_page=100&page=1": self.files,
                    "pulls/9/reviews?per_page=100&page=1": self.rows}[endpoint]
        response = Mock()
        response.raise_for_status.return_value.json.return_value = data
        return response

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
