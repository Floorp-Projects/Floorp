# SPDX-License-Identifier: MPL-2.0
import datetime
import hashlib
import json
from pathlib import Path
import plistlib
import tempfile
import unittest
from unittest.mock import patch

import check


class Routing(unittest.TestCase):
    def test_source(self):
        run = dict(id=123, repository={"id": 437505831}, head_repository={"id": 437505831},
                   event="workflow_dispatch", head_branch="main", head_sha="a"*40,
                   path=".github/workflows/daylight-candidate.yml",
                   status="completed", conclusion="success", run_attempt=1)
        digest = "c"*64
        artifact = dict(workflow_run=dict(id=123, head_sha="a"*40), expired=False,
                        name="daylight-windows-unsigned", digest="sha256:" + digest)
        check.validate_source(run, artifact, "windows", digest)
        for change in (dict(run_attempt=2), dict(head_repository={"id": 7}),
                       dict(head_branch="beta"), dict(conclusion="cancelled"),
                       dict(path=".github/workflows/package.yml"),
                       dict(path=".github/workflows/daylight-route.yml"), dict(event="pull_request")):
            self.assertRaises(ValueError, check.validate_source, {**run, **change}, artifact, "windows", digest)
        for change in (dict(expired=True), dict(name="stable-windows-unsigned"),
                       dict(digest="sha256:" + "b"*64), dict(workflow_run=dict(id=1))):
            self.assertRaises(ValueError, check.validate_source, run, {**artifact, **change}, "windows", digest)
        for target in ("stable", "macos", "starlight"):
            self.assertRaises(ValueError, check.validate_source, run, artifact, target, digest)

    def test_profile(self):
        ent = plistlib.loads(Path(__file__).with_name("firefox.browser.xml").read_bytes())
        p = dict(Entitlements=ent, TeamIdentifier=["DV2U35YBHT"], ExpirationDate=datetime.datetime(2044, 1, 1))
        check.validate_profile(p)
        for change in (dict(TeamIdentifier=["OTHER"]), dict(ExpirationDate=datetime.datetime(2020, 1, 1)),
                       dict(ProvisionedDevices=["test"])):
            self.assertRaises(ValueError, check.validate_profile, {**p, **change})
        for key, value in [("com.apple.application-identifier", "DV2U35YBHT.app.floorp.Floorp"),
                           ("com.apple.application-identifier", "DV2U35YBHT.*"),
                           ("com.apple.developer.web-browser.public-key-credential", False),
                           ("com.apple.security.get-task-allow", True)]:
            self.assertRaises(ValueError, check.validate_profile, dict(p, Entitlements={**ent, key: value}))

    def test_windows(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            app = root / "core"
            (app / "modules").mkdir(parents=True)
            (root / "setup.exe").touch()
            (app / "floorp-daylight.exe").touch()
            (app / "modules/UpdateUtils.sys.mjs").write_bytes(b"fixture")
            cert = bytes.fromhex("30820001aa")
            (app / "updater.exe").write_bytes(cert)
            (app / "application.ini").write_text(
                "[App]\nProfile=Floorp-Daylight\nRemotingName=floorp-daylight\n"
                "[AppUpdate]\nURL=https://%NORA_UPDATE_HOST%update.xml\n")
            settings = app / "update-settings.ini"
            settings.write_text("[Settings]\nACCEPTED_MAR_CHANNEL_IDS=floorp-daylight\n")
            with patch.object(check, "ROUTE", hashlib.sha256(b"fixture").hexdigest()), patch.object(
                    check, "PINS", {len(cert): hashlib.sha256(cert).hexdigest()}):
                check.validate_product(root, "windows")
                module = app / "modules/UpdateUtils.sys.mjs"
                with check.zipfile.ZipFile(app / "omni.ja", "w") as archive:
                    archive.writestr("modules/UpdateUtils.sys.mjs", module.read_bytes())
                self.assertRaises(ValueError, check.validate_product, root, "windows")
                module.unlink()
                check.validate_product(root, "windows")
                (app / "distribution").mkdir()
                policy = app / "distribution/policies.json"
                policy.write_text(json.dumps({"policies": {"DisableAppUpdate": True}}))
                self.assertRaises(ValueError, check.validate_product, root, "windows")
                policy.unlink()
                (app / "updater.exe").write_bytes(b"trial")
                self.assertRaises(ValueError, check.validate_product, root, "windows")
                (app / "updater.exe").write_bytes(cert)
                for value in ("floorp", "floorp-daylight,floorp", "test-floorp-daylight"):
                    settings.write_text("[Settings]\nACCEPTED_MAR_CHANNEL_IDS=" + value)
                    self.assertRaises(ValueError, check.validate_product, root, "windows")

    def test_disk_image_layout(self):
        script = Path(__file__).with_name("mac.sh").read_text()
        self.assertIn('-srcfolder "$RUNNER_TEMP/unsigned"', script)
        self.assertIn('installed="$mount/Floorp Daylight.app"', script)
        self.assertIn('spctl --assess --type execute "$installed"', script)

    def test_workflow(self):
        file = Path(__file__).resolve().parents[1] / "workflows/daylight-os-signing.yml"
        workflow = file.read_text()
        for text in ("contents: write", "secrets: inherit", "secrets.PAT", "MAR_PRIMARY",
                     "secrets.APPLE_PROVISIONING_PROFILE_BASE64", "publish_release", "package.yml"):
            self.assertNotIn(text, workflow)
        self.assertNotIn("secrets.", workflow.split("  windows:\n")[0])
        submissions = workflow.split("uses: signpath/github-action-submit-signing-request@")[1:]
        self.assertEqual(len(submissions), 2)
        for step, source, slug in zip(submissions, ("core", "installer"),
                                     ("daylight-core-signing", "daylight-stub-signing")):
            fields = [line.strip() for line in step.split("\n      - ", 1)[0].splitlines()]
            self.assertIn("project-slug: Floorp", fields)
            self.assertIn("signing-policy-slug: release-signing", fields)
            self.assertIn("artifact-configuration-slug: " + slug, fields)
            self.assertIn("github-artifact-id: ${{ steps." + source + ".outputs.artifact-id }}", fields)
        for mode in ("windows", "macos"):
            self.assertIn(f"needs.gate.result == 'success' && inputs.mode == '{mode}'", workflow)
