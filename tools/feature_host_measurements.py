#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Summarize repeated full-catalog bundled startup traces on the same build.

Run feature_host_startup_acceptance.ts --bundled-test --default-modules
--tabs-per-window=64 repeatedly under identical conditions. Supply the trace.json
files in run order. A sample's run number is one-based. No physical input,
end-to-end paint latency, release readiness or budget compliance is inferred.
"""
import argparse
from collections import Counter, defaultdict
import json
import math
from pathlib import Path

BOOTS = ("seed", "baseline", "single", "all", "live-update", "mixed-update",
         "mixed-restart", "regular", "disabled", "bypass")


def require(ok):
    if not ok:
        raise ValueError("Incomplete or incompatible startup evidence")


def stats(samples):
    ordered = sorted(samples)
    n = len(ordered)
    require(n > 0)
    return dict(count=n, p50=ordered[(n-1)//2][0], p95=ordered[(95*n-1)//100][0],
                maximum=ordered[-1][0], maximumRun=ordered[-1][1])


def summarize(traces):
    seen = set()
    groups = defaultdict(list)
    reference = None
    timing_keys = None
    for run, trace in enumerate(traces, 1):
        def record(metric, value):
            require(type(value) in (int, float) and 0 <= value < math.inf)
            groups[metric].append((value, run))

        nonce = trace["runNonce"]
        require(nonce and nonce not in seen)
        seen.add(nonce)
        require(trace["schemaVersion"] == 1 and trace["failure"] is None and
                not trace["sourceStatus"] and trace["assertions"] and
                all(a["passed"] is True for a in trace["assertions"]))
        scenarios = trace["scenarios"]
        require(tuple(s["boot"] for s in scenarios) == BOOTS)
        build = trace["runtimeBuildId"]
        launches = trace["runtimeLaunches"]
        require(build and build == trace["runtimeExpectedBuildId"] and len(launches) == len(BOOTS)
                and all(r["buildId"] == build for r in launches))
        signature = (trace["sourceCommit"], trace["runtimeLockSha256"],
                     trace["runtimeInstalledLockSha256"], build, scenarios[0]["buildID2"],
                     scenarios[0]["environment"], scenarios[0]["tabsPerWindow"])
        require(all(signature) and (reference is None or reference == signature))
        reference = signature
        for s in scenarios:
            boot = s["boot"]
            require((s["buildID2"], s["environment"], s["tabsPerWindow"]) == signature[-3:] and
                    s["loader"] == "bundled" and s["mode"] == "test" and
                    any("unfiltered catalog" in c for c in s["checks"]))
            # Preserve pre-instrumentation traces as a separate dataset.
            # Never infer startup from the driver's connection timestamp.
            timing = s.get("timing")
            keys = frozenset(timing) if timing is not None else frozenset()
            if timing_keys is None:
                timing_keys = keys
            require(keys == timing_keys)
            if timing is not None:
                require(len(timing["menuReadyMs"]) == 2)
                if boot != "seed":
                    for label, value in zip(("firstMenuMs", "bothMenusMs"), timing["menuReadyMs"]):
                        record(boot + "." + label, value)
                    for label in ("firstPaintMs", "sessionRestoredMs", "verifiedTabSelectionByMs"):
                        if label in timing:
                            record(boot + "." + label, timing[label])
                    require(timing["menuReadyMs"][0] <= timing["menuReadyMs"][1]
                            <= timing["verifiedTabSelectionByMs"])
                    phases = [row["phase"] for row in timing["lazy"]]
                    expected_phases = [p for p in ("restore", "healthy", "final") for _ in range(2)]
                    require(phases == (expected_phases if reference[-1] > 2 else []))
                    for row in timing["lazy"]:
                        record(boot + "." + row["phase"] + ".selectionToLoadedMs", row["selectionToLoadedMs"])
            expected = {"live-update": (8, 0), "mixed-update": (8, 0), "regular": (18, 10)}
            counts = Counter()
            for sample in s["wheel"]:
                active = sample["active"]
                require(type(active) is bool and sample["source"] == "synthetic-chrome" and sample["hits"] == 1)
                counts[active] += 1
                record(boot + (".guardOnMs" if active else ".guardOffMs"), sample["ms"])
            require((counts[True], counts[False]) == expected.get(boot, (0, 0)))
            if boot == "regular":
                # Health polls vary with elapsed time. Validate the same
                # per-owner registration and retirement counts as the driver.
                owners = {row["id"] for row in s["samples"]}
                require(len(owners) == 6 and len(s["ipc"]) <= 512)
                for op, count in (("Attach", 2), ("Stop", 1)):
                    require(Counter(i["id"] for i in s["ipc"] if i["op"] == op)
                            == dict.fromkeys(owners, count))
                require(any(i["op"] == "Health" for i in s["ipc"]))
                for sample in s["ipc"]:
                    require(sample["id"] in owners and sample["op"] in ("Attach", "Stop", "Health"))
                    record("ipc." + sample["op"] + "Ms", sample["ms"])
            if boot in ("baseline", "regular"):
                for phase, label in [("baseline", "start"), ("after forced collection", "collected")]:
                    selected = [r for r in s["snapshots"] if r["phase"] == phase]
                    require(len(selected) == 1)
                    record(boot + "." + label + "ParentBytes", selected[0]["parentBytes"])
    require(reference is not None)
    return dict(runs=len(seen), hardwareVerified=False, tabsPerWindow=reference[-1],
                metrics={key: stats(groups[key]) for key in sorted(groups)})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trace", type=Path, nargs="+")
    args = parser.parse_args()
    try:
        print(json.dumps(summarize(json.loads(p.read_bytes()) for p in args.trace), indent=2))
    except (KeyError, ValueError, TypeError, OSError, IndexError):
        parser.error("Use distinct complete traces from one clean bundled full-catalog build")
