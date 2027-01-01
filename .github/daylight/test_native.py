# SPDX-License-Identifier: MPL-2.0
import subprocess
import unittest
from pathlib import Path

import native


class Native(unittest.TestCase):
    def test_inputs(self):
        native.verify_inputs()

    def test_configuration(self):
        base = """ac_add_options --enable-update-channel=daylight
export FLOORP_RUNTIME_APP_PROFILE=Floorp-Daylight
ac_add_options --with-branding=browser/branding/floorp-daylight-validation
ac_add_options --enable-unverified-updates
"""
        result = native.configuration(base)
        self.assertIn("--disable-unverified-updates", result)
        self.assertNotIn("--enable-unverified-updates", result)
        self.assertIn("export ACCEPTED_MAR_CHANNEL_IDS=floorp-daylight\n", result)
        for bad in [
            base.replace("daylight", "release"),
            base + base,
            base + "ac_add_options --disable-optimize",
            base + "export MAR_CHANNEL_ID=test-floorp-daylight",
        ]:
            self.assertRaises(ValueError, native.configuration, bad)

    def test_effective(self):
        config = {
            "MOZ_UPDATE_CHANNEL": "daylight",
            "ACCEPTED_MAR_CHANNEL_IDS": "floorp-daylight",
            "MAR_CHANNEL_ID": "floorp-daylight",
            "FLOORP_RUNTIME_SNAPSHOT_MAR": "floorp-daylight",
            "MOZ_APP_PROFILE": "Floorp-Daylight",
            "MOZ_APP_REMOTINGNAME": "floorp-daylight",
            "MOZ_APP_VERSION_DISPLAY": native.PIN["display"],
            "TARGET_CPU": "x86_64",
            "OS_TARGET": "WINNT",
            "MOZ_UPDATER": True,
            "MOZ_VERIFY_MAR_SIGNATURE": True,
            "MOZ_OPTIMIZE": "1",
        }
        native.effective(config, "windows")
        intel = dict(config, OS_TARGET="Darwin")
        arm = dict(intel, TARGET_CPU="aarch64")
        native.effective(intel, "mac", "x86_64")
        native.effective(arm, "mac", "aarch64")
        self.assertRaises(ValueError, native.effective, intel, "mac", "aarch64")
        self.assertRaises(ValueError, native.effective, arm, "mac", "x86_64")
        self.assertRaises(
            ValueError,
            native.effective,
            dict(arm, MOZ_OPTIMIZE=False),
            "mac",
            "aarch64",
        )
        for key in config:
            self.assertRaises(
                ValueError, native.effective, dict(config, **{key: None}), "windows"
            )
        self.assertRaises(
            ValueError, native.effective, dict(config, MOZ_DEBUG=True), "windows"
        )
        self.assertRaises(
            ValueError,
            native.effective,
            dict(config, MOZ_ARTIFACT_BUILDS=True),
            "windows",
        )

    def test_read_only(self):
        workflow = (
            Path(__file__).resolve().parents[1] / "workflows/daylight-candidate.yml"
        )
        text = workflow.read_text()
        self.assertIn(native.REV, text)
        for forbidden in (
            "secrets.",
            "secrets:",
            "contents: write",
            "package.yml",
            "publish_release",
        ):
            self.assertNotIn(forbidden, text)
        self.assertIn("if: inputs.retain", text)
        self.assertIn("default: false", text)

    def test_mac_pair(self):
        folder = Path(__file__).resolve().parent
        script = (folder / "universal.sh").read_text()
        workflow = (folder.parent / "workflows/daylight-candidate.yml").read_text()
        for arch in ("x86_64", "aarch64"):
            self.assertIn("name: daylight-slice-" + arch, workflow)
        self.assertIn(
            "needs.mac-build.result == 'success' && github.run_attempt == 1 && inputs.target == 'macos' && inputs.retain",
            workflow,
        )
        self.assertEqual(
            workflow.count("MOZ_BUILD_DATE: ${{ needs.prepare.outputs.build_id }}"), 2
        )
        for option in (
            "--disable-optimize",
            "STAGING_MAR_CERT",
            "test-floorp",
            "--disable-updater",
        ):
            self.assertNotIn(option, script)
    def test_universal_assembly(self):
        support = Path(__file__).resolve().parent
        subprocess.run(
            ["bash", support / "test_universal.sh"],
            cwd=support.parents[1],
            check=True,
            stdout=subprocess.DEVNULL,
        )

    def test_cleanup_order(self):
        script = Path(__file__).with_name("build.sh").read_text()
        self.assertLess(script.index("inject.sh"), script.index("createprecomplete.py"))
        self.assertLess(script.index("createprecomplete.py"), script.index("check.py"))
        for filename in [
            "browser/buildid2",
            "noraneko-candidate/noraneko.manifest",
            "channel-prefs.js",
            "update-settings.ini",
        ]:
            self.assertIn(filename, script)
