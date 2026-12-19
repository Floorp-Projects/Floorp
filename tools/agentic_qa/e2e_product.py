# SPDX-License-Identifier: MPL-2.0
"""Experimental push-only PR browser trial. No approval, signing or status output."""
import asyncio
import os
from pathlib import Path
import re
import sys

import cases
import contract
import design_schema
import mira_worker
import pr_build
import product
import transport
from cases import require
from contract import canonical, digest, positive, read_json
from controller import pr_changes
from evidence_summary import write_summary


def resolve():
    base="8fbf690b55e0f2ed682bd5647150c958c02c3a0a"
    head="5980eee2fed47e77b50e54ba7602611a163fa2b3"
    require(pr_build.current_main()==base, "Trial base superseded")
    builds,pr,_=pr_build.resolve_for_base(3375,50478791438,base)
    require(pr["head"]["sha"]==head and pr["state"]=="open", "Trial changed")
    selections=[c for c in cases.local() if c["key"] in {"pwa.confirm-removal","pwa.reset-deleted-container"}]
    require(len(selections)==2 and set(builds)==cases.PR,"Trial scope changed")
    return dict(mode="pr-trial",run=int(os.environ["GITHUB_RUN_ID"]),attempt=int(os.environ["GITHUB_RUN_ATTEMPT"]),
                workflow_head=os.environ["GITHUB_SHA"],cases=selections,pr=3375,source_run=50478791438,
                head=head,base=base,candidates=builds,device_not_run=[])


def main():
    require(os.environ["GITHUB_REPOSITORY"] == pr_build.REPOSITORY
            and os.environ["GITHUB_EVENT_NAME"] == "push"
            and os.environ["GITHUB_REF"] == "refs/heads/qa/webapp-viewport-check", "Wrong experiment branch")
    plan = resolve()
    if sys.argv[1] == "prepare":
        product.WORK.mkdir(parents=True, exist_ok=True)
        contract.write_plan(product.WORK / "plan.json", plan)
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf8") as out:
            print(f"plan_sha={digest(plan)}", file=out)
        return
    require(sys.argv[1] == "verify" and digest(plan) == os.environ["QA_PLAN_SHA"], "Trial changed")
    roots, receipts = transport.fetch_results(plan, product.WORK / "results")
    require(all(canonical(read_json(root / "trial.json")) == canonical(plan) for root in roots.values()), "Wrong trial")
    report = contract.aggregate(plan, roots)
    require(all(r["status"] == "pass" for r in report["results"]), "Incomplete trial")
    require(transport.receipts(transport.result_artifacts(plan)) == receipts, "Evidence changed")
    write_summary(plan, report, receipts)


if __name__ == "__main__":
    main()
