# SPDX-License-Identifier: MPL-2.0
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
            "MOZ_APP_VERSION_DISPLAY": "163.0b5",
            "TARGET_CPU": "x86_64",
            "OS_TARGET": "WINNT",
            "MOZ_UPDATER": True,
            "MOZ_VERIFY_MAR_SIGNATURE": True,
            "MOZ_OPTIMIZE": "1",
        }
        native.effective(config, "windows")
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
