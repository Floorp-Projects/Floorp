# SPDX-License-Identifier: MPL-2.0
"""No production authority. Run one signed #3370 preflight phase on hosted guests."""
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from cases import require
import contract
from contract import canonical, digest, read_json
import design_schema
import device_delivery
import pr_build
import transport

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
WORK = ROOT / "_dist/agentic-qa"
REPORT = WORK / "report"
BRANCH = "refs/heads/qa/probe-response-diagnostic"
KEY = b"""-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA7qJrHK248VcmrnMQ9dvbFnvaDp1wgx+shR7mjORJ9Y0=
-----END PUBLIC KEY-----
"""
PATHS = ("tools/agentic_qa", "tools/app-shim/test-runtime.py", "tools/workspace-restart-development/session.py",
         pr_build.WORKFLOW, pr_build.PRODUCT, pr_build.PACKAGE)
STAGING = {"tools/agentic_qa/e2e_" + suffix for suffix in (
    "product.py", "source.json", "plan.json", "plan.sig", "follow.json",
)}


def git(root, *args):
    return subprocess.check_output(["git", *args], cwd=root, timeout=30)


def manifest(root, revision):
    # Compare Git blobs and modes, independent of the local checkout's line endings.
    records = git(root, "ls-tree", "-rz", revision, "--", *PATHS).decode().split("\0")
    files = {}
    for row in filter(None, records):
        metadata, name = row.split("\t", 1)
        if name not in STAGING:
            require(re.fullmatch("100(644|755) blob [a-f0-9]{40}", metadata), "Unexpected source entry")
            files[name] = metadata
    require(all(path in files for path in PATHS[1:]) and "tools/agentic_qa/controller.py" in files,
            "Incomplete preflight checkout")
    return dict(revision=revision, files=files)


def pin(root):
    revision = git(root, "rev-parse", "HEAD").decode().strip()
    require(not git(root, "status", "--porcelain", "--", *PATHS), "Commit trusted QA changes before pinning")
    (HERE / "e2e_source.json").write_bytes(canonical(manifest(root, revision)))
    print("Pinned QA revision", revision)


def signed():
    file = HERE / "e2e_plan.json"
    signature = HERE / "e2e_plan.sig"
    envelope = read_json(file, contract.PLAN_LIMIT + 1024)
    require(file.read_bytes() == canonical(envelope) and signature.is_file()
            and not signature.is_symlink() and signature.stat().st_size == 64, "Invalid staging payload")
    with tempfile.TemporaryDirectory() as tmp:
        pub = Path(tmp) / "staging.pub"
        pub.write_bytes(KEY)
        result = subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", str(pub),
                                 "-sigfile", str(signature), "-in", str(file)], timeout=10,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        require(result.returncode == 0, "Invalid staging signature")
    require(set(envelope) == {"purpose", "phase", "revision", "plan"}
            and envelope["purpose"] == "floorp-preflight-v1" and envelope["phase"] in ("probe", "full")
            and re.fullmatch("[0-9a-f]{40}", envelope["revision"]), "Invalid staging scope")
    source = read_json(HERE / "e2e_source.json")
    require(source == dict(manifest(ROOT, "HEAD"), revision=envelope["revision"])
            and not git(ROOT, "status", "--porcelain", "--", *PATHS), "QA source changed")
    return envelope


def rebind(envelope, run, attempt):
    import preflight_evidence
    original = envelope["plan"]
    contract.check_plan(original, digest(original), 1, 1)
    require(original["mode"] == "pr" and original["pr"] == 3370
            and (envelope["phase"] == "full") == ("feedback" in original), "Unexpected preflight plan")
    initial = dict(original)
    feedback = initial.pop("feedback", None)
    preflight_evidence._plan(initial, 1, 1)
    target, = initial["probe"]["targets"]
    require(target in original["candidates"], "Invalid probe target")
    if envelope["phase"] == "full":
        # The offline controller independently checks the earlier probe run
        # before signing. Preserve its original digest, receipts and observations.
        require(re.fullmatch("[a-f0-9]{64}", feedback["initial"]) and set(feedback["receipts"]) == {target}
                and feedback["trigger"] in [i["label"] for i in feedback["images"]], "Invalid probe reference")
        action = feedback["action"]
        design_schema.validate_steps(action["steps"])
        expected = design_schema.compile_case(dict(id="follow-up", targets=[target], steps=action["steps"],
                                              path="observations", line=action["origin"], rationale=action["purpose"]))
        expected["key"] = "explore.follow-up"
        require(canonical(action) == canonical(expected) and re.fullmatch("[a-f0-9]{64}", action["origin"]),
                "Changed follow-up")
    plan = dict(original, run=run, attempt=attempt)
    contract.check_plan(plan, digest(plan), run, attempt)
    return plan


def current(plan):
    builds, pr, binding = pr_build.resolve_for_base(3370, plan["source_run"], plan["base"])
    require(pr["head"]["sha"] == plan["head"] and pr["user"]["id"] == plan["pr_author"]
            and binding == plan["merge_binding"] and canonical(builds) == canonical(plan["candidates"])
            and pr_build.current_main() == plan["base"], "Candidate, author, base or PR head changed")


def verify(plan, sha):
    require(digest(plan) == os.environ["QA_PLAN_SHA"]
            and (REPORT / "plan.json").read_bytes() == canonical(plan), "Changed execution plan")
    # Artifact transport normally expects workflow_run on main. Only the
    # hosting commit differs for this push. All result bindings use the
    # complete original PR base, head and run-specific frozen plan below.
    host = dict(plan, base=sha)
    roots, receipts = transport.fetch_results(host, WORK / "results")
    devices = device_delivery.collect(plan, roots)
    summary = dict(receipts=receipts, **contract.inspect_results(plan, roots))
    if devices:
        summary["devices"] = devices
    require(not summary["investigate"] and all(r["status"] == "pass" for r in summary["results"])
            and transport.receipts(transport.result_artifacts(host)) == receipts, "Incomplete or changed results")
    (REPORT / "verified.json").write_bytes(canonical(summary))


def main():
    if sys.argv[1:2] == ["pin"] and len(sys.argv) == 3 and not os.environ.get("GITHUB_ACTIONS"):
        pin(Path(sys.argv[2]).resolve(strict=True))
        return
    command, = sys.argv[1:]
    sha = os.environ["GITHUB_SHA"]
    require(os.environ["GITHUB_REPOSITORY"] == pr_build.REPOSITORY and os.environ["GITHUB_EVENT_NAME"] == "push"
            and os.environ["GITHUB_REF"] == BRANCH and sha == git(ROOT, "rev-parse", "HEAD").decode().strip()
            and command in ("check", "prepare", "verify"), "Wrong preflight context")
    envelope = signed()
    plan = rebind(envelope, int(os.environ["GITHUB_RUN_ID"]), int(os.environ["GITHUB_RUN_ATTEMPT"]))
    if command == "check":
        return
    current(plan)
    if command == "verify":
        verify(plan, sha)
        return
    REPORT.mkdir(parents=True)
    contract.write_plan(REPORT / "plan.json", plan)
    targets = sorted(plan["candidates"]) if "feedback" in plan else plan["probe"]["targets"]
    matrix = [dict(target=t, runner=contract.RUNNERS[t]) for t in targets]
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf8") as out:
        print("kind=" + ("gate" if "feedback" in plan else "probe"), file=out)
        print("matrix=" + canonical(matrix).decode(), file=out)
        print("first=" + targets[0], file=out)
        print("plan_sha=" + digest(plan), file=out)


if __name__ == "__main__":
    main()
