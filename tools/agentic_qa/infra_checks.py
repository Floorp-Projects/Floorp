# SPDX-License-Identifier: MPL-2.0
"""Run fixed QA infrastructure probes without controller credentials."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

# IDs are stable evidence keys. Never select a subset from candidate metadata.
PROBES = {
    "citations": "test_design.DesignTests.test_complete_citations_bind_paths_to_exact_changed_lines",
    "indexed": "test_design.DesignTests.test_indexed_citations_reject_unknown_mixed_or_untyped_answers",
    "revision": "test_design.DesignTests.test_indexed_address_revision_preserves_the_selected_file",
    "offline_plan": "test_design.DesignTests.test_offline_scope_is_closed_and_requires_full_measurement",
    "offline_source": "test_design_context.Context.test_complete_offline_sources_exceed_normal_neighbour_budget",
    "offline_receipt": "test_mira_worker.Delivery.test_signed_offline_plan_keeps_all_source_portions",
    "offline_fresh": "test_controller.Controller.test_offline_rechecks_signed_scope_and_measurement",
    "offline_queue": "test_queue_status.QueueContract.test_offline_queue_checks_exact_current_measurements",
    "offline_workflow": "test_workflows.Workflows.test_offline_is_reverified_on_protected_main",
    "format": "test_design.FormatTests.test_format_failures_have_fixed_private_diagnostics",
    "signed_scope": "test_design.DesignTests.test_infrastructure_is_additive_and_signed_for_mixed_changes",
    "measurement": "test_controller.Controller.test_infrastructure_measurement_is_rechecked",
    "receipt": "test_mira_audit.Receipt.test_delivery_deduplication_binds_revision_scope_and_signed_verdict",
    "selection": "test_controller.Controller.test_daylight_needs_a_signed_scope_header_and_a_complete_isolated_diff",
    "offline_scope": "test_preflight_evidence.ArchiveTest.test_only_reachable_device_exclusions_on_isolated_changes",
    "recovery": "test_mira_worker.Delivery.test_only_latest_signed_infrastructure_error_can_be_recovered_once",
    "execution": "test_controller.Controller.test_executor_cannot_drop_repeat_or_invent_work",
    "matrix": "test_controller.Controller.test_adaptive_probe_never_replaces_the_required_matrix",
    "provenance": "test_controller.Controller.test_pr_rechecks_live_head_review_and_package",
    "stale": "test_controller.Controller.test_recheck_rejects_main_advancing_without_a_pr_update",
    "final": "test_controller.Controller.test_pr_through_verdict_rechecks_after_observation",
    "product": "test_run_product_cohort.TestRunner.test_diagnostics_cannot_replace_failed_product",
    "order": "test_run_product_cohort.TestRunner.test_storage_control_must_be_independent_and_clean",
}


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def bind(event, base, head, revision):
    if event not in ("pull_request", "merge_group") or not all(
            re.fullmatch("[a-f0-9]{40}", v) for v in (base, head, revision)):
        raise ValueError("Invalid QA comparison")
    actual = git("rev-parse", "HEAD")
    tree = git("rev-parse", "HEAD^{tree}")
    parents = git("show", "-s", "--format=%P", "HEAD").split()
    if actual != revision or not parents or parents[0] != base or base == head:
        raise ValueError("Checkout does not match event base and revision")
    if event == "pull_request" and parents != [base, head]:
        raise ValueError("Candidate does not match event head")
    if event == "merge_group" and head != revision:
        raise ValueError("Queue revision changed")
    if git("status", "--porcelain", "--untracked-files=no"):
        raise ValueError("Tracked files changed during measurement")
    return dict(event=event, base=base, head=head, revision=revision, tree=tree)


class Observations(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.passed = []

    def addSuccess(self, test):
        self.passed.append(test.id())
        super().addSuccess(test)


def measure(tests, expected):
    result = Observations()
    # Simulated audits must not publish fixture links or runner commands.
    with tempfile.TemporaryDirectory() as tmp:
        files = {key: str(Path(tmp) / key) for key in (
            "GITHUB_STEP_SUMMARY", "GITHUB_OUTPUT", "GITHUB_ENV", "GITHUB_PATH", "GITHUB_STATE")}
        with patch.dict(os.environ, files):
            unittest.TestSuite(tests).run(result)
    return bool(expected and result.wasSuccessful() and not result.skipped
                and not result.expectedFailures and result.testsRun == len(expected)
                and result.passed == expected)


def main():
    event = os.environ["GITHUB_EVENT_NAME"]
    data = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf8"))
    if event == "pull_request":
        pr = data["pull_request"]
        base, head = pr["base"]["sha"], pr["head"]["sha"]
    else:
        group = data["merge_group"]
        base, head = group["base_sha"], group["head_sha"]
    binding = bind(event, base, head, os.environ["GITHUB_SHA"])
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "firefox-product-tests"))
    results = {}
    for key, name in PROBES.items():
        suite = unittest.TestLoader().loadTestsFromName(name)
        passed = measure(suite, [name])
        results[key] = "pass" if passed else "fail"
        print(key, results[key], flush=True)
    if bind(event, base, head, os.environ["GITHUB_SHA"]) != binding:
        raise ValueError("Checkout changed during measurement")
    report = dict(schema=1, **binding, run=int(os.environ["GITHUB_RUN_ID"]),
                  attempt=int(os.environ["GITHUB_RUN_ATTEMPT"]), probes=results)
    with open("qa-infrastructure.json", "x", encoding="utf8") as out:
        json.dump(report, out, sort_keys=True, separators=(",", ":"))
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf8") as summary:
        print("### QA infrastructure measurements", file=summary)
        print(f"\nTested tree `{binding['tree']}` at `{binding['revision']}`\n", file=summary)
        for key, outcome in results.items():
            print(f"- {key} — {outcome}", file=summary)
    if not results or set(results.values()) != {"pass"}:
        raise SystemExit("Infrastructure measurement failed")


if __name__ == "__main__":
    main()
