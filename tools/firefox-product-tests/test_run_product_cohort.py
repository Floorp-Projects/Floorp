import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import threading
from unittest import TestCase
from unittest.mock import patch

TEST_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(TEST_DIR))
SPEC = importlib.util.spec_from_file_location("run_product_cohort", TEST_DIR / "run_product_cohort.py")
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)

JOB = {"id": "tabs-001", "cases": ["a/browser_a.js", "a/browser_b.js"], "original_manifest": "a/browser.toml"}


def raw(rows):
    tmp = tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False)
    tmp.write("\n".join(json.dumps(r) for r in rows) + "\n")
    tmp.close()
    return runner.read_raw(Path(tmp.name))


def ran(test, status="OK", **extra):
    return [{"action": "test_start", "test": test},
            {"action": "test_end", "test": test, "status": status, **extra}]


class TestRunner(TestCase):
    def test_long_test_phase_reports_progress_without_waiting_for_exit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            partial = root / "tabs-001.jsonl"
            rows = [*ran(JOB["cases"][0]), {"action": "test_start", "test": "Shutdown"}]
            partial.write_text("\n".join(json.dumps(row) for row in rows), encoding="utf-8")
            heartbeat = threading.Event()
            messages = []

            def print_message(message, *, flush):
                messages.append(message)
                if "still running" in message:
                    heartbeat.set()

            def run_harness(argv, **kwargs):
                self.assertTrue(heartbeat.wait(2), "no progress while the harness was active")
                return runner.subprocess.CompletedProcess(argv, 0)

            with (patch.object(runner, "PROGRESS_INTERVAL", 0.01),
                  patch.object(runner, "print", side_effect=print_message, create=True),
                  patch.object(runner.subprocess, "run", side_effect=run_harness),
                  (root / "terminal.log").open("wb") as sink):
                result = runner.run_with_progress(
                    "tabs-001 tests", ["harness"], env={}, cwd=root, timeout=600,
                    stdout=sink, raw_path=partial, cases=JOB["cases"],
                )
            self.assertEqual(result, 0)
            self.assertIn("1/2 original cases ended", "\n".join(messages))

    def test_discovery_timeout_records_partial_log_and_rejects_batch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            discovery = root / "tabs-001.discovery.json"
            job = {
                **JOB,
                "product_profile": "default",
                "discovery_argv": ["harness", "--dump-tests", str(discovery)],
                "argv": ["harness", "--log-raw", str(root / "tabs-001.jsonl")],
            }

            def timeout(argv, *, stdout, timeout, **kwargs):
                stdout.write(b"partial discovery output\n")
                raise runner.subprocess.TimeoutExpired(argv, timeout)

            with patch.object(runner.subprocess, "run", side_effect=timeout) as run:
                batch = runner.run_job(job, root, 5400, {})
            run.assert_called_once()
            self.assertEqual(discovery.with_suffix(".json.log").read_bytes(), b"partial discovery output\n")
            self.assertEqual(batch["discovery_exit"], "timeout")
            self.assertIn("native discovery timed out", batch["discovery"])
            self.assertEqual(batch["outcomes"], dict.fromkeys(job["cases"], "preflight_rejected"))
            self.assertEqual(runner.verdict([batch], 2)["verdict"], "FAIL")

    def batch(self, record, **overrides):
        result = {"exit": 0, "suite_end": True, "teardown_survivors": [], "leaks": [],
                  "unplanned_tests": [], "leak_total_count": 1,
                  "outcomes": runner.classify(JOB, record, 0)}
        result.update(overrides)
        return result

    def test_all_pass(self):
        record = raw([
            *ran(JOB["cases"][0]), *ran(JOB["cases"][1]),
            {"action": "mozleak_total", "process": "default", "bytes": 0, "threshold": 0, "objects": []},
            {"action": "suite_end"},
        ])
        self.assertEqual(runner.verdict([self.batch(record)], 2)["verdict"], "PASS")

    def test_missing_and_failing_cases_fail_closed(self):
        cases = JOB["cases"]
        for rows in (
            ran(cases[0]),
            [*ran(cases[0]), *ran(cases[1], "FAIL", expected="OK")],
            [*ran(cases[0]), *ran(cases[1]),
             {"action": "test_status", "test": cases[1], "status": "FAIL", "expected": "PASS"}],
            [*ran(cases[0]), *ran(cases[1]), *ran(cases[1])],
            [*ran(cases[0]), *ran(cases[1]), {"action": "crash", "test": cases[1]}],
            [*ran(cases[0]), {"action": "test_start", "test": cases[1]}],
        ):
            with self.subTest(rows=rows):
                record = raw(rows)
                self.assertEqual(runner.verdict([self.batch(record)], 2)["verdict"], "FAIL")

    def test_debug_assertion_failure_is_not_hidden_by_passing_test_end(self):
        failing = JOB["cases"][0]
        record = raw([
            *ran(failing), *ran(JOB["cases"][1]),
            {"action": "test_status", "test": failing, "subtest": None,
             "status": "FAIL", "message": "Assertion count 1 is greater than expected range 0-0 assertions."},
        ])
        self.assertEqual(runner.classify(JOB, record, 0)[failing], "fail")

    def test_only_the_single_stock_firefox_204_assertion_is_accepted(self):
        case = "browser/components/tabbrowser/test/browser/tabs/browser_dont_process_switch_204.js"
        assertion = {
            "action": "assertion_failure", "test": case, "kind": "NS_ASSERTION",
            "process_type": "Parent", "file": "netwerk/ipc/ParentProcessDocumentChannel.cpp",
            "lineno": 67,
            "message": "Attempt to load a non-authorised load in the parent process: "
                       "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/204.sjs: 'false'",
        }
        count = {
            "action": "test_status", "test": case, "subtest": None, "status": "FAIL",
            "message": "Assertion count 1 is greater than expected range 0-0 assertions.",
        }
        job = {"cases": [case]}
        start, end = ran(case)
        record = raw([start, assertion, count, end])
        self.assertEqual(runner.classify(job, record, 0), {case: "pass"})
        self.assertEqual(record["known_assertions"], [assertion])
        for extra in (
            [count],
            [{**assertion, "lineno": 68}, count],
            [{**assertion, "message": "Different native assertion"}, count],
            [{**assertion, "process_type": "Content"}, count],
            [assertion, assertion, count],
            [assertion, count, count],
            [assertion, {**count, "expected": "PASS"}],
            [assertion, {**count, "message": count["message"].replace("count 1", "count 2")}],
            [assertion, count, {**count, "subtest": "Functional check", "expected": "PASS",
                                "message": "The navigation changed process"}],
        ):
            with self.subTest(extra=extra):
                record = raw([start, *extra, end])
                self.assertEqual(runner.classify(job, record, 0), {case: "fail"})
        record = raw([start, assertion, count, {**end, "status": "FAIL", "expected": "OK"}])
        self.assertEqual(runner.classify(job, record, 0), {case: "fail"})

    def test_storage_requires_two_exact_native_assertions_and_a_passing_end(self):
        case = runner.STORAGE_TEST
        start, end = ran(case, "PASS")
        assertion = {"action": "assertion_failure", "test": case, **runner.STORAGE_ASSERTION}
        count = {"action": "test_status", "test": case, "status": "FAIL",
                 "subtest": None, "message": runner.STORAGE_COUNT}
        record = raw([start, assertion, assertion, count, end])
        self.assertEqual(record["storage_candidate"], [assertion, assertion])
        self.assertEqual(runner.classify({"cases": [case]}, record, 0)[case], "fail")
        for changes in (
            [assertion, count], [assertion, assertion, assertion, count],
            [assertion, assertion, count, count], [assertion, assertion],
            [assertion, assertion, {**count, "expected": "PASS"}],
            [assertion, assertion, {**count, "message": "Assertion count 3"}],
            [assertion, assertion, {**count, "subtest": "functional failure"}],
            [assertion, assertion, count, {**count, "expected": "PASS"}],
            *([assertion, {**assertion, key: "changed"}, count] for key in runner.STORAGE_ASSERTION),
        ):
            with self.subTest(changes=changes):
                self.assertFalse(raw([start, *changes, end])["storage_candidate"])
        self.assertFalse(raw([start, assertion, assertion, count,
                              {**end, "status": "FAIL"}])["storage_candidate"])

    def test_diagnostics_cannot_replace_failed_product(self):
        for case, directory in ((runner.SAVED_GROUPS_TEST, "saved-groups-diagnostic"),
                                (runner.DUPLICATE_TABS_TEST, "duplicate-tabs-diagnostic"),
                                (runner.SPLIT_VIEW_KEYBOARD_TEST, "splitter-keyboard-diagnostic"),
                                (runner.RESTORE_HIDDEN_TEST, "restore-hidden-diagnostic")):
            with self.subTest(case=case):
                self.check_diagnostic(case, directory)

    def check_diagnostic(self, case, directory):
        job = {**JOB, "cases": ["previous.js", case], "product_profile": "default"}
        result = {**job, "outcomes": {"previous.js": "pass", case: "fail"},
                  "suite_end": True, "teardown_survivors": []}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("product", "daily"):
                (root / name).mkdir()
                (root / name / "floorp").touch()
                (root / name / "libxul.so").write_bytes(b"same")
            args = runner.argparse.Namespace(
                daily_floorp=root / "daily/floorp", floorp=root / "product/floorp",
                support=root, python=Path(sys.executable), batch_size=16,
                batch_timeout=20, output=root,
            )
            with (patch.object(runner, "product_processes", return_value=[]),
                  patch.object(runner.cohort, "commands", return_value=[job]) as commands,
                  patch.object(runner, "run_job") as run):
                for delta in ({"outcomes": {case: "pass"}}, {"teardown_survivors": [1]},
                              {"suite_end": False}, {"exit": "timeout"}, {"outcomes": {"other": "fail"}}):
                    runner.diagnose_failures([{**result, **delta}], args, [])
                with patch.object(args, "daily_floorp", None):
                    runner.diagnose_failures([result], args, [])
                commands.assert_not_called()
                args.daily_floorp = args.floorp
                with self.assertRaises(SystemExit):
                    runner.diagnose_failures([result], args, [])
                args.daily_floorp = root / "daily/floorp"
                with patch.object(runner, "product_processes", return_value=[42]):
                    with self.assertRaises(SystemExit):
                        runner.diagnose_failures([result], args, [])
                (root / "daily/libxul.so").write_bytes(b"different")
                with self.assertRaises(SystemExit):
                    runner.diagnose_failures([result], args, [])
                (root / "daily/libxul.so").write_bytes(b"same")
                with self.assertRaisesRegex(SystemExit, "batch mismatch"):
                    runner.diagnose_failures([{**result, "cases": [case, "previous.js"]}], args, [])
                run.assert_not_called()
                for status in ("pass", "fail"):
                    args.output = root / status
                    args.output.mkdir()
                    run.return_value = {"outcomes": {case: status}}
                    self.assertIsNone(runner.diagnose_failures([result], args, []))
                    folder = args.output / directory
                    self.assertEqual(commands.call_args.args[3:5], (args.daily_floorp.resolve(), folder))
                    self.assertEqual(run.call_args.args[:2], (job, args.daily_floorp.resolve().parent))
                    report = json.loads((folder / "comparison.json").read_text())
                    self.assertEqual(report["baseline"], run.return_value)
                    self.assertEqual(report["product"], result)
                    self.assertEqual(result["outcomes"][case], "fail")
                    self.assertEqual(runner.verdict([result], 2)["verdict"], "FAIL")

    def test_focus_traces_keep_original_batch_and_independent_result(self):
        case = runner.SPLIT_VIEW_KEYBOARD_TEST
        job = {**JOB, "cases": ["previous.js", case], "product_profile": "default",
               "argv": ["harness"], "discovery_argv": ["discover"]}
        result = {**job, "outcomes": {"previous.js": "pass", case: "fail"}}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for label in ("product", "daily"):
                (root / label).mkdir()
                (root / label / "floorp").write_bytes(b"binary")
                (root / label / "libxul.so").write_bytes(b"same")
            args = runner.argparse.Namespace(
                daily_floorp=root / "daily/floorp", floorp=root / "product/floorp",
                support=root, python=Path(sys.executable), batch_size=16,
                batch_timeout=20, output=root,
            )
            def commands(cohorts, support, python, binary, output, size):
                return [{**job, "argv": [*job["argv"], "--log-raw", str(output / "tabs-007.jsonl")]}]
            def traced(j, binary_root, timeout, env):
                self.assertEqual(j["cases"], job["cases"])
                self.assertEqual(j["discovery_argv"], job["discovery_argv"])
                self.assertEqual(j["argv"][:1], job["argv"])
                self.assertIn("MOZ_LOG=timestamp,Focus:4,FocusNavigation:4", j["argv"])
                self.assertFalse(any("MOZ_LOG_FILE" in arg for arg in j["argv"]))
                target = Path(j["argv"][j["argv"].index("--log-raw") + 1])
                target.write_text(json.dumps({"action": "process_output", "data": "D/Focus test"}) + "\n", encoding="utf-8")
                return {"outcomes": {case: "pass"}}
            with (patch.object(runner, "product_processes", return_value=[]),
                  patch.object(runner.cohort, "commands", side_effect=commands),
                  patch.object(runner, "run_job", side_effect=traced) as run):
                runner.trace_splitter_focus([result], args, [])
                self.assertEqual(run.call_count, 2)
            self.assertEqual(job["argv"], ["harness"])
            self.assertEqual(result["outcomes"][case], "fail")
            report = json.loads((root / "splitter-focus-trace/comparison.json").read_text())
            self.assertEqual(report["original"]["outcomes"][case], "fail")
            for label in ("product", "daily"):
                self.assertEqual(report["runs"][label]["result"]["outcomes"][case], "pass")
                self.assertEqual(report["runs"][label]["native_logs"][0]["bytes"], 13)

    def test_storage_control_must_be_independent_and_clean(self):
        case = runner.STORAGE_TEST
        companion = "browser/components/sessionstore/test/browser_scrollPositionsReaderMode.js"
        prior = "browser/components/sessionstore/test/browser_scrollPositions.js"
        cases = [prior, companion, case]
        result = self.batch(raw([]), cases=cases, discovery="matched", known_assertions=[],
                            storage_candidate=[runner.STORAGE_ASSERTION] * 2, start_order=cases.copy(),
                            outcomes={prior: "pass", companion: "pass", case: "fail"},
                            unexpected=[{"test": case, "subtest": runner.STORAGE_COUNT}])
        self.assertIsNotNone(runner.storage_match(result))
        self.assertIsNone(runner.storage_match({k: v for k, v in result.items() if k != "start_order"}))
        for sequence in (cases[::-1], cases[:-1], cases + cases[:1]):
            trace = raw([row for test in sequence for row in ran(test)])
            self.assertEqual(trace["start_order"], sequence)
            self.assertIsNone(runner.storage_match({**result, "start_order": trace["start_order"]}))
        for change in ({"exit": 1}, {"suite_end": False}, {"crashes": [{}]},
                       {"leaks": [{}]}, {"leak_total_count": 0}, {"teardown_survivors": [42]},
                       {"outcomes": dict.fromkeys(cases, "fail")}, {"storage_candidate": []}):
            self.assertIsNone(runner.storage_match({**result, **change}))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("daily", "product"):
                (root / name).mkdir()
                (root / name / "floorp").touch()
                (root / name / "libxul.so").write_bytes(b"same build")
            args = runner.argparse.Namespace(
                daily_floorp=root / "daily/floorp", floorp=root / "product/floorp",
                support=root, python=Path(sys.executable), batch_size=16,
                batch_timeout=20, output=root,
            )
            cohorts = [{"id": "sessionstore", "tests": cases}]
            with (patch.object(runner.cohort, "commands", return_value=[{"cases": cases}]) as commands,
                  patch.object(runner, "run_job", return_value=result) as control):
                accepted = runner.compare_storage(result, args, cohorts)
                self.assertEqual(commands.call_args.args[0][0]["tests"], cases)
                self.assertEqual(accepted["outcomes"][case], "pass")
                self.assertEqual(len(accepted["known_assertions"]), 2)
                self.assertEqual(result["outcomes"][case], "fail")
                args.output = root / "other"
                args.output.mkdir()
                control.return_value = {**result, "cases": cases[::-1], "start_order": cases[::-1]}
                self.assertIsNotNone(runner.storage_match(control.return_value))
                self.assertEqual(runner.compare_storage(result, args, cohorts)["outcomes"][case], "fail")
                args.output = root / "wrong-starts"
                args.output.mkdir()
                control.return_value = {**result, "start_order": cases[::-1]}
                self.assertEqual(runner.compare_storage(result, args, cohorts)["outcomes"][case], "fail")
                args.output = root / "bad-exit"
                args.output.mkdir()
                control.return_value = {**result, "exit": 1}
                rejected = runner.compare_storage(result, args, cohorts)
                self.assertEqual(rejected["outcomes"][case], "fail")
                (root / "daily/libxul.so").write_bytes(b"other build")
                with self.assertRaises(SystemExit):
                    runner.compare_storage(result, args, cohorts)

    def test_batch_level_evidence_gaps_fail_closed(self):
        record = raw([*ran(JOB["cases"][0]), *ran(JOB["cases"][1])])
        for overrides in ({"exit": 1}, {"exit": "timeout"}, {"suite_end": False},
                          {"teardown_survivors": [42]}, {"leaks": [{"bytes": 8}]},
                          {"crashes": [{"signature": "x"}]},
                          {"unplanned_tests": ["x.js"]}, {"leak_total_count": 0}):
            with self.subTest(overrides=overrides):
                self.assertEqual(runner.verdict([self.batch(record, **overrides)], 2)["verdict"], "FAIL")
        self.assertEqual(runner.verdict([self.batch(record)], 3)["verdict"], "FAIL")

    def test_child_process_leak_total_does_not_satisfy_parent_evidence(self):
        record = raw([
            *ran(JOB["cases"][0]), *ran(JOB["cases"][1]),
            {"action": "mozleak_total", "process": "tab", "bytes": 0, "threshold": 0, "objects": []},
            {"action": "suite_end"},
        ])
        batch = self.batch(record, leak_total_count=record["leak_total_count"])
        self.assertEqual(batch["leak_total_count"], 0)
        self.assertEqual(runner.verdict([batch], 2)["verdict"], "FAIL")
        self.assertEqual(runner.verdict([self.batch(None)], 2)["counts"], {"unexecuted": 2})

    def test_leakcheck_mirrors_mozlog_thresholds(self):
        cases = [*ran(JOB["cases"][0]), *ran(JOB["cases"][1])]
        total = {"action": "mozleak_total", "process": "default", "objects": []}
        for row, failed in (
            ({**total, "bytes": 0, "threshold": 0}, False),
            ({**total, "bytes": 8, "threshold": 0}, True),
            ({**total, "bytes": 8, "threshold": 100}, False),
            ({**total, "bytes": None, "threshold": 0}, True),
            ({**total, "bytes": None, "threshold": 0, "induced_crash": True}, False),
            ({**total, "bytes": None, "threshold": 0, "ignore_missing": True}, False),
        ):
            with self.subTest(row=row):
                record = raw([*cases, row, {"action": "suite_end"}])
                self.assertEqual(bool(record["leaks"]), failed)
                self.assertEqual(bool(record["leak_warnings"]), not failed and bool(row["bytes"]))

    def test_leakcheck_error_fails_even_with_zero_byte_total(self):
        error = {"action": "log", "level": "ERROR",
                 "message": "TEST-UNEXPECTED-FAIL | leakcheck | default process: negative leaks caught!"}
        record = raw([
            *ran(JOB["cases"][0]), *ran(JOB["cases"][1]), error,
            {"action": "mozleak_total", "process": "default", "bytes": 0, "threshold": 0},
            {"action": "suite_end"},
        ])
        self.assertEqual(record["leaks"], [error])
        batch = self.batch(record, leaks=record["leaks"], leak_total_count=record["leak_total_count"])
        self.assertEqual(runner.verdict([batch], 2)["verdict"], "FAIL")
