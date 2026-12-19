# SPDX-License-Identifier: MPL-2.0
"""One diagnostic. No approval, secrets in the browser, or status publisher."""
import os

import cases
import contract
import pr_build
import product

base = "2a9e46d4b4bee836a262f6ba1fbad84df86cb057"
failed_head = "031cc262a29be8e12379a729bc2fa00c2c7885f4"
head = "1227c4c72c2854cd25eabc25dcb4efc97fb145f3"
target = "linux-x64"
contract.require(os.environ["GITHUB_REF"] == "refs/heads/qa/observer-live-verification"
                 and os.environ["GITHUB_EVENT_NAME"] == "push"
                 and os.environ["GITHUB_RUN_ATTEMPT"] == "1"
                 and pr_build.current_main() == base, "Not the pinned run")
builds, pr, _ = pr_build.resolve_for_base(3370, 50429829585, base)
contract.require(pr["head"]["sha"] == head == builds[target]["head"], "Wrong candidate")
import design_schema
import mira_audit
from pathlib import Path

changes = pr_build.github_api(f"compare/{base}...{head}")["files"]
receipt = pr_build.github_api("pulls/3370/reviews/6420868148")
# Regression comparison only. Revalidate the original signed finding on
# its own revision. Never use it as an approval for this candidate.
original = pr_build.github_api(f"compare/{base}...{failed_head}")["files"]
contract.require(mira_audit.receipt_verdict(receipt,3370,base,failed_head,original) == "Failed",
                 "Expected signed finding")
case = contract.read_json(Path(__file__).with_name("observer.json"))
design_schema.validate([case], original)
case["line"] = "+    if (enabled !== isPanelSidebarEnabled()) {"
design_schema.validate([case], changes)
approved = pr_build.github_api("pulls/3370/reviews/6420949627")
design = mira_audit.signed_design(approved, 3370, base, head, changes, pr, pr_build.github_api)
active = [design_schema.compile_case(item) for item in design["cases"]]
contract.require(len(active) == 2 and design["rounds"] == 2, "Unexpected design")
active.append(design_schema.compile_case(case))
selected = active
plan = dict(mode="pr-trial", run=int(os.environ["GITHUB_RUN_ID"]), attempt=1,
            workflow_head=os.environ["GITHUB_SHA"], head=head, candidates=builds,
            cases=active, device_not_run=[
                dict(key=c["key"], targets=[target], required=c["required"], case=contract.digest(c))
                for c in selected if c["automation"] == "device"])
product.WORK.mkdir(parents=True, exist_ok=True)
contract.write_plan(product.WORK / "plan.json", plan)
with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
    print(f"plan_sha={contract.digest(plan)}", file=out)
