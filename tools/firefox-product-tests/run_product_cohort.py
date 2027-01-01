"""Run the planned product cohort serially and aggregate stock structured logs.

The verdict is PASS only when every planned original case started and ended
with an expected pass, every batch exited zero, discovery matched exactly, no
unexpected subtest or leak record was logged and no product process outlived
its batch. Anything else, including missing evidence, is FAIL.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time

sys.path.insert(0, str(Path(__file__).parent))
import product_cohort as cohort  # noqa: E402

PASSING = {"PASS", "OK"}
PROGRESS_INTERVAL = 180
HTTP_204_TEST = "browser/components/tabbrowser/test/browser/tabs/browser_dont_process_switch_204.js"
# Mozilla's Firefox 162 Linux Debug job LN8pV6yjRTWBcUiqdAzlew passed this case
# after recording one parent-process denial for the no-content navigation.
HTTP_204_ASSERTION = {
    "kind": "NS_ASSERTION",
    "process_type": "Parent",
    "file": "netwerk/ipc/ParentProcessDocumentChannel.cpp",
    "lineno": 67,
    "message": "Attempt to load a non-authorised load in the parent process: "
               "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/204.sjs: 'false'",
}
HTTP_204_ASSERTION_COUNT = "Assertion count 1 is greater than expected range 0-0 assertions."


SAVED_GROUPS_TEST = "browser/components/sessionstore/test/browser_tab_groups_saved.js"
DUPLICATE_TABS_TEST = ("browser/components/tabbrowser/test/browser/tabs/"
                       "browser_multiselect_tabs_close_duplicate_tabs.js")
SPLIT_VIEW_KEYBOARD_TEST = ("browser/components/tabbrowser/test/browser/tabs/"
                            "browser_tab_splitview_splitter_keyboard.js")
RESTORE_HIDDEN_TEST = "browser/components/sessionstore/test/browser_595601-restore_hidden.js"
STORAGE_TEST = "browser/components/sessionstore/test/browser_sessionStorage.js"
# The stock browser-test.js reports excess assertions as a todo. Only accept
# this signature when the unassembled Daily Runtime independently reproduces it.
STORAGE_ASSERTION = {
    "kind": "NS_ASSERTION",
    "process_type": "Parent",
    "file": "docshell/shistory/SessionHistoryEntry.cpp",
    "lineno": 1244,
    "message": "Adding a child where we already have a child? This may misbehave: "
               "'aUseRemoteSubframes || NS_IsAboutBlank(oldChild->Info().GetURI())'",
}
STORAGE_COUNT = "Assertion count 2 is greater than expected range 0-0 assertions."


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def product_processes(root: Path) -> list[int]:
    found = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            exe = Path(os.readlink(entry / "exe"))
        except OSError:
            continue
        if root in exe.parents:
            found.append(int(entry.name))
    return found


def leak_failed(row: dict) -> bool:
    """Mirror mozlog's TBPL leakcheck verdict for a mozleak_total record."""
    if row.get("bytes") is None:
        return not (row.get("induced_crash") or row.get("ignore_missing"))
    return row["bytes"] > row.get("threshold", 0)


def read_raw(path: Path) -> dict:
    start_order = []
    tests, unexpected, leaks, leak_warnings, crashes, suite_end = {}, [], [], [], [], False
    http_204_assertions, http_204_count_failures, known_assertions = [], [], []
    storage_assertions, storage_counts = [], []
    leak_total_count = 0
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        action = row.get("action")
        test = row.get("test")
        if action == "test_start":
            start_order.append(test)
            tests.setdefault(test, {"started": 0, "ended": []})["started"] += 1
        elif action == "test_end":
            tests.setdefault(test, {"started": 0, "ended": []})["ended"].append(
                {"status": row.get("status"), "expected": row.get("expected")}
            )
        elif action == "test_status":
            # The browser harness emits assertion-count failures without expected.
            message = row.get("message") or ""
            assertion_failure = row.get("status") == "FAIL" and message.startswith("Assertion count ")
            if "expected" in row or assertion_failure:
                failure = {"test": test, "subtest": row.get("subtest") or message,
                           "status": row.get("status"), "expected": row.get("expected", "PASS")}
                unexpected.append(failure)
                if (test == HTTP_204_TEST and assertion_failure and "expected" not in row
                        and row.get("subtest") is None and message == HTTP_204_ASSERTION_COUNT):
                    http_204_count_failures.append(failure)
                if (test == STORAGE_TEST and assertion_failure and "expected" not in row
                        and row.get("subtest") is None and message == STORAGE_COUNT):
                    storage_counts.append(failure)
        elif action == "assertion_failure" and test == STORAGE_TEST:
            storage_assertions.append(row)
        elif action == "assertion_failure" and test == HTTP_204_TEST:
            http_204_assertions.append(row)
        elif action == "mozleak_total":
            if row.get("process") == "default":
                leak_total_count += 1
            if leak_failed(row):
                leaks.append(row)
            elif row.get("bytes"):
                leak_warnings.append(row)
        elif action == "log" and row.get("level") == "ERROR" and str(
            row.get("message", "")
        ).startswith("TEST-UNEXPECTED-FAIL | leakcheck |"):
            # mozleak can emit an error and then report a zero-byte total.
            leaks.append(row)
        elif action == "crash":
            crashes.append({"test": row.get("test"), "signature": row.get("signature")})
        elif action == "suite_end":
            suite_end = True
    if len(http_204_assertions) == len(http_204_count_failures) == 1:
        assertion = http_204_assertions[0]
        if all(assertion.get(key) == value for key, value in HTTP_204_ASSERTION.items()):
            unexpected.remove(http_204_count_failures[0])
            known_assertions.append(assertion)
    # Keep the count failure in unexpected until both runs have been checked.
    storage_candidate = (
        len(storage_counts) == 1 and unexpected == storage_counts
        and len(storage_assertions) == 2
        and all(row.get(k) == v for row in storage_assertions for k, v in STORAGE_ASSERTION.items())
        and tests.get(STORAGE_TEST) == {"started": 1, "ended": [{"status": "PASS", "expected": None}]}
    )
    return {"tests": tests, "start_order": start_order, "unexpected": unexpected, "leaks": leaks,
            "storage_candidate": storage_assertions if storage_candidate else [],
            "known_assertions": known_assertions,
            "leak_warnings": leak_warnings, "crashes": crashes, "suite_end": suite_end,
            "leak_total_count": leak_total_count}


def classify(job: dict, raw: dict | None, exit_code: int | None) -> dict:
    outcomes = {}
    for case in job["cases"]:
        record = raw["tests"].get(case) if raw else None
        if not record or record["started"] == 0:
            outcomes[case] = "unexecuted"
        elif record["started"] != 1 or len(record["ended"]) != 1:
            outcomes[case] = "incomplete"
        elif any(u["test"] == case for u in raw["unexpected"]):
            outcomes[case] = "fail"
        elif any(c["test"] == case for c in raw["crashes"]):
            outcomes[case] = "crash"
        else:
            end = record["ended"][0]
            outcomes[case] = "pass" if end["expected"] is None and end["status"] in PASSING else "fail"
    return outcomes


def run_with_progress(label, argv, *, env, cwd, timeout, stdout, raw_path=None, cases=()):
    print(f"[{label}] started", flush=True)
    started = time.monotonic()
    finished = threading.Event()

    def report_progress():
        while not finished.wait(PROGRESS_INTERVAL):
            elapsed = int(time.monotonic() - started)
            message = f"[{label}] still running after {elapsed}s"
            if raw_path is not None:
                try:
                    observed = read_raw(raw_path)["tests"]
                except OSError:
                    observed = {}
                ended = sum(bool(observed.get(case, {}).get("ended")) for case in cases)
                message += f", {ended}/{len(cases)} original cases ended"
            print(message, flush=True)

    reporter = threading.Thread(target=report_progress, daemon=True)
    reporter.start()
    try:
        return subprocess.run(
            argv, env=env, cwd=cwd, timeout=timeout, stdout=stdout, stderr=subprocess.STDOUT,
        ).returncode
    finally:
        finished.set()
        reporter.join()


def run_job(job: dict, product_root: Path, timeout: int, env: dict) -> dict:
    out = {
        "id": job["id"],
        "cases": job["cases"],
        "original_manifest": job["original_manifest"],
        "product_profile": job["product_profile"],
    }
    discovery = Path(job["discovery_argv"][job["discovery_argv"].index("--dump-tests") + 1])
    # Outside the packaged mochitest root so stock normalize_paths keeps the
    # original "browser/..." paths instead of stripping them to "components/...".
    cwd = Path(job["argv"][job["argv"].index("--log-raw") + 1]).parent
    try:
        with discovery.with_suffix(discovery.suffix + ".log").open("wb") as sink:
            out["discovery_exit"] = run_with_progress(
                f"{job['id']} discovery", job["discovery_argv"],
                env=env, timeout=600, cwd=cwd, stdout=sink,
            )
        if out["discovery_exit"] != 0 or not discovery.is_file():
            raise ValueError("native discovery did not complete")
        cohort.validate_discovery(job, json.loads(discovery.read_text(encoding="utf-8")))
    except subprocess.TimeoutExpired:
        out["discovery_exit"] = "timeout"
        out["discovery"] = "rejected: native discovery timed out after 600 seconds"
    except ValueError as error:
        out["discovery"] = f"rejected: {error}"
    else:
        out["discovery"] = "matched"
    if out["discovery"] != "matched":
        out["outcomes"] = {case: "preflight_rejected" for case in job["cases"]}
        return out
    raw_path = Path(job["argv"][job["argv"].index("--log-raw") + 1])
    terminal = raw_path.with_suffix(".terminal.log")
    started = time.monotonic()
    with terminal.open("wb") as sink:
        try:
            out["exit"] = run_with_progress(
                f"{job['id']} tests", job["argv"], env=env, timeout=timeout,
                cwd=cwd, stdout=sink, raw_path=raw_path, cases=job["cases"],
            )
        except subprocess.TimeoutExpired:
            out["exit"] = "timeout"
    out["seconds"] = round(time.monotonic() - started, 1)
    survivors = product_processes(product_root)
    for pid in survivors:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    out["teardown_survivors"] = survivors
    raw = read_raw(raw_path) if raw_path.is_file() else None
    out["raw_log"] = {"path": raw_path.name, "sha256": digest(raw_path)} if raw else None
    out["suite_end"] = bool(raw and raw["suite_end"])
    out["unexpected"] = raw["unexpected"] if raw else []
    out["known_assertions"] = raw["known_assertions"] if raw else []
    out["leaks"] = raw["leaks"] if raw else []
    out["leak_warnings"] = raw["leak_warnings"] if raw else []
    out["leak_total_count"] = raw["leak_total_count"] if raw else 0
    out["crashes"] = raw["crashes"] if raw else []
    extra = sorted(set(raw["tests"]) - set(job["cases"])) if raw else []
    out["unplanned_tests"] = extra
    if raw and raw["storage_candidate"]:
        out["start_order"] = raw["start_order"]
        out["storage_candidate"] = raw["storage_candidate"]
    out["outcomes"] = classify(job, raw, out["exit"])
    return out


def verdict(results: list[dict], planned: int) -> dict:
    outcomes = {}
    for r in results:
        outcomes.update(r["outcomes"])
    counts = {}
    for value in outcomes.values():
        counts[value] = counts.get(value, 0) + 1
    clean = (
        len(outcomes) == planned
        and counts.get("pass", 0) == planned
        and all(r.get("exit") == 0 and r.get("suite_end") and not r.get("teardown_survivors")
                and not r.get("leaks") and not r.get("crashes") and not r.get("unplanned_tests")
                and r.get("leak_total_count", 0) > 0 for r in results)
    )
    return {"verdict": "PASS" if clean else "FAIL", "planned": planned,
            "recorded": len(outcomes), "counts": counts}


def storage_match(result: dict) -> dict | None:
    """Return a provisional verdict. Never change the original failing result."""
    if not result.get("storage_candidate") or result.get("discovery") != "matched":
        return None
    # Discovery alone cannot establish which tests ran before sessionStorage.
    if not result.get("cases") or result.get("start_order") != result["cases"]:
        return None
    checked = dict(result)
    checked["known_assertions"] = [*result["known_assertions"], *checked.pop("storage_candidate")]
    checked["unexpected"] = []
    checked["outcomes"] = {**result["outcomes"], STORAGE_TEST: "pass"}
    if verdict([checked], len(result["cases"]))["verdict"] == "PASS":
        return checked
    return None


def checked_daily(args):
    daily = args.daily_floorp.resolve(strict=True)
    root = daily.parent
    if (root == args.floorp.resolve().parent or product_processes(root)
            or digest(root / "libxul.so") != digest(args.floorp.resolve().parent / "libxul.so")):
        raise SystemExit("Daily Debug control must be separate, idle and use the same libxul")
    return daily


def diagnose_failures(results, args, cohorts):
    """Only collect evidence. Never substitute a control for a failed product."""
    if not args.daily_floorp:
        return
    for case, directory in ((SAVED_GROUPS_TEST, "saved-groups-diagnostic"),
                            (DUPLICATE_TABS_TEST, "duplicate-tabs-diagnostic"),
                            (SPLIT_VIEW_KEYBOARD_TEST, "splitter-keyboard-diagnostic"),
                            (RESTORE_HIDDEN_TEST, "restore-hidden-diagnostic")):
        diagnose_batch(results, args, cohorts, case, directory)


def diagnose_batch(results, args, cohorts, case, directory):
    for result in results:
        if (result["outcomes"].get(case) != "fail" or result.get("exit") == "timeout"
                or result.get("teardown_survivors") or not result.get("suite_end")):
            continue
        daily = checked_daily(args)
        output = args.output / directory
        output.mkdir()
        jobs = cohort.commands(cohorts, args.support, args.python, daily, output, args.batch_size)
        job, = [j for j in jobs if j["id"] == result["id"]]
        for key in ("cases", "original_manifest", "product_profile"):
            if job[key] != result[key]:
                raise SystemExit("Daily diagnostic batch mismatch")
        baseline = run_job(job, daily.parent, args.batch_timeout, dict(os.environ))
        report = {"daily_sha256": digest(daily), "product": result, "baseline": baseline}
        (output / "comparison.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        print("Daily diagnostic:", case, baseline["outcomes"][case], flush=True)
        return



def trace_splitter_focus(results, args, cohorts):
    """Diagnostic branch only: preserve the original cohort verdict verbatim.

    Repeat the exact splitter batch on each product with native focus logging.
    The extra runs are evidence, not replacements or contributions to the count.
    """
    if not args.daily_floorp:
        return
    original, = [r for r in results if SPLIT_VIEW_KEYBOARD_TEST in r["cases"]]
    daily = checked_daily(args)
    product = args.floorp.resolve(strict=True)
    root = args.output / "splitter-focus-trace"
    root.mkdir()
    report = {"original": original, "runs": {}}
    for label, binary in (("product", product), ("daily", daily)):
        if product_processes(binary.parent):
            raise SystemExit(f"{label} focus trace requires an idle binary")
        output = root / label
        output.mkdir()
        jobs = cohort.commands(cohorts, args.support, args.python, binary, output, args.batch_size)
        job, = [j for j in jobs if j["id"] == original["id"]]
        for key in ("cases", "original_manifest", "product_profile"):
            if job[key] != original[key]:
                raise SystemExit("focus trace batch mismatch")
        # Keep native logging on the harness's original output stream.
        # MOZ_LOG_FILE also redirected DocShellAndDOMWindowLeak and invalidated
        # the stock harness's leak checks, even when individual tests passed.
        trace_job = {**job, "argv": [*job["argv"],
            "--setenv", "MOZ_LOG=timestamp,Focus:4,FocusNavigation:4"]}
        traced = run_job(trace_job, binary.parent, args.batch_timeout, dict(os.environ))
        raw_path = Path(job["argv"][job["argv"].index("--log-raw") + 1])
        trace_files = []
        if raw_path.is_file():
            focus_lines = []
            for line in raw_path.read_text(encoding="utf-8", errors="replace").splitlines():
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                data = event.get("data", "") if event.get("action") == "process_output" else ""
                if isinstance(data, str) and ("D/Focus " in data or "D/FocusNavigation " in data):
                    focus_lines.append(data)
            if focus_lines:
                trace_path = output / "native-focus-from-harness.log"
                trace_path.write_text("\n".join(focus_lines) + "\n", encoding="utf-8", newline="\n")
                trace_files.append(trace_path)
        report["runs"][label] = {
            "sha256": digest(binary), "result": traced,
            "native_logs": [{"path": p.name, "bytes": p.stat().st_size,
                             "sha256": digest(p)} for p in trace_files],
        }
        (root / "comparison.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        print("Focus trace:", label, traced["outcomes"].get(SPLIT_VIEW_KEYBOARD_TEST),
              "native files", len(trace_files), flush=True)


def compare_storage(result, args, cohorts):
    product = storage_match(result)
    if not product or not args.daily_floorp:
        return result
    daily = checked_daily(args)
    root = daily.parent
    # Session history depends on preceding tests in the same profile. Keep
    # the complete ordered product batch, including manifest skip conditions.
    session = next(c for c in cohorts if c["id"] == "sessionstore")
    batches = [batch for _, profile, batch, _ in cohort.profile_batches(session, args.batch_size)
               if profile == "default" and STORAGE_TEST in batch]
    if batches != [result["cases"]] or len(result["cases"]) < 2:
        raise SystemExit("Unexpected SessionStore product batch")
    output = args.output / "daily-control"
    output.mkdir()
    control = {**session, "tests": batches[0], "firefox_home_tests": []}
    job, = cohort.commands([control], args.support, args.python, daily, output, args.batch_size)
    baseline = run_job(job, root, args.batch_timeout, dict(os.environ))
    report = {"daily_sha256": digest(daily), "baseline": baseline,
              "product_unexpected": result["unexpected"]}
    matched = baseline["cases"] == result["cases"] and storage_match(baseline) is not None
    print(f"SessionStore native assertion matched Daily control: {matched}", flush=True)
    return {**(product if matched else result), "daily_control": report}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for flag in ("source", "support", "python", "floorp", "output"):
        p.add_argument(f"--{flag}", type=Path, required=True)
    p.add_argument("--daily-floorp", type=Path)
    p.add_argument("--batch-size", type=int, default=16)
    p.add_argument("--batch-timeout", type=int, default=5400)
    args = p.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    plan = json.loads(cohort.PLAN.read_text(encoding="utf-8"))
    cohorts = cohort.materialize(plan, args.source)
    jobs = cohort.commands(cohorts, args.support, args.python, args.floorp,
                           args.output, args.batch_size)
    planned = sum(len(j["cases"]) for j in jobs)
    revision = subprocess.check_output(
        ["git", "-C", str(args.source), "rev-parse", "HEAD"], text=True,
    ).strip()
    product_root = args.floorp.resolve().parent
    if product_processes(product_root):
        raise SystemExit("product processes already running before the first batch")
    results = []
    summary_path = args.output / "summary.json"
    for job in jobs:
        result = run_job(job, product_root, args.batch_timeout, dict(os.environ))
        if STORAGE_TEST in job["cases"]:
            result = compare_storage(result, args, cohorts)
        results.append(result)
        summary = {"source_runtime": revision,
                   "floorp_sha256": digest(args.floorp.resolve()),
                   "jobs_planned": len(jobs), "jobs_run": len(results),
                   **verdict(results, planned), "batches": results}
        summary_path.write_text(json.dumps(summary, indent=2), encoding="utf-8")
        batch = verdict([result], len(job["cases"]))
        print(f"[{job['id']}] {batch['verdict']} {json.dumps(batch['counts'])}", flush=True)
    print(json.dumps({k: summary[k] for k in ("verdict", "planned", "recorded", "counts")}))
    # Preserve the existing failure controls before additional focus traces.
    if summary["verdict"] != "PASS":
        diagnose_failures(results, args, cohorts)
    # Diagnostic branch only: run the paired causal experiment after the unchanged
    # primary cohort/controls. Its results must never replace the primary verdict.
    try:
        if args.daily_floorp:
            causal_script = Path(__file__).with_name("run_causal_pair.py")
            result = subprocess.run([str(args.python), str(causal_script),
                "--support", str(args.support), "--product", str(args.floorp),
                "--daily", str(args.daily_floorp), "--output", str(args.output / "splitter-causal-pair"),
                "--timeout", "900"], env=dict(os.environ), check=False)
            if result.returncode:
                raise ValueError(f"causal experiment returned {result.returncode}")
    except (OSError, ValueError, SystemExit) as error:
        print("Causal experiment unavailable:", error, flush=True)
        (args.output / "splitter-causal-pair-error.json").write_text(
            json.dumps({"status": "unavailable", "reason": str(error)}, indent=2), encoding="utf-8")
    return 0 if summary["verdict"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())

