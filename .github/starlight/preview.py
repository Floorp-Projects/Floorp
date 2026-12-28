# SPDX-License-Identifier: MPL-2.0
"""Single-job Linux preview only. No credentials, handoff or update writer."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / ".github/daylight"))
import beta
from beta_pin import PIN, unique_object
from check import require

PACKAGE = "floorp-starlight-linux-x86_64-private.tar.xz"
WORKFLOW = "Floorp-Projects/Floorp/.github/workflows/starlight-candidate.yml@refs/heads/main"


def read(path):
    return json.loads(path.read_bytes(), object_pairs_hook=unique_object)


def admission(env):
    expected = dict(GITHUB_REPOSITORY="Floorp-Projects/Floorp", GITHUB_REPOSITORY_ID="437505831",
                    GITHUB_REF="refs/heads/main", GITHUB_REF_PROTECTED="true", GITHUB_RUN_ATTEMPT="1",
                    GITHUB_WORKFLOW_REF=WORKFLOW, RUNNER_ENVIRONMENT="github-hosted",
                    RUNNER_OS="Linux", RUNNER_ARCH="X64")
    require(all(env.get(k) == v for k, v in expected.items()), "Unexpected preview context")
    manual = (env.get("GITHUB_EVENT_NAME") == "workflow_dispatch" and env.get("TARGET") == "linux"
              and env.get("GITHUB_ACTOR_ID") in {"73892113", "50088655", "56744841"})
    automatic = env.get("GITHUB_EVENT_NAME") == "push" and env.get("ENABLED") == "true"
    require(manual or automatic, "Unapproved preview trigger")
    seq = env["GITHUB_RUN_NUMBER"]
    require(re.fullmatch("[1-9][0-9]{0,4}", seq) and int(seq) <= 65535, "Invalid preview sequence")
    require(re.fullmatch("[1-9][0-9]*", env["GITHUB_RUN_ID"]) and
            beta.HEX40.fullmatch(env["GITHUB_SHA"]), "Invalid preview identity")
    require(not env.get("FLOORP_RUNTIME_STAGING_MAR_CERT"), "Unexpected test trust settings")


def effective(config):
    expected = dict(MOZ_UPDATE_CHANNEL="starlight", MOZ_APP_PROFILE="Floorp-Starlight",
                    MOZ_APP_REMOTINGNAME="floorp-starlight", MOZ_APP_VERSION_DISPLAY=PIN["display"],
                    TARGET_CPU="x86_64", OS_TARGET="Linux")
    require(all(config.get(k) == v for k, v in expected.items()), "Wrong compiled Starlight identity")
    require(config.get("MOZ_OPTIMIZE") in (True, "1") and not config.get("MOZ_DEBUG")
            and not config.get("MOZ_ARTIFACT_BUILDS") and not config.get("FLOORP_RUNTIME_SNAPSHOT_MAR"),
            "Unexpected preview build settings")


def identity(env):
    return dict(floorpSha=env["GITHUB_SHA"], runtimeSha=beta.REV, beta=PIN,
                runId=env["GITHUB_RUN_ID"], attempt=1, sequence=env["GITHUB_RUN_NUMBER"],
                buildId=env["MOZ_BUILD_DATE"], workflow=WORKFLOW)


def verify(stage, env):
    source = identity(env)
    require(read(stage / "source.json") == source, "Preview inputs changed")
    effective(read(stage / "config.json")["substs"])
    out = stage / "out"
    report = read(out / "assembly.json")
    pin = dict(flavor="starlight", train="beta", buildId=source["buildId"], buildId2=env["BUILD_ID2"],
               geckoVersion=PIN["version"], displayVersion=PIN["display"])
    require(report["pin"] == pin, "Wrong application identity")
    version = report["version"]
    require(version["flavor"] == "starlight" and version["geckoVersion"] == PIN["version"]
            and version["snapshotSequence"] == source["sequence"]
            and version["machineVersion"] == "0.1.0-starlight." + source["sequence"],
            "Wrong Starlight version")
    policies = stage / "product/floorp/distribution/policies.json"
    require(read(policies) == {"policies": {"DisableAppUpdate": True}}, "Updates must stay disabled")
    archive = out / PACKAGE
    require(archive.is_file() and not archive.is_symlink() and archive.stat().st_size > 0,
            "Missing preview archive")
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    require(report["archive"] == dict(filename=PACKAGE, size=archive.stat().st_size, sha256=digest),
            "Preview output changed")
    return dict(schema="starlight-beta-preview-v1", qualification="private-linux-raw-unsigned",
                publicationAuthorized=False, updateWriterEligible=False, target="linux-x86_64",
                source=source, buildId2=pin["buildId2"], machineVersion=version["machineVersion"],
                archive=report["archive"])


def main(command):
    env = os.environ
    admission(env)
    stage = Path(env["STAGE"])
    runtime = ROOT / "runtime"
    require(beta.git(ROOT, "rev-parse", "HEAD") == env["GITHUB_SHA"], "Wrong Floorp checkout")
    require(beta.git(runtime, "rev-parse", "HEAD") == beta.REV and
            beta.git(runtime, "rev-parse", "HEAD^{tree}") == beta.TREE, "Wrong Runtime checkout")
    if command == "prepare":
        beta.apply(runtime)
        with (stage / "source.json").open("x") as stream:
            json.dump(identity(env), stream)
    elif command == "config":
        effective(read(stage / "config.json")["substs"])
    elif command == "verify":
        result = verify(stage, env)
        with (stage / "preview.json").open("x") as stream:
            json.dump(result, stream)
        # The runner is disposable. Keep only this non-authorizing summary.
        print(json.dumps(result, sort_keys=True))
    else:
        raise ValueError("Unknown preview step")


if __name__ == "__main__":
    main(sys.argv[1])
