# SPDX-License-Identifier: MPL-2.0

import importlib.util
from itertools import product
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

spec = importlib.util.spec_from_file_location("verify_run", Path(__file__).with_name("verify-run.py"))
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

POLICIES = [
    ("FindbarPlacement", "findbar_placement"),
    ("MultirowNewtabPlacement", "multirow_newtab"),
    ("ForwardButtonVisibility", "forward_button_visibility"),
    ("BackButtonVisibility", "back_button_visibility"),
    ("TabStripWheelGuard", "tab_strip_wheel_guard"),
]


class VerifyRunTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.run_dir = Path(temp.name).resolve()
        self.matrix = self.run_dir / "feature-host.yaml"
        self.case = dict(id="UNIT-01", spec="verify", approach="observe", automation="auto", priority="P0", tier="L0")
        self.matrix_data = dict(area="feature-host", target=dict(featureCheck=["observe host"]), items=[self.case])
        self.write_matrix()
        evidence = self.run_dir / "evidence"
        evidence.mkdir()
        (evidence / "run.log").write_text("one assertion passed", encoding="utf-8")
        self.row = dict(id="UNIT-01", tier="L0", verdict="pass", durationSec=0.2, ts="2026-01-01T00:00:00Z",
                        notes="assertion passed", evidence=["evidence/run.log"])
        self.write_rows(self.row)
        self.counts = dict.fromkeys(gate.VERDICTS, 0)
        self.counts["pass"] = 1
        self.summary = dict(area="feature-host", sourceCommit="a" * 40, buildId="1234",
                            featureCheckEvidence="evidence/run.log", counts=self.counts)
        self.write_summary()
        (self.run_dir / "report.md").write_text("One pass", encoding="utf-8")

    def write_matrix(self):
        self.matrix.write_text(yaml.safe_dump(self.matrix_data), encoding="utf-8")

    def write_summary(self):
        (self.run_dir / "summary.json").write_text(json.dumps(self.summary), encoding="utf-8")

    def write_rows(self, *rows):
        (self.run_dir / "verdicts.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

    def verify(self, **kwargs):
        return gate.verify_run(self.matrix, self.run_dir, **kwargs)

    def test_matching_evidence_and_source(self):
        self.assertEqual(self.verify(expect_source="a" * 40), (self.counts, []))
        with self.assertRaisesRegex(ValueError, "revision"):
            self.verify(expect_source="b" * 40)

    def test_incomplete_or_duplicate_ledger(self):
        for rows in ([], [self.row, self.row], [dict(self.row, id="FH-99")]):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                self.write_rows(*rows)
                self.verify()

    def test_rejects_weak_or_unrelated_evidence(self):
        (self.run_dir / "evidence" / "empty.log").touch()
        for name in ("", "report.md", "evidence/../report.md", "evidence/missing.log", "evidence/empty.log"):
            with self.subTest(name=name), self.assertRaises((ValueError, FileNotFoundError)):
                self.write_rows(dict(self.row, evidence=[name]))
                self.verify()
        for changed in (dict(notes=" "), dict(tier="L2"), dict(ts="2026-01-01"), dict(durationSec=-1)):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                self.write_rows(dict(self.row, **changed))
                self.verify()

    def test_duplicate_matrix_key_or_id(self):
        self.matrix_data["items"].append(self.case)
        self.write_matrix()
        with self.assertRaisesRegex(ValueError, "duplicate matrix id"):
            self.verify()
        with self.matrix.open("a", encoding="utf-8") as handle:
            handle.write("area: feature-host\n")
        with self.assertRaisesRegex(ValueError, "duplicate key"):
            self.verify()

    def test_summary_must_account_for_every_outcome(self):
        self.counts["pass"] = True
        self.write_summary()
        with self.assertRaisesRegex(ValueError, "counts"):
            self.verify()
        self.counts["pass"] = 2
        self.write_summary()
        with self.assertRaisesRegex(ValueError, "counts"):
            self.verify()

    def test_selected_ids_do_not_count_as_full_coverage(self):
        self.matrix_data["items"].append(dict(self.case, id="FH-02"))
        self.write_matrix()
        self.assertEqual(self.verify(scope="UNIT-01")[1], [])
        with self.assertRaisesRegex(ValueError, "missing verdicts"):
            self.verify()
        for scope in ("UNIT-01,UNIT-01", "FH-03"):
            with self.subTest(scope=scope), self.assertRaisesRegex(ValueError, "selection"):
                self.verify(scope=scope)

    def test_unavailable_build_can_only_produce_a_blocked_run(self):
        self.summary["buildId"] = None
        self.write_summary()
        with self.assertRaisesRegex(ValueError, "buildId"):
            self.verify()
        self.write_rows(dict(self.row, verdict="blocked", notes="no matching build"))
        self.counts.update({"pass": 0, "blocked": 1})
        self.write_summary()
        self.assertEqual(self.verify()[1], ["UNIT-01 blocked"])

    def test_build_probe_provides_core_startup_controls(self):
        probe = Path(__file__).with_name("feature-host-gates.mjs")
        for name, pref in POLICIES:
            check = name[0].lower() + name[1:] + "ExperimentEnabled"
            (self.run_dir / (name + ".sys.mjs")).write_text(f"""
                const enabled = !Services.appinfo.inSafeMode &&
                    !Services.prefs.getBoolPref("nora.featureHost.disableOnStartup", false) &&
                    Services.prefs.getBoolPref("nora.dev.{pref}_feature", false);
                export const {check} = () => enabled;
            """, encoding="utf-8")
        for guard in ("normal", "safe-mode", "disable-on-startup"):
            with self.subTest(guard=guard):
                result = subprocess.check_output(
                    ["node", probe, "--probe", self.run_dir, "test", "test", "31", guard], text=True)
                row = json.loads(result)
                self.assertEqual(row["guard"], guard)
                self.assertEqual(row["before"], [guard == "normal"] * len(POLICIES))
                self.assertEqual(row["after"], row["before"])
                self.assertTrue(row["passed"])

    def test_build_gate_requires_all_features_and_startups(self):
        self.case["id"] = "FH-01"
        self.write_matrix()
        raw = "evidence/FH-01.json"
        self.write_rows(dict(self.row, id="FH-01", evidence=[raw]))
        entries, prefs = zip(*POLICIES)
        modes = ["dev", "test", "stage", "production"]
        report = dict(passed=True, features=[f"nora.dev.{p}_feature" for p in prefs],
                      builds=[dict(buildMode=m, entrySha256={e + ".sys.mjs": "a" * 64 for e in entries})
                              for m in modes], results=[])
        for mode, startup in product(modes, ["dev", "test", "production"]):
            for inputs in product([False, True], repeat=len(prefs)):
                values = [m and mode in ("dev", "test") and startup != "production" for m in inputs]
                report["results"].append(dict(buildMode=mode, startup=startup, inputs=inputs, guard="normal",
                                              expected=values, before=values, after=values, passed=True))
            for guard in ("safe-mode", "disable-on-startup"):
                values = [False] * len(prefs)
                report["results"].append(dict(buildMode=mode, startup=startup, inputs=[True] * len(prefs),
                                              guard=guard, expected=values, before=values, after=values, passed=True))

        def archive(data):
            (self.run_dir / raw).write_text(json.dumps(data), encoding="utf-8")

        archive(report)
        self.assertEqual(self.verify()[1], [])
        rows = report["results"]
        for changed in (dict(features=report["features"][:-1]), dict(results=rows[:-1]),
                        dict(results=rows[:-1] + [rows[0]]),
                        dict(results=[dict(rows[0], before=[False] * (len(prefs)-1) + [True])] + rows[1:]),
                        dict(results=[dict(row, guard="normal") if row["guard"] == "safe-mode" else row for row in rows]),
                        dict(results=[dict(rows[0], after=[True] * len(prefs))] + rows[1:])):
            with self.subTest(changed=list(changed)), self.assertRaisesRegex(ValueError, "build gate results"):
                archive(report | changed)
                self.verify()

    def test_m3e_aggregate_rejects_a_false_pass(self):
        self.case["id"] = "FH-19"
        self.write_matrix()
        raw = "evidence/FH-19-acceptance.json"
        (self.run_dir / raw).write_text(json.dumps(dict(schemaVersion=1, passed=True,
            runId="partial", completedAt="2026-01-01T00:00:00Z", runFailure=None, cases=[],
            launchFailures=[], sharedProfileBefore=None, sharedProfileAfter=None, cleanup={})), encoding="utf-8")
        self.write_rows(dict(self.row, id="FH-19", evidence=[raw]))
        with self.assertRaisesRegex(ValueError, "M3e did not confirm"):
            self.verify()

    def test_manual_and_blocker_verdicts_stay_visible(self):
        self.case["priority"] = "P1"
        self.write_matrix()
        self.counts.update({"pass": 0, "manual-required": 1})
        self.write_summary()
        self.write_rows(dict(self.row, verdict="manual-required"))
        self.assertEqual(self.verify()[1], ["UNIT-01 manual-required"])
        self.assertEqual(self.verify(require_pass="P0")[1], [])
        self.case["blocker"] = True
        self.write_matrix()
        self.assertEqual(self.verify(require_pass="P0")[1], ["UNIT-01 manual-required"])
        self.case.update(priority="P0", blocker=False)
        self.write_matrix()
        self.assertEqual(self.verify(require_pass="P0")[1], ["UNIT-01 manual-required"])


if __name__ == "__main__":
    unittest.main()
