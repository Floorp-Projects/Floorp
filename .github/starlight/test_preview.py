# SPDX-License-Identifier: MPL-2.0
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import preview


class Preview(unittest.TestCase):
    def setUp(self):
        self.stage = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.env = dict(GITHUB_REPOSITORY="Floorp-Projects/Floorp", GITHUB_REPOSITORY_ID="437505831",
                        GITHUB_REF="refs/heads/main", GITHUB_REF_PROTECTED="true", GITHUB_RUN_ATTEMPT="1",
                        GITHUB_WORKFLOW_REF=preview.WORKFLOW, RUNNER_ENVIRONMENT="github-hosted",
                        RUNNER_OS="Linux", RUNNER_ARCH="X64", GITHUB_EVENT_NAME="workflow_dispatch",
                        TARGET="linux", GITHUB_ACTOR_ID="73892113", GITHUB_RUN_NUMBER="7",
                        GITHUB_RUN_ID="987", GITHUB_SHA="a"*40, MOZ_BUILD_DATE="20261222030405",
                        BUILD_ID2="019afa12-3456-7123-8123-0123456789ab", STAGE=str(self.stage))
        self.config = dict(MOZ_UPDATE_CHANNEL="starlight", MOZ_APP_PROFILE="Floorp-Starlight",
                           MOZ_APP_REMOTINGNAME="floorp-starlight", MOZ_APP_VERSION_DISPLAY=preview.PIN["display"],
                           TARGET_CPU="x86_64", OS_TARGET="Linux", MOZ_OPTIMIZE="1")
        self.policy = self.stage / "product/floorp/distribution/policies.json"
        self.policy.parent.mkdir(parents=True)
        self.policy.write_text('{"policies":{"DisableAppUpdate":true}}')
        self.out = self.stage / "out"
        self.out.mkdir()
        self.archive = self.out / preview.PACKAGE
        self.archive.write_bytes(b"fixture")
        self.report = dict(pin=dict(flavor="starlight", train="beta", buildId=self.env["MOZ_BUILD_DATE"],
                                    buildId2=self.env["BUILD_ID2"], geckoVersion=preview.PIN["version"],
                                    displayVersion=preview.PIN["display"]),
                           version=dict(flavor="starlight", geckoVersion=preview.PIN["version"],
                                        snapshotSequence="7", machineVersion="0.1.0-starlight.7"),
                           archive=dict(filename=preview.PACKAGE, size=7,
                                        sha256=hashlib.sha256(b"fixture").hexdigest()))
        (self.stage / "source.json").write_text(json.dumps(preview.identity(self.env)))
        (self.stage / "config.json").write_text(json.dumps(dict(substs=self.config)))
        (self.out / "assembly.json").write_text(json.dumps(self.report))

    def test_protected_dispatch_and_opt_in_only(self):
        preview.admission(self.env)
        preview.admission(dict(self.env, GITHUB_EVENT_NAME="push", ENABLED="true", TARGET=""))
        for key, value in (("GITHUB_EVENT_NAME", "pull_request"), ("GITHUB_EVENT_NAME", "push"),
                           ("TARGET", "check"), ("GITHUB_ACTOR_ID", "10"), ("GITHUB_REF_PROTECTED", "false"),
                           ("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_REPOSITORY_ID", "3"),
                           ("GITHUB_WORKFLOW_REF", "other"), ("GITHUB_REF", "refs/heads/beta"),
                           ("RUNNER_ENVIRONMENT", "self-hosted"), ("RUNNER_OS", "Windows"),
                           ("GITHUB_RUN_NUMBER", "0"), ("GITHUB_RUN_NUMBER", "65536"),
                           ("FLOORP_RUNTIME_STAGING_MAR_CERT", "test")):
            with self.subTest(key=key), self.assertRaises(ValueError):
                preview.admission(dict(self.env, **{key: value}))

    def test_actual_target_settings_required(self):
        preview.effective(self.config)
        for key in self.config:
            with self.subTest(key=key), self.assertRaises(ValueError):
                preview.effective(dict(self.config, **{key: "wrong"}))
        for key in ("MOZ_DEBUG", "MOZ_ARTIFACT_BUILDS", "FLOORP_RUNTIME_SNAPSHOT_MAR"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                preview.effective(dict(self.config, **{key: True}))

    def test_same_job_and_no_promotion(self):
        receipt = preview.verify(self.stage, self.env)
        self.assertIs(receipt["publicationAuthorized"], False)
        self.assertIs(receipt["updateWriterEligible"], False)
        self.assertEqual(receipt["source"]["beta"], preview.PIN)
        for key in ("GITHUB_RUN_NUMBER", "GITHUB_RUN_ID", "GITHUB_SHA", "MOZ_BUILD_DATE", "BUILD_ID2"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                preview.verify(self.stage, dict(self.env, **{key: "changed"}))

    def test_mixed_products_and_stale_archives_stop(self):
        for section in self.report:
            for key in self.report[section]:
                row = dict(self.report)
                row[section] = dict(row[section], **{key: "wrong"})
                (self.out / "assembly.json").write_text(json.dumps(row))
                with self.subTest(key=key), self.assertRaises(ValueError):
                    preview.verify(self.stage, self.env)
        (self.out / "assembly.json").write_text(json.dumps(self.report))
        self.archive.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "output changed"):
            preview.verify(self.stage, self.env)
        self.archive.write_bytes(b"fixture")
        self.policy.write_text('{"policies":{"DisableAppUpdate":false}}')
        with self.assertRaisesRegex(ValueError, "disabled"):
            preview.verify(self.stage, self.env)

    def test_runner_phases_use_shared_composition_and_refuse_overwrite(self):
        def git(root, *args):
            if root == preview.ROOT:
                return self.env["GITHUB_SHA"]
            return preview.beta.REV if args[-1] == "HEAD" else preview.beta.TREE
        (self.stage / "source.json").unlink()
        with patch.dict(preview.os.environ, self.env, clear=True), patch("preview.beta.git", side_effect=git), \
                patch("preview.beta.apply") as apply, patch("builtins.print"):
            preview.main("prepare")
            apply.assert_called_once_with(preview.ROOT / "runtime")
            preview.main("config")
            preview.main("verify")
            self.assertFalse(preview.read(self.stage / "preview.json")["publicationAuthorized"])
            with self.assertRaises(FileExistsError):
                preview.main("verify")

    def test_workflow_cannot_publish_or_retain_preview(self):
        workflow = (preview.ROOT / ".github/workflows/starlight-candidate.yml").read_text()
        self.assertIn("ref: " + preview.beta.REV, workflow)
        self.assertIn("paths: [.github/daylight/beta.json]", workflow)
        self.assertEqual(workflow.count("persist-credentials: false"), 3)
        self.assertIn("vars.STARLIGHT_CANDIDATE_ENABLED == 'true'", workflow)
        self.assertIn("contents: read", workflow)
        for token in ("upload-artifact", "secrets.", ": write", "pull_request_target", "environment:"):
            self.assertNotIn(token, workflow)
