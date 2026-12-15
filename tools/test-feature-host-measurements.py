# SPDX-License-Identifier: MPL-2.0
"""Negative controls for the diagnostic-only startup summary."""
import unittest

from feature_host_measurements import BOOTS, stats, summarize


def fixture(nonce):
    scenarios = []
    for boot in BOOTS:
        samples = {"regular": [True]*18 + [False]*10, "live-update": [True]*8,
                   "mixed-update": [True]*8}.get(boot, [])
        ops = ["Health"]*17 + ["Attach"]*12 + ["Stop"]*6 if boot == "regular" else []
        scenarios.append(dict(boot=boot, loader="bundled", mode="test", tabsPerWindow=64,
                              checks=["uses unfiltered catalog"], buildID2="assembly", environment="linux",
                              snapshots=[dict(phase=phase, parentBytes=100) for phase in
                                         ("baseline", "after forced collection")],
                              wheel=[dict(active=b, source="synthetic-chrome", hits=1, ms=1) for b in samples],
                              samples=[dict(id=i) for i in range(6)],
                              ipc=[dict(op=op, ms=2, id=i%6) for i, op in enumerate(ops)]))
    return dict(runNonce=nonce, sourceStatus="", sourceCommit="commit", runtimeBuildId="runtime",
                runtimeExpectedBuildId="runtime", runtimeLockSha256="lock", runtimeInstalledLockSha256="installed",
                schemaVersion=1, failure=None, assertions=[dict(passed=True)], scenarios=scenarios,
                runtimeLaunches=[dict(buildId="runtime") for _ in BOOTS])


class TestMeasurements(unittest.TestCase):
    def test_nearest_rank_and_slowest_run(self):
        self.assertEqual(stats([(i, i) for i in range(1, 21)]),
                         dict(count=20, p50=10, p95=19, maximum=20, maximumRun=20))
        second = fixture("b")
        second["scenarios"][7]["ipc"][0]["ms"] = 30
        result = summarize([fixture("a"), second])
        self.assertFalse(result["hardwareVerified"])
        self.assertEqual(result["metrics"]["ipc.HealthMs"]["maximumRun"], 2)
        self.assertEqual(result["metrics"]["regular.guardOffMs"]["count"], 20)

    def test_process_and_tab_clocks_are_separate(self):
        trace = fixture("a")
        for s in trace["scenarios"]:
            s["timing"] = dict(menuReadyMs=[100, 150], firstPaintMs=200, verifiedTabSelectionByMs=300,
                               lazy=[dict(phase=p, selectionToLoadedMs=55) for p in
                                     ("restore", "healthy", "final") for _ in range(2)])
        result = summarize([trace])["metrics"]
        self.assertEqual(result["all.bothMenusMs"]["maximum"], 150)
        self.assertEqual(result["single.restore.selectionToLoadedMs"]["count"], 2)
        with self.assertRaises(ValueError):
            summarize([trace, fixture("b")])
        trace["scenarios"][1]["timing"]["lazy"].pop()
        with self.assertRaises(ValueError):
            summarize([trace])

    def test_health_sampling_varies_but_ownership_cannot(self):
        trace = fixture("a")
        ipc = trace["scenarios"][7]["ipc"]
        ipc.append(dict(op="Health", ms=2, id=0))
        self.assertEqual(summarize([trace])["metrics"]["ipc.HealthMs"]["count"], 18)
        ipc[-2]["id"] = ipc[-3]["id"]
        with self.assertRaises(ValueError):
            summarize([trace])

    def test_reject_incomplete_and_mixed_runs(self):
        for change in ({"runNonce": "a"}, {"sourceStatus": "dirty"}, {"failure": "failed"},
                       {"assertions": [{"passed": False}]}, {"runtimeBuildId": "other"},
                       {"sourceCommit": "changed"}, {"scenarios": []}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                summarize([fixture("a"), dict(fixture("b"), **change)])

    def test_reject_substitution_and_missing_samples(self):
        for change in ({"mode": "dev"}, {"tabsPerWindow": 2}, {"buildID2": "different"},
                       {"checks": []}, {"ipc": []}, {"wheel": []}, {"snapshots": []}):
            second = fixture("b")
            second["scenarios"][7].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                summarize([fixture("a"), second])
        for change in ({"ms": True}, {"ms": float("nan")}, {"ms": -1}, {"source": "physical"}):
            trace = fixture("a")
            trace["scenarios"][7]["wheel"][0].update(change)
            with self.assertRaises(ValueError):
                summarize([trace])


if __name__ == "__main__":
    unittest.main()
