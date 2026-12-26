# SPDX-License-Identifier: MPL-2.0
"""Apply Daylight production inputs only to the pinned disposable Runtime."""

import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

from beta_pin import PIN
from check import PINS, ROUTE, require

REV = "89636e493a61cfabe77203fbedafba3f2c6c5cb0"
TREE = "10f49f5a1182f24827c30f49a8aecf304f9bf543"
PATCHES = Path(__file__).resolve().parents[1] / "patches/floorp-runtime/daylight"
HASHES = {
    "snapshot.patch": "35f183544d6dd82d8e4888c25bcc049028465f6463672ee1732ec627921aca05",
    "daylight-route.patch": "e9a4ed74f1592413fbc49223d51ebe1069626b8c06cc5f02b1f7139a58c9b24a",
    "floorp-daylight-primary.der": PINS[1028],
    "floorp-daylight-secondary.der": PINS[1032],
}


def verify_inputs():
    for name, digest in HASHES.items():
        data = (PATCHES / name).read_bytes()
        require(hashlib.sha256(data).hexdigest() == digest, "Changed input " + name)


def configuration(original):
    lines = original.splitlines()
    for expected in (
        "ac_add_options --enable-update-channel=daylight",
        "export FLOORP_RUNTIME_APP_PROFILE=Floorp-Daylight",
        "ac_add_options --with-branding=browser/branding/floorp-daylight-validation",
        "ac_add_options --enable-unverified-updates",
    ):
        require(lines.count(expected) == 1, "Unexpected Daylight config " + expected)
    lines = [
        line
        for line in lines
        if not line.startswith("ac_add_options --with-branding=")
        and line
        not in (
            "# Disable verified updates",
            "ac_add_options --enable-unverified-updates",
        )
    ]
    forbidden = (
        "--disable-updater",
        "--disable-optimize",
        "--enable-unverified-updates",
        "--enable-artifact-builds",
        "--enable-debug",
        "MAR_CHANNEL_ID",
        "STAGING_MAR",
    )
    for line in lines:
        if not line.lstrip().startswith("#"):
            require(not any(token in line for token in forbidden), "Wrong build flags")
    lines.extend(
        [
            "ac_add_options --with-branding=browser/branding/floorp-daylight-product",
            "ac_add_options --enable-updater",
            "ac_add_options --disable-unverified-updates",
            "export MAR_CHANNEL_ID=floorp-daylight",
            "export ACCEPTED_MAR_CHANNEL_IDS=floorp-daylight",
            "export FLOORP_RUNTIME_SNAPSHOT_MAR=floorp-daylight",
        ]
    )
    return "\n".join(lines) + "\n"


def prepare():
    verify_inputs()
    revision = subprocess.check_output(
        ["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True
    )
    require(revision.splitlines() == [REV, TREE], "Unapproved Runtime")
    config = Path("mozconfig")
    updated = configuration(config.read_text())
    branding = Path("browser/branding/floorp-daylight-validation")
    dest = branding.with_name("floorp-daylight-product")
    require(not dest.exists() and branding.is_dir(), "Use a clean checkout")
    require(
        "URL=https://%NORA_UPDATE_HOST%update.xml"
        in Path("build/application.ini.in").read_text().splitlines(),
        "Missing update URL",
    )
    updater = Path("toolkit/mozapps/update/updater")
    require(not (updater / "floorp-staging-mar.der").exists(), "Trial anchor present")
    for name in HASHES:
        if name.endswith(".patch"):
            subprocess.run(
                ["git", "apply", "--whitespace=error-all", PATCHES / name], check=True
            )
        else:
            shutil.copyfile(PATCHES / name, updater / name)
    module = Path("toolkit/modules/UpdateUtils.sys.mjs")
    require(
        hashlib.sha256(module.read_bytes()).hexdigest() == ROUTE, "Route bytes changed"
    )
    branding.rename(dest)
    config.write_bytes(updated.encode())


def effective(config, platform, arch="x86_64"):
    require(
        arch == "x86_64" or (arch == "aarch64" and platform == "mac"), "Unexpected CPU"
    )
    expected = {
        "MOZ_UPDATE_CHANNEL": "daylight",
        "ACCEPTED_MAR_CHANNEL_IDS": "floorp-daylight",
        "MAR_CHANNEL_ID": "floorp-daylight",
        "FLOORP_RUNTIME_SNAPSHOT_MAR": "floorp-daylight",
        "MOZ_APP_PROFILE": "Floorp-Daylight",
        "MOZ_APP_REMOTINGNAME": "floorp-daylight",
        "MOZ_APP_VERSION_DISPLAY": PIN["display"],
        "TARGET_CPU": arch,
        "OS_TARGET": {"windows": "WINNT", "linux": "Linux", "mac": "Darwin"}[platform],
    }
    for key, value in expected.items():
        require(config.get(key) == value, "Unexpected " + key)
    for key in ("MOZ_UPDATER", "MOZ_VERIFY_MAR_SIGNATURE", "MOZ_OPTIMIZE"):
        require(config.get(key) in (True, "1"), "Required setting missing " + key)
    require(
        not config.get("MOZ_ARTIFACT_BUILDS") and not config.get("MOZ_DEBUG"),
        "Non-product config",
    )


if __name__ == "__main__":
    if sys.argv[1:] == ["prepare"]:
        prepare()
    elif sys.argv[1] == "effective":
        effective(json.loads(Path(sys.argv[2]).read_bytes())["substs"], *sys.argv[3:])
    else:
        raise SystemExit("Expected prepare or effective")
