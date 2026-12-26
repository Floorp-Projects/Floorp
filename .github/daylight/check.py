# SPDX-License-Identifier: MPL-2.0
"""Read-only checks for the Daylight OS signing path."""
import configparser
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile
import zipfile

TEAM = "DV2U35YBHT"
BUNDLE = "app.floorp.FloorpDaylight"
ROUTE = "59d727d0c5a0558bbd882e541ab46b4fcac69fd3d2c5a8752c92d507fac4a891"
PINS = {
    1028: "6202d60fe773ca176f80a6c9a3874b8f6ad9622efa1289ce6a4fff71f9d63b0d",
    1032: "0054523fcc74a48813509f417003b0a7c663ed16a9ce645f193e0446438a128f",
}
REPO = "Floorp-Projects/Floorp"
PLATFORMS = ("windows", "macos")
STABLE_WORKFLOWS = ("package_and_publish_release.yml", "publish_release.yml", "package.yml")
ACTIVE_RUNS = ("in_progress", "queued", "requested", "waiting", "pending")


def require(value, message):
    if not value:
        raise ValueError(message)


def active_workflow(api, workflow):
    query = "exclude_pull_requests=true"
    recent = api(f"workflows/{workflow}/runs?{query}&per_page=100")
    if any(row["status"] != "completed" for row in recent["workflow_runs"]):
        return True
    for status in ACTIVE_RUNS:
        runs = api(f"workflows/{workflow}/runs?{query}&status={status}&per_page=1")
        if runs["workflow_runs"]:
            return True
    return False


def mac_policy(app):
    require(not any(app.rglob("*.provisionprofile")), "Unexpected provisioning profile")
    policy = plistlib.loads(Path(__file__).with_name("firefox.browser.xml").read_bytes())
    allowed = {"com.apple.security." + name for name in (
        "cs.disable-library-validation", "cs.allow-jit", "device.audio-input",
        "device.camera", "device.usb", "personal-information.location", "smartcard",
    )}
    require(set(policy) == allowed and all(v is True for v in policy.values()),
            "Unexpected Daylight browser entitlements")
    return policy


def verify_mac_entitlements(app):
    expected = mac_policy(app)
    for arch in ("arm64", "x86_64"):
        raw = subprocess.check_output([
            "/usr/bin/codesign", "--display", "--arch", arch, "--entitlements", "-", "--xml", app,
        ])
        require(plistlib.loads(raw) == expected, f"Unexpected {arch} browser entitlements")


def candidate():
    # This file comes from the reviewed checkout, never the input ZIP or dispatch.
    pin = json.loads(Path(__file__).with_name("candidate.json").read_bytes())
    require(re.fullmatch("[a-f0-9]{40}", pin["product_commit"]) and
            re.fullmatch("[1-9][0-9]{0,4}", pin["sequence"]) and int(pin["sequence"]) <= 65535 and
            set(pin["inputs"]) == {"windows", "macos", "linux", "linux_tools"},
            "Invalid Daylight candidate")
    entries = pin["inputs"]
    require(len({entry["id"] for entry in entries.values()}) == 4 and
            entries["linux"]["run"] == entries["linux_tools"]["run"] and
            len({entry["run"] for entry in entries.values()}) == 3,
            "Invalid Daylight run set")
    for entry in entries.values():
        require(all(type(entry[k]) is int and entry[k] > 0 for k in ("id", "run")) and
                re.fullmatch("sha256:[a-f0-9]{64}", entry["digest"]), "Invalid artifact pin")
    return pin


def verify_input(target, run, artifact):
    pin = candidate()
    require(run["head_sha"] == pin["product_commit"] and pin["inputs"][target] == {
        "run": run["id"], "id": artifact["id"], "digest": artifact["digest"],
    }, "Unreviewed Daylight build")


def validate_source(run, artifact, platform, digest):
    require(platform in PLATFORMS and re.fullmatch("[0-9a-f]{64}", digest), "Invalid request")
    require(run["repository"]["id"] == run["head_repository"]["id"] == 437505831 and
            run["event"] == "workflow_dispatch" and run["head_branch"] == "main" and
            run["path"] == ".github/workflows/daylight-candidate.yml" and
            run["status"] == "completed" and run["conclusion"] == "success" and
            run["run_attempt"] == 1, "Not a successful Daylight product build")
    require(artifact["workflow_run"]["id"] == run["id"] and
            artifact["workflow_run"]["head_sha"] == run["head_sha"] and
            artifact["name"] == "daylight-" + platform + "-unsigned" and
            artifact["expired"] is False and artifact["digest"] == "sha256:" + digest,
            "Unapproved artifact")


def ini(path):
    data = configparser.ConfigParser(interpolation=None)
    data.read_string(path.read_text(encoding="utf-8-sig"))
    return data


def validate_product(root, platform):
    require(platform in PLATFORMS, "Unsupported target")
    require(not any(p.is_symlink() for p in root.rglob("*")), "Unexpected symlink")
    if platform == "windows":
        app = root / "core"
        for name in ("core/floorp-daylight.exe", "core/updater.exe", "setup.exe"):
            require((root / name).is_file(), "Missing Windows product file")
        require(not (app / "floorp.exe").exists(), "Mixed Windows product")
        require({p.name for p in root.iterdir()} == {"core", "setup.exe"}, "Unexpected installer files")
        updater = app / "updater.exe"
    else:
        require({p.name for p in root.iterdir()} == {"Floorp Daylight.app"}, "Unexpected Mac files")
        contents = root / "Floorp Daylight.app/Contents"
        app = contents / "Resources"
        mac_policy(contents)
        info = plistlib.loads((contents / "Info.plist").read_bytes())
        require(info["CFBundleIdentifier"] == BUNDLE, "Wrong Mac product")
        require(set(info["SMPrivilegedExecutables"]) == {BUNDLE + ".updater", BUNDLE + ".dmgInstallHelper"},
                "Wrong macOS helper IDs")
        updater = contents / "MacOS/updater.app/Contents/MacOS" / (BUNDLE + ".updater")
    config = ini(app / "application.ini")
    require(config["App"]["Profile"] == "Floorp-Daylight" and
            config["App"]["RemotingName"] == "floorp-daylight" and
            config["AppUpdate"]["URL"] == "https://%NORA_UPDATE_HOST%update.xml",
            "Wrong product or update URL")
    if platform == "windows":
        require(ini(app / "update-settings.ini")["Settings"]["ACCEPTED_MAR_CHANNEL_IDS"] ==
                "floorp-daylight", "Wrong MAR channel")
    else:
        framework = updater.parents[1] / "Frameworks/UpdateSettings.framework/UpdateSettings"
        for arch in ("arm64", "x86_64"):
            require(b"\0floorp-daylight\0" in slice_bytes(framework, arch), "Wrong macOS MAR channel")
    module = "modules/UpdateUtils.sys.mjs"
    if (app / "omni.ja").exists():
        require(not (app / module).exists(), "Ambiguous update formatter")
        with zipfile.ZipFile(app / "omni.ja") as omni:
            require(omni.namelist().count(module) == 1 and omni.getinfo(module).file_size < 1_000_000,
                    "Unexpected update module")
            formatter = omni.read(module)
    else:
        formatter = (app / module).read_bytes()
    require(hashlib.sha256(formatter).hexdigest() == ROUTE, "Wrong Daylight update formatter")
    policy = app / "distribution/policies.json"
    if policy.exists():
        policies = json.loads(policy.read_bytes())["policies"]
        require(not any("update" in key.lower() for key in policies), "Unexpected update policy")
    if platform == "windows":
        validate_anchors(updater.read_bytes())
    else:
        for arch in ("arm64", "x86_64"):
            validate_anchors(slice_bytes(updater, arch))


def slice_bytes(path, arch):
    with tempfile.TemporaryDirectory() as tmp:
        output = Path(tmp) / "slice"
        subprocess.run(["/usr/bin/lipo", path, "-thin", arch, "-output", output], check=True)
        return output.read_bytes()


def validate_anchors(binary):
    for size, digest in PINS.items():
        prefix = b"\x30\x82" + (size - 4).to_bytes(2, "big")
        require(any(hashlib.sha256(binary[m.start():m.start()+size]).hexdigest() == digest
                    for m in re.finditer(re.escape(prefix), binary)), "Daylight trust anchor missing")


def unpack(artifact_id, digest, platform):
    target = Path(os.environ["RUNNER_TEMP"]) / "unsigned"
    target.mkdir()
    archive = target.parent / "unsigned.zip"
    require(re.fullmatch("[1-9][0-9]{0,18}", artifact_id), "Bad artifact")
    with archive.open("xb") as stream:
        subprocess.run(["gh", "api", f"repos/{REPO}/actions/artifacts/{artifact_id}/zip"],
                       stdout=stream, stderr=subprocess.DEVNULL, check=True)
    with archive.open("rb") as stream:
        actual = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            actual.update(chunk)
        require(actual.hexdigest() == digest, "Digest mismatch")
    with zipfile.ZipFile(archive) as z:
        seen = set()
        require(sum(f.file_size for f in z.infolist()) < 4_000_000_000, "Oversize artifact")
        for item in z.infolist():
            name = item.filename.rstrip("/")
            require(not set(name.split("/")) & {"", ".", "..", ".git"} and
                    not re.search(r"[\\:\x00-\x1f]", name) and name.casefold() not in seen and
                    (item.external_attr >> 16) & 0o170000 in (0, 0o100000, 0o040000),
                    "Invalid archive entry")
            seen.add(name.casefold())
            path = Path(z.extract(item, target))
            if not item.is_dir() and item.external_attr >> 16 & 0o111:
                path.chmod(0o755)
    validate_product(target, platform)


def fetch(platform, artifact_id, digest):
    require(re.fullmatch("[1-9][0-9]{0,18}", artifact_id), "Invalid artifact ID")

    def api(path):
        return json.loads(subprocess.check_output(["gh", "api", f"repos/{REPO}/actions/{path}"]))

    for workflow in STABLE_WORKFLOWS:
        require(not active_workflow(api, workflow), "A release job is pending. Give Stable priority.")
    artifact = api("artifacts/" + artifact_id)
    run = api("runs/" + str(int(artifact["workflow_run"]["id"])))
    validate_source(run, artifact, platform, digest)
    require(str(artifact["id"]) == artifact_id, "Unexpected artifact ID")
    verify_input(platform, run, artifact)



if __name__ == "__main__":
    if sys.argv[1] == "source":
        fetch(*sys.argv[2:])
    elif sys.argv[1] == "signed-mac":
        verify_mac_entitlements(Path(sys.argv[2]))
    elif sys.argv[1] == "unpack":
        unpack(*sys.argv[2:])
    elif sys.argv[1] == "product":
        validate_product(Path(sys.argv[2]), sys.argv[3])
    else:
        raise SystemExit("Unknown operation")
