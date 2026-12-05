import importlib.util
import json
from pathlib import Path
import sys
import tempfile
from unittest import TestCase
from unittest.mock import patch

BRIDGE = Path(__file__).resolve().parents[1] / "qa" / "native-bridge"
sys.path.insert(0, str(BRIDGE))
SPEC = importlib.util.spec_from_file_location("run_product_cohort", BRIDGE / "run_product_cohort.py")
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
