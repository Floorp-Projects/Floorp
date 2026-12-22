# SPDX-License-Identifier: MPL-2.0
"""Exercise the SignPath approval API helper without credentials."""

import copy
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request
import zipfile

import signpath

REQUEST = "0f9f2a5c-4d2e-4a1b-9c3f-123456789abc"
SHA = "a" * 40
RUN = "50690580109"

INFO = {
    "signingRequestId": REQUEST,
    "projectSlug": "Floorp",
    "signingPolicySlug": "release-signing",
    "artifactConfigurationSlug": "daylight-core-signing",
    "status": "WaitingForApproval",
    "workflowStatus": "WaitingForApproval",
    "isFinalStatus": False,
    "unsignedArtifactLink": "https://app.signpath.io/unsigned",
    "webLink": "https://app.signpath.io/Web/SigningRequest/" + REQUEST,
    "origin": {
        "repositoryData": {
            "url": "https://github.com/Floorp-Projects/Floorp",
            "branchName": "main",
            "commitId": SHA,
        },
        "buildData": {
            "url": f"https://github.com/Floorp-Projects/Floorp/actions/runs/{RUN}"
        },
    },
}

ARTIFACT = {
    "id": 17202186948,
    "name": "daylight-windows-core",
    "expired": False,
    "workflow_run": {"id": int(RUN), "head_sha": SHA},
}


def state(status, workflow, final):
    return {
        "signingRequestId": REQUEST,
        "status": status,
        "workflowStatus": workflow,
        "isFinalStatus": final,
    }


class Reply:
    def __init__(self, status, body=b""):
        self.status = status
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, size=-1):
        if size is None or size < 0:
            data, self.body = self.body, b""
            return data
        data, self.body = self.body[:size], self.body[size:]
        return data


class Validation(unittest.TestCase):
    def test_identity(self):
        self.assertEqual(signpath.uuid_value(REQUEST), REQUEST)
        for value in ("", "not-a-uuid", REQUEST.upper(), "../" + REQUEST):
            with self.subTest(value=value):
                self.assertRaises(ValueError, signpath.uuid_value, value)

    def test_request_matches_configuration_and_origin(self):
        signpath.verify_request(copy.deepcopy(INFO), REQUEST, "daylight-core-signing", SHA)
        for change in (
            dict(signingRequestId="1" * 36),
            dict(projectSlug="Other"),
            dict(signingPolicySlug="test-signing"),
            dict(artifactConfigurationSlug="daylight-stub-signing"),
            dict(origin=None),
            dict(origin=dict(repositoryData=None, buildData={})),
            dict(origin={"repositoryData": {"url": "https://github.com/Other/Repo", "branchName": "main", "commitId": SHA}}),
            dict(origin={"repositoryData": {"url": "https://github.com/Floorp-Projects/Floorp", "branchName": "beta", "commitId": SHA}}),
            dict(origin={"repositoryData": {"url": "https://github.com/Floorp-Projects/Floorp", "branchName": "main", "commitId": "b" * 40}}),
        ):
            info = copy.deepcopy(INFO)
            for key, value in change.items():
                if key == "origin" and isinstance(value, dict) and "repositoryData" not in value:
                    info["origin"].update(value)
                else:
                    info[key] = value
            with self.subTest(change=change):
                self.assertRaises(
                    ValueError, signpath.verify_request, info, REQUEST, "daylight-core-signing", SHA
                )
        for suffix in ("/", ".git"):
            info = copy.deepcopy(INFO)
            info["origin"]["repositoryData"]["url"] += suffix
            signpath.verify_request(info, REQUEST, "daylight-core-signing", SHA)

    def test_request_matches_run_and_artifact(self):
        run_url = f"https://github.com/Floorp-Projects/Floorp/actions/runs/{RUN}"
        with patch.dict(os.environ, GITHUB_RUN_ID=RUN, GH_TOKEN="gh"):
            signpath.verify_build(copy.deepcopy(INFO))
            for change in (
                dict(origin={"repositoryData": INFO["origin"]["repositoryData"], "buildData": {}}),
                dict(origin={"repositoryData": INFO["origin"]["repositoryData"],
                             "buildData": {"url": "https://github.com/Floorp-Projects/Floorp/actions/runs/1"}}),
                dict(origin={"repositoryData": INFO["origin"]["repositoryData"],
                             "buildData": {"url": run_url + "0"}}),
            ):
                info = copy.deepcopy(INFO)
                info.update(change)
                with self.subTest(change=change):
                    self.assertRaises(ValueError, signpath.verify_build, info)
            job = copy.deepcopy(INFO)
            job["origin"]["buildData"]["url"] = run_url + "/job/123"
            signpath.verify_build(job)
            with patch.object(signpath, "get_artifact", return_value=copy.deepcopy(ARTIFACT)):
                signpath.verify_artifact("17202186948", "daylight-core-signing", SHA, "gh")
            installer = copy.deepcopy(ARTIFACT)
            installer["name"] = "daylight-windows-installer"
            with patch.object(signpath, "get_artifact", return_value=installer):
                signpath.verify_artifact("17202186948", "daylight-stub-signing", SHA, "gh")
            for change in (
                dict(id=1), dict(name="daylight-windows-installer"), dict(expired=True),
                dict(workflow_run={"id": 1, "head_sha": SHA}),
                dict(workflow_run={"id": int(RUN), "head_sha": "b" * 40}),
                dict(workflow_run=None),
            ):
                artifact = copy.deepcopy(ARTIFACT)
                artifact.update(change)
                with self.subTest(artifact=change), patch.object(
                    signpath, "get_artifact", return_value=artifact
                ):
                    self.assertRaises(
                        ValueError, signpath.verify_artifact, "17202186948",
                        "daylight-core-signing", SHA, "gh"
                    )


class Inspect(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_summary_for_reviewers(self):
        summary = self.root / "summary.md"
        with patch.dict(os.environ, GITHUB_RUN_ID=RUN, GH_TOKEN="gh"), patch.object(
            signpath, "get_request", return_value=copy.deepcopy(INFO)
        ), patch.object(signpath, "get_artifact", return_value=copy.deepcopy(ARTIFACT)), patch(
            "sys.stdout", new_callable=io.StringIO
        ) as out:
            signpath.inspect(REQUEST, "daylight-core-signing", "17202186948", "ci", SHA, summary)
        text = summary.read_text()
        for value in (REQUEST, INFO["webLink"], "daylight-core-signing", SHA,
                      "17202186948", RUN, "https://github.com/Floorp-Projects/Floorp"):
            self.assertIn(value, text)
        self.assertIn("WaitingForApproval", text)
        self.assertIn(REQUEST, out.getvalue())

    def test_rejects_failed_or_incomplete_requests(self):
        for change in (dict(status="Failed"), dict(unsignedArtifactLink=None)):
            info = copy.deepcopy(INFO)
            info.update(change)
            with self.subTest(change=change), patch.dict(
                os.environ, GITHUB_RUN_ID=RUN, GH_TOKEN="gh"
            ), patch.object(signpath, "get_request", return_value=info), patch.object(
                signpath, "get_artifact", return_value=copy.deepcopy(ARTIFACT)
            ):
                self.assertRaises(
                    ValueError, signpath.inspect, REQUEST, "daylight-core-signing", "17202186948", "ci", SHA, None
                )

    def test_rejects_request_from_another_run(self):
        info = copy.deepcopy(INFO)
        info["origin"]["buildData"]["url"] = "https://github.com/Floorp-Projects/Floorp/actions/runs/1"
        with patch.dict(os.environ, GITHUB_RUN_ID=RUN, GH_TOKEN="gh"), patch.object(
            signpath, "get_request", return_value=info
        ), patch.object(signpath, "get_artifact", return_value=copy.deepcopy(ARTIFACT)):
            self.assertRaises(
                ValueError, signpath.inspect, REQUEST, "daylight-core-signing", "17202186948", "ci", SHA, None
            )


class Approval(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(signpath, "time")
        self.time = patcher.start()
        self.addCleanup(patcher.stop)
        self.time.sleep.return_value = None
        self.time.monotonic.return_value = 0
        env = patch.dict(os.environ, GITHUB_RUN_ID=RUN, GH_TOKEN="gh")
        env.start()
        self.addCleanup(env.stop)
        artifact = patch.object(signpath, "get_artifact", return_value=copy.deepcopy(ARTIFACT))
        artifact.start()
        self.addCleanup(artifact.stop)

    def call(self, statuses, info=None):
        info = copy.deepcopy(INFO) if info is None else info
        with patch.object(signpath, "get_request", return_value=info), patch.object(
            signpath, "get_status", side_effect=statuses
        ) as status, patch.object(signpath, "approve_request") as approve:
            signpath.approve(REQUEST, "daylight-core-signing", "17202186948", "approver", "ci", SHA)
        return status, approve

    def test_waits_then_approves_and_waits_for_signing(self):
        status, approve = self.call([
            state("InProgress", "Processing", False),
            state("WaitingForApproval", "WaitingForApproval", False),
            state("InProgress", "Processing", False),
            state("Completed", "Completed", True),
        ])
        self.assertEqual(approve.call_count, 1)
        approve.assert_called_once_with(REQUEST, "approver")
        self.assertEqual(status.call_count, 4)
        for call in status.call_args_list:
            self.assertEqual(call.args, (REQUEST, "ci"))
        self.assertEqual(self.time.sleep.call_count, 2)

    def test_completed_request_is_not_approved_again(self):
        info = copy.deepcopy(INFO)
        info.update(status="Completed", workflowStatus="Completed", isFinalStatus=True)
        status, approve = self.call([], info=info)
        approve.assert_not_called()
        status.assert_not_called()

    def test_final_failure_is_rejected(self):
        with patch.object(signpath, "get_request", return_value=copy.deepcopy(INFO)), patch.object(
            signpath, "get_status", side_effect=[
                state("WaitingForApproval", "WaitingForApproval", False),
                state("Denied", "Denied", True),
            ]
        ) as status, patch.object(signpath, "approve_request") as approve:
            self.assertRaisesRegex(
                signpath.SignPathError, "Denied", signpath.approve,
                REQUEST, "daylight-core-signing", "17202186948", "approver", "ci", SHA,
            )
        approve.assert_called_once_with(REQUEST, "approver")
        self.assertEqual(status.call_count, 2)
        with patch.object(signpath, "get_request", return_value=copy.deepcopy(INFO)), patch.object(
            signpath, "get_status", return_value=state("Failed", "ProcessingFailed", True)
        ), patch.object(signpath, "approve_request") as approve:
            self.assertRaisesRegex(
                signpath.SignPathError, "Failed", signpath.approve,
                REQUEST, "daylight-core-signing", "17202186948", "approver", "ci", SHA,
            )
        approve.assert_not_called()

    def test_ready_timeout_does_not_approve(self):
        with patch.object(signpath, "READY_TIMEOUT", 10), patch.object(
            signpath, "get_request", return_value=copy.deepcopy(INFO)
        ), patch.object(signpath, "get_status", return_value=state("InProgress", "Processing", False)), patch.object(
            signpath, "approve_request"
        ) as approve:
            self.time.monotonic.side_effect = [0, 11]
            self.assertRaises(signpath.SignPathError, signpath.approve, REQUEST,
                              "daylight-core-signing", "17202186948", "approver", "ci", SHA)
        approve.assert_not_called()

    def test_signing_timeout(self):
        with patch.object(signpath, "SIGN_TIMEOUT", 10), patch.object(
            signpath, "get_request", return_value=copy.deepcopy(INFO)
        ), patch.object(signpath, "get_status", side_effect=[
            state("WaitingForApproval", "WaitingForApproval", False),
            state("InProgress", "Processing", False),
        ]), patch.object(signpath, "approve_request") as approve:
            self.time.monotonic.side_effect = [0, 0, 11]
            self.assertRaises(signpath.SignPathError, signpath.approve, REQUEST,
                              "daylight-core-signing", "17202186948", "approver", "ci", SHA)
        approve.assert_called_once_with(REQUEST, "approver")

    def test_wrong_request_or_missing_token_is_rejected(self):
        with patch.object(signpath, "get_request", return_value=copy.deepcopy(INFO)), patch.object(
            signpath, "approve_request"
        ) as approve:
            self.assertRaises(ValueError, signpath.approve, REQUEST, "daylight-stub-signing",
                              "17202186948", "approver", "ci", SHA)
            self.assertRaises(ValueError, signpath.approve, REQUEST, "daylight-core-signing",
                              "17202186948", "", "ci", SHA)
            self.assertRaises(ValueError, signpath.approve, REQUEST, "daylight-core-signing",
                              "17202186948", "approver", "", SHA)
        approve.assert_not_called()

    def test_wrong_run_or_artifact_is_not_approved(self):
        info = copy.deepcopy(INFO)
        info["origin"]["buildData"]["url"] = "https://github.com/Floorp-Projects/Floorp/actions/runs/1"
        with patch.object(signpath, "get_request", return_value=info), patch.object(
            signpath, "approve_request"
        ) as approve:
            self.assertRaises(ValueError, signpath.approve, REQUEST, "daylight-core-signing",
                              "17202186948", "approver", "ci", SHA)
        approve.assert_not_called()
        artifact = copy.deepcopy(ARTIFACT)
        artifact["workflow_run"]["id"] = 1
        with patch.object(signpath, "get_request", return_value=copy.deepcopy(INFO)), patch.object(
            signpath, "get_artifact", return_value=artifact
        ), patch.object(signpath, "approve_request") as approve:
            self.assertRaises(ValueError, signpath.approve, REQUEST, "daylight-core-signing",
                              "17202186948", "approver", "ci", SHA)
        approve.assert_not_called()


class Http(unittest.TestCase):
    def test_approve_posts_bearer_token(self):
        with patch.object(signpath._OPENER, "open", return_value=Reply(204)) as opened:
            signpath.approve_request(REQUEST, "approver")
        request = opened.call_args.args[0]
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.full_url, signpath.API + "/" + signpath.ORGANIZATION +
                         "/SigningRequests/" + REQUEST + "/Approve")
        self.assertEqual(request.get_header("Authorization"), "Bearer approver")
        self.assertEqual(opened.call_args.kwargs, {"timeout": 60})

    def test_http_error_includes_status_without_token(self):
        error = urllib.error.HTTPError(
            "https://example.invalid", 403, "Forbidden", {}, io.BytesIO(b'{"detail":"Forbidden"}')
        )
        with patch.object(signpath._OPENER, "open", side_effect=error):
            with self.assertRaisesRegex(signpath.SignPathError, "403.*Forbidden") as caught:
                signpath.approve_request(REQUEST, "approver")
        self.assertNotIn("approver", str(caught.exception))

    def test_redirect_strips_authorization_only_across_origins(self):
        handler = signpath._Redirect()
        request = urllib.request.Request(
            "https://app.signpath.io/Api/v1/example",
            headers={"Authorization": "Bearer secret"},
        )
        cross = handler.redirect_request(
            request, io.BytesIO(), 302, "Found", {}, "https://blob.example/artifact"
        )
        same = handler.redirect_request(
            request, io.BytesIO(), 302, "Found", {}, "https://app.signpath.io/Api/v1/other"
        )
        self.assertNotIn("Authorization", cross.headers)
        self.assertEqual(same.headers["Authorization"], "Bearer secret")


class Download(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    @staticmethod
    def archive(entries):
        blob = io.BytesIO()
        with zipfile.ZipFile(blob, "w") as z:
            for item in entries:
                if isinstance(item, tuple):
                    name, data, mode = item
                    entry = zipfile.ZipInfo(name)
                    entry.external_attr = mode << 16
                    z.writestr(entry, data)
                else:
                    z.writestr(item, b"content")
        return blob.getvalue()

    def test_downloads_extracts_and_requires_expected_files(self):
        data = self.archive([
            ("core/floorp-daylight.exe", b"browser", 0o100755),
            ("core/updater.exe", b"updater", 0o100755),
            "setup.exe",
        ])
        with patch.object(signpath._OPENER, "open", return_value=Reply(200, data)) as opened:
            signpath.download(REQUEST, self.root / "daylight-core",
                              ["setup.exe", "core/floorp-daylight.exe"], "ci")
        target = self.root / "daylight-core"
        self.assertEqual((target / "core/floorp-daylight.exe").read_bytes(), b"browser")
        self.assertEqual((target / "core/floorp-daylight.exe").stat().st_mode & 0o777, 0o755)
        self.assertEqual((target / "setup.exe").read_bytes(), b"content")
        self.assertFalse((self.root / "daylight-core.zip").exists())
        request = opened.call_args.args[0]
        self.assertEqual(request.get_method(), "GET")
        self.assertEqual(request.full_url, signpath.API + "/" + signpath.ORGANIZATION +
                         "/SigningRequests/" + REQUEST + "/SignedArtifact")
        self.assertEqual(request.get_header("Authorization"), "Bearer ci")
        self.assertEqual(opened.call_args.kwargs, {"timeout": 300})

        with patch.object(signpath._OPENER, "open", return_value=Reply(200, data)):
            self.assertRaises(ValueError, signpath.download, REQUEST, self.root / "other",
                              ["missing.exe"], "ci")

    def test_target_must_be_fresh(self):
        target = self.root / "daylight-core"
        target.mkdir()
        with patch.object(signpath._OPENER, "open") as opened:
            self.assertRaises(ValueError, signpath.download, REQUEST, target, ["setup.exe"], "ci")
        opened.assert_not_called()

    def test_rejects_unsafe_or_oversize_archives(self):
        link = zipfile.ZipInfo("alias")
        link.external_attr = 0o120777 << 16
        cases = [
            self.archive([("../outside", b"x", 0o100644)]),
            self.archive([("Core/A.exe", b"x", 0o100644), ("core/a.exe", b"y", 0o100644)]),
            self.archive([link]),
        ]
        for index, data in enumerate(cases):
            with self.subTest(index=index):
                root = self.root / str(index)
                root.mkdir()
                with patch.object(signpath._OPENER, "open", return_value=Reply(200, data)):
                    self.assertRaises(ValueError, signpath.download, REQUEST, root / "out", ["setup.exe"], "ci")
                self.assertFalse((root / "outside").exists())
        root = self.root / "big"
        root.mkdir()
        with patch.object(signpath, "MAX_ARTIFACT_BYTES", 3), patch.object(
            signpath._OPENER, "open", return_value=Reply(200, self.archive(["setup.exe"]))
        ):
            self.assertRaisesRegex(ValueError, "Oversize", signpath.download, REQUEST, root / "out", ["setup.exe"], "ci")


if __name__ == "__main__":
    unittest.main()
