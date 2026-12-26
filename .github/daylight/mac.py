# SPDX-License-Identifier: MPL-2.0
"""Sign from inside out without launching or importing anything from the bundle."""
import os
from pathlib import Path
import plistlib
import subprocess
import sys

from check import BUNDLE, TEAM, require

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parents[1] / "tools"))
import validate_macos_helper_trust as trust

trust.UPDATER = BUNDLE + ".updater"
trust.DMG_HELPER = BUNDLE + ".dmgInstallHelper"


def sign(app, identity, keychain):
    require(trust.PRODUCTION_TEAM == TEAM, "Unexpected signing team")
    main = app / "Contents/MacOS"
    bundles = [p for p in app.rglob("*.app") if p.is_dir()]
    bundles.sort(key=lambda p: len(p.parts), reverse=True)
    binaries = {}
    for bundle in [*bundles, app]:
        info = plistlib.loads((bundle / "Contents/Info.plist").read_bytes())
        name = info["CFBundleExecutable"]
        require(name and Path(name).name == name, "Invalid executable name")
        binaries[bundle / "Contents/MacOS" / name] = bundle
    require(trust.architectures(main / plistlib.loads(
        (app / "Contents/Info.plist").read_bytes())["CFBundleExecutable"]) ==
        {"x86_64", "arm64"}, "Universal app required")

    def seal(path, entitlement=None, identifier=None):
        cmd = ["/usr/bin/codesign", "--force", "--sign", identity, "--keychain", keychain,
               "--options", "runtime", "--timestamp"]
        if entitlement:
            cmd.extend(["--entitlements", ROOT / (entitlement + ".xml")])
        if identifier:
            cmd.extend(["--identifier", identifier])
        subprocess.run([*cmd, path], check=True)

    for path in sorted(app.rglob("*")):
        if not path.is_file() or path in binaries:
            continue
        with path.open("rb") as stream:
            magic = stream.read(4).hex()
        if magic in ("cafebabe", "cafebabf", "cffaedfe", "feedfacf"):
            path.chmod(0o755)
            identifier = path.name if path.name in (trust.UPDATER, trust.DMG_HELPER) else None
            seal(path, identifier=identifier)
    for framework in sorted(app.rglob("*.framework"), key=lambda p: len(p.parts), reverse=True):
        seal(framework)
    for path in binaries:
        path.chmod(0o755)
    for bundle in bundles:
        ent = bundle.stem if bundle.stem in (
            "plugin-container", "media-plugin-helper", "security-module-helper") else None
        seal(bundle, ent)
    seal(app, "firefox.browser")
    trust.validate(app, BUNDLE)
    subprocess.run(["codesign", "--verify", "--deep", "--strict", "--all-architectures", app],
                   check=True)


if __name__ == "__main__":
    sign(Path(os.environ["RUNNER_TEMP"]) / "unsigned/Floorp Daylight.app", *sys.argv[1:])
