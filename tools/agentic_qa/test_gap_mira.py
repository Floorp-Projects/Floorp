# SPDX-License-Identifier: MPL-2.0
"""The independent gap reviewer must not accept a self-attested closure."""
from copy import deepcopy
import hashlib
from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from zipfile import ZipFile

import gap_mira as gap


def request():
    target = "linux-x64"
    problem = dict(id="g1", path="toggle.ts", reason="Missing off/on round trip",
                   targets=[target], observed=[dict(target=target, key="fixed.a")])
    steps = [dict(op=op, expect=dict(named=True, tablist=True, panel=op == "panel_on"))
             for op in ("panel_off", "panel_on")]
    case = dict(id="return", path="toggle.ts", line="+new", steps=steps,
                targets=[target], rationale="Toggle back to the initial state")
    return dict(pr=3, base="a"*40, head="b"*40, source_run=78, review_id=98,
                run=80, attempt=1, plan_sha="1"*64, observation_sha="2"*64,
                summary_sha="3"*64, gaps=[problem], cases=[case],
                evidence={"status": "all prior measurements passed"})


class GapReview(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.data = request()
        self.files = [dict(filename="toggle.ts", patch="@@ -1 +1 @@\n-old\n+new",
                           additions=1, deletions=1, status="modified")]
        self.llm = AsyncMock()
        self.llm.complete_with_tools.return_value = json.dumps(dict(verdict="Passed", reviewed=["g1"]))
        self.key = unittest.mock.Mock()
        self.key.sign.side_effect = lambda msg: hashlib.sha512(msg).digest()

    async def test_signature_binds_every_input_and_has_a_separate_domain(self):
        signed = await gap.assess(self.data, self.files, self.llm, self.key)
        signature = dict(id=14, body=signed)
        self.assertFalse(signed.startswith(gap.audit.TITLE))
        with patch.object(gap.audit, "valid_signature",
                          lambda msg, sig: self.key.sign(msg.encode()).hex() == sig):
            gap.verify_signature(self.data, signature)
            for name, value in dict(head="a"*40, attempt=2, source_run=44, gaps=[], cases=[],
                                    run=42, evidence={"changed": 1}, plan_sha="4"*64).items():
                with self.subTest(name=name), self.assertRaises(ValueError):
                    gap.verify_signature(dict(self.data, **{name: value}), signature)
            with self.assertRaises(ValueError):
                gap.verify_signature(self.data, dict(signature, body=signed+"!"))
            review = dict(signature, commit_id=self.data["head"], state="COMMENTED",
                          user=dict(login="floorp-review[bot]", id=369911452, type="Bot"))
            self.assertEqual(gap.verify(self.data, lambda _: [review]), signature)
            for bad in ([], [review,review], [dict(review,state="DISMISSED")],
                        [dict(review,user=dict(review["user"],id=7))]):
                with self.assertRaises(ValueError):
                    gap.verify(self.data, lambda _: bad)

    async def test_failed_or_incomplete_review_never_validates(self):
        for verdict, ids in (("Inconclusive", ["g1"]), ("Failed", ["g1"]), ("Passed", [])):
            self.llm.complete_with_tools.return_value = json.dumps(dict(verdict=verdict, reviewed=ids))
            with self.assertRaises(ValueError):
                sig = await gap.assess(self.data, self.files, self.llm, self.key)
                gap.verify_signature(self.data, dict(id=12, body=sig), verifier=lambda *_: True)

    async def test_negative_receipts_stop_polling_immediately(self):
        for verdict in ("Failed", "Inconclusive"):
            self.llm.complete_with_tools.return_value = json.dumps(dict(verdict=verdict, reviewed=["g1"]))
            signed = await gap.assess(self.data, self.files, self.llm, self.key)
            review = dict(id=14, body=signed, commit_id=self.data["head"], state="COMMENTED",
                          user=dict(login="floorp-review[bot]", id=369911452, type="Bot"))
            with patch.object(gap.time, "sleep", side_effect=AssertionError("retried negative review")):
                with self.assertRaises(ValueError):
                    gap.wait(self.data, lambda _: [review])

    async def test_case_must_match_gap_and_diff_before_model_access(self):
        for updates in (dict(line="+unknown"), dict(targets=["windows-x64"]), dict(steps=[])):
            data = deepcopy(self.data)
            data["cases"][0].update(updates)
            with self.assertRaises(ValueError):
                await gap.assess(data, self.files, self.llm, self.key)
        self.llm.complete_with_tools.assert_not_called()
        self.key.sign.assert_not_called()

    def test_archive_and_origin(self):
        buf = BytesIO()
        with ZipFile(buf, "w") as archive:
            archive.writestr("request.json", json.dumps(self.data))
        data = buf.getvalue()
        metadata = dict(size_in_bytes=len(data), digest="sha256:"+hashlib.sha256(data).hexdigest())
        self.assertEqual(gap.unpack(data, metadata), self.data)
        with self.assertRaises(ValueError):
            gap.unpack(data, dict(metadata, digest="sha256:"+"0"*64))
        repo = dict(full_name=gap.audit.REPO, id=437505831)
        run = dict(event="workflow_run", head_branch="main", status="in_progress",
                   repository=repo, head_repository=repo, path=gap.WORKFLOW,
                   id=80, run_attempt=1, head_sha="a"*40)
        self.assertTrue(gap.trusted(run))
        for patch_ in (dict(status="completed"), dict(event="pull_request"),
                       dict(head_repository=dict(repo, id=7)), dict(head_branch="feat"),
                       dict(path=".github/workflows/other.yml")):
            self.assertFalse(gap.trusted(dict(run, **patch_)))

    async def test_claim_survives_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertTrue(gap.claim(root, self.data))
            self.assertFalse(gap.claim(root, self.data))
            self.assertFalse(gap.claim(root, dict(self.data, source_run=555)))

    def test_signed_download_never_forwards_headers_or_follows_a_second_redirect(self):
        with patch("http.client.HTTPSConnection") as connection:
            for location in ("http://storage.test/x", "https://abc@storage.test/x", "https://storage.test:444/x"):
                with self.assertRaises(ValueError):
                    gap.read_archive(location)
            connection.assert_not_called()
            response = connection.return_value.getresponse.return_value
            response.status, response.read.return_value = 200, b"archive"
            self.assertEqual(gap.read_archive("https://storage.test/x?query=test"), b"archive")
            connection.return_value.request.assert_called_once_with("GET", "/x?query=test")
            response.read.assert_called_once_with(2 * gap.LIMIT + 1)
            response.status = 302
            with self.assertRaises(ValueError):
                gap.read_archive("https://storage.test/x")

    async def test_poll_reads_only_current_workflow_and_posts_once(self):
        repo = dict(full_name=gap.audit.REPO, id=gap.REPO_ID)
        run = dict(event="workflow_run", head_branch="main", status="in_progress",
                   repository=repo, head_repository=repo, path=gap.WORKFLOW,
                   id=80, run_attempt=1, head_sha="a"*40)
        artifact = dict(name="qa-gap-request-80-1", expired=False, workflow_run=dict(
            id=80, head_sha="a"*40, repository_id=gap.REPO_ID,
            head_repository_id=gap.REPO_ID, head_branch="main"))
        pr = dict(state="open", head=dict(sha="b"*40), base=dict(ref="main"), changed_files=1)
        replies = {
            "actions/runs/80": run,
            "actions/runs/80/artifacts?per_page=100": dict(total_count=1, artifacts=[artifact]),
            "pulls/3": pr,
            "branches/main": dict(commit=dict(sha="a"*40)),
            "actions/runs/78": dict(event="pull_request", repository=repo,
                                    path=".github/workflows/pr_qa_candidate.yml", id=78,
                                    head_sha="b"*40, status="completed", conclusion="success"),
            "pulls/3/files?per_page=100": self.files,
            "pulls/3/reviews/98": dict(id=98),
        }

        async def api(path):
            if path.startswith("actions/workflows/"):
                return dict(workflow_runs=runs)
            return replies[path]

        runs = [run]
        fetch = AsyncMock(return_value=self.data)
        post = AsyncMock()
        with tempfile.TemporaryDirectory() as folder, patch.object(
                gap.audit, "receipt_verdict", return_value="Passed") as original, patch.object(
                gap.audit, "description_matches", return_value=True):
            async def poll():
                await gap.poll(api, fetch, post, lambda: self.llm, self.key, Path(folder))
            for field, value in (("id", 99), ("head_sha", "e"*40), ("repository_id", 33)):
                with patch.dict(artifact["workflow_run"], {field: value}), self.assertLogs(gap.LOG):
                    await poll()
            fetch.assert_not_awaited()
            with patch.dict(self.data, attempt=2), self.assertLogs(gap.LOG):
                await poll()
            original.return_value = "Inconclusive"
            with self.assertLogs(gap.LOG):
                await poll()
            self.llm.complete_with_tools.assert_not_called()
            post.assert_not_awaited()
            original.return_value = "Passed"
            runs.insert(0, dict(run, id=81))
            replies["actions/runs/81"] = runs[0]
            stale = dict(artifact, name="qa-gap-request-81-1", workflow_run=dict(artifact["workflow_run"], id=81))
            replies["actions/runs/81/artifacts?per_page=100"] = dict(total_count=1, artifacts=[stale])
            replies["pulls/4"] = dict(pr, state="closed")
            fetch.side_effect = lambda item: dict(self.data, run=81, pr=4) if item == stale else self.data
            with self.assertLogs(gap.LOG):
                await poll()
                await poll()
            self.assertFalse((Path(folder) / "81-1").exists())
            self.llm.complete_with_tools.assert_awaited_once()
            post.assert_awaited_once()
            path, review = post.await_args.args
            self.assertEqual((path, review["event"], review["commit_id"]), ("pulls/3/reviews", "COMMENT", "b"*40))

    async def test_timeout_does_not_sign(self):
        self.llm.complete_with_tools.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            await gap.assess(self.data, self.files, self.llm, self.key)
        self.llm.complete_with_tools.assert_awaited_once()
        self.key.sign.assert_not_called()
