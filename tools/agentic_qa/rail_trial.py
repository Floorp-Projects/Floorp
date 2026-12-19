# SPDX-License-Identifier: MPL-2.0
"""One diagnostic. No approval, secrets in the browser, or status publisher."""
import os

import cases
import contract
import pr_build
import product

base = "2a9e46d4b4bee836a262f6ba1fbad84df86cb057"
head = "6ccac059af60473d2771c94e71880e6ce82af283"
target = "windows-x64"
contract.require(os.environ["GITHUB_REF"] == "refs/heads/qa/rail-live-verification"
                 and os.environ["GITHUB_EVENT_NAME"] == "push"
                 and os.environ["GITHUB_RUN_ATTEMPT"] == "1"
                 and pr_build.current_main() == base, "Not the pinned run")
builds, pr, _ = pr_build.resolve_for_base(3369, 50425997165, base)
contract.require(pr["head"]["sha"] == head == builds[target]["head"], "Wrong candidate")
selected = [c for c in cases.local() if "pr" in c["modes"] and target in c["targets"]]
active = [c for c in selected if c["automation"] != "device"]
contract.require({"workspaces.restored-sidebar-workspaces", "pwa.readonly-address"}
                 <= {c["key"] for c in active}, "Missing cases")
# Diagnostic only. Keep a concise matrix while investigating first-run failures.
active = [c for c in active if c["key"] in {
    "pwa.confirm-removal", "pwa.readonly-address", "pwa.reset-deleted-container",
    "workspaces.restored-sidebar-workspaces"}]
contract.require(len(active) == 4, "Missing diagnosis")
plan = dict(mode="pr-trial", run=int(os.environ["GITHUB_RUN_ID"]), attempt=1,
            workflow_head=os.environ["GITHUB_SHA"], head=head, candidates={target: builds[target]},
            cases=active, device_not_run=[
                dict(key=c["key"], targets=[target], required=c["required"], case=contract.digest(c))
                for c in selected if c["automation"] == "device"])
product.WORK.mkdir(parents=True, exist_ok=True)
contract.write_plan(product.WORK / "plan.json", plan)
with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
    print(f"plan_sha={contract.digest(plan)}", file=out)
