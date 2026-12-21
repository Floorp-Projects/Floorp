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
            and envelope["purpose"] == "floorp-preflight-v1" and envelope["phase"] == "gap-diagnostic"
            and re.fullmatch("[0-9a-f]{40}", envelope["revision"]), "Invalid staging scope")
    import hashlib
    for path,sha in envelope["plan"]["source_manifest"].items():
        f=ROOT/path
        require(f.is_file() and not f.is_symlink() and hashlib.sha256(f.read_bytes()).hexdigest()==sha,"Changed source: "+path)
    require(not git(ROOT,"status","--porcelain","--",*PATHS),"Dirty checkout")
    return envelope


def rebind(envelope,run,attempt):
    data=envelope["plan"]
    require(run>0 and attempt==1 and run!=50714336300 and data["pr"]==3370 and data["source_run"]==50713225014
            and data["head"]=="f04cb7df39738429cb5595bb1640a9a60511de2d"
            and data["base"]=="ecb0282ede043b8b267cad4f76129379e46c8ca7", "Wrong candidate")
    require(set(data["candidates"])==set(contract.PR)
            and all(contract.batch(data,t) for t in data["candidates"]), "Missing target")
    for c in data["cases"]:
        require(c["automation"]=="generated" and c["required"] is True, "Not supplemental")
        design_schema.validate_steps(c["steps"],supplemental=True)
    return dict(data,mode="pr-trial",run=run,attempt=attempt,workflow_head=os.environ["GITHUB_SHA"],
                diagnostic_input_sha=digest(envelope))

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
    host = plan
    roots, receipts = transport.fetch_results(host, WORK / "results")
    devices = None
    summary = dict(receipts=receipts, **contract.inspect_results(plan, roots))
    if devices:
        summary["devices"] = devices
    require(not summary["investigate"] and all(r["status"] == "pass" for r in summary["results"])
            and transport.receipts(transport.result_artifacts(host)) == receipts, "Incomplete or changed results")
    (REPORT / "verified.json").write_bytes(canonical(summary))


def main():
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
    targets = sorted(plan["candidates"])
    matrix = [dict(target=t, runner=contract.RUNNERS[t]) for t in targets]
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf8") as out:
        print("kind=" + "pr-trial", file=out)
        print("matrix=" + canonical(matrix).decode(), file=out)
        print("first=" + targets[0], file=out)
        print("plan_sha=" + digest(plan), file=out)


if __name__ == "__main__":
    main()
