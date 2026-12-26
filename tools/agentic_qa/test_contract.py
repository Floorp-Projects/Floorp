# SPDX-License-Identifier: MPL-2.0
"""Synthetic contract fixtures. No result here counts as a browser or reviewer run."""

import base64
from copy import deepcopy
import json
from pathlib import Path
import struct
import tempfile
import unittest
import zlib

from cases import OPERATIONS, PR, STABLE, discover
from contract import aggregate, binding, canonical, check_plan, digest, png, proof_file, read_json, record
from contract import CHECKPOINTS, CHECKPOINT_VIEWS, check_views, check_stages, history_checkpoints, daylight_proof
from test_cases import FILES, PATHS, TRACKED


TARGET = "linux-x64"
HEAD, BASE = "a" * 40, "b" * 40
RUN, ATTEMPT = 888, 2


def plan_for(mode="pr"):
    items = [item for item in discover(FILES, PATHS) if mode in item["modes"]]
    builds = {}
    for i, target in enumerate(sorted(PR if mode == "pr" else STABLE)):
        builds[target] = dict(head=HEAD, target=target, run=RUN, attempt=ATTEMPT, artifact=100 + i,
                              digest=digest(target), version="160.0", floorp_version="12.22.0",
                              build_id="20261201000000")
        if mode == "stable":
            builds[target].update(
                sha256=digest([target, HEAD]),
                previous=dict(head=BASE, asset=200 + i, sha256=digest([target, BASE]),
                              version="159.0", floorp_version="12.21.4", build_id="20261101000000"),
            )
    audit = dict(head=HEAD, approved=True, findings=[], digest=digest(items), candidates=digest(builds))
    if mode == "pr":
        audit.update(review_id=456)
    else:
        audit.update(author="writer", reviewer="auditor")
    return dict(schema=1, mode=mode, run=RUN, attempt=ATTEMPT, head=HEAD, base=BASE, pr=123, pr_author=567,
                source_run=RUN, review_id=audit.get("review_id"), order=[c["key"] for c in items],
                candidates=builds, cases=items, audit=audit, executor="operator")


def screenshot(color=0, pixels=None):
    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))

    header = struct.pack(">2I5B", 64, 64, 8, 0, 0, 0, 0)
    if pixels is None:
        pixels = zlib.compress((b"\0" + bytes([color]) * 64) * 64)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", pixels) + chunk(b"IEND", b"")


def simulated_case(root, item, build, index, plan):
    def boot(product):
        prior = product["head"] == BASE
        return {"boot": dict(
            version=product["version"], build_id=product["build_id"], platform_id=product["build_id"],
            floorp_version=product["floorp_version"],
            build_id2=f"5670e7fe-d9a4-488c-beb6-814ed899e9f{int(prior)}",
            abi="aarch64" if build["target"].endswith("arm64") else "x86_64",
        )}

    steps = item["steps"]
    events = [boot(build["previous"] if "update" in steps else build)]
    evidence = []
    measured = deepcopy(item["expect"])
    if item["automation"] == "generated":
        for step in steps:
            if step["op"] == "restart":
                events.extend([{"exit": 0}, boot(build)])
        evidence = [f"{index}-s{i}.png" for i in range(len(steps))]
        for i, name in enumerate(evidence):
            (root / name).write_bytes(screenshot(index * 10 + i))
        measured = dict(measured, captures={f"s{i}": n for i, n in enumerate(evidence)})
    for offset, step in enumerate(steps if item["automation"] == "auto" else [], start=1):
        if step in ("restart", "update"):
            events.extend([{"exit": 0}, {"session_sha256": digest([index, offset])}, boot(build)])
        events.append({"step": step, "observed": {name: True for name in OPERATIONS[step]}})
        if step == "pwa-cancel":
            evidence.append(f"{index}-prompt.png")
            (root / evidence[-1]).write_bytes(screenshot(index * 10 + offset + 1))
            events[-1].update(navigation="menu", viewport_css_px=1024, prompt=evidence[-1])
        if step == "recent-backup":
            evidence.append(f"{index}-page.png")
            (root / evidence[-1]).write_bytes(screenshot(index * 10 + offset + 1))
            events[-1].update(navigation="menu", viewport_css_px=1024, page=evidence[-1],
                              cached_before_save="first", backup_sha256=digest([index, offset]), backup_click_ms=123,
                              history=dict(matches=1, url="last", entries=["first", "last"], index=2))
        if offset == len(steps) or steps[offset] in ("restart", "update"):
            evidence.append(f"{index}-{offset}.png")
            (root / evidence[-1]).write_bytes(screenshot(index * 10 + offset))
    events.append({"exit": 0})
    if "restore" in steps:
        events.append({"consumed_sha256": next(e["session_sha256"] for e in events if "session_sha256" in e)})
    screens = {name: proof_file(root, name) for name in evidence}
    evidence.append(f"{index}.json")
    row = dict(key=item["key"], observed=measured, duration_ms=1234, status="pass",
               evidence=evidence, version=build["version"], build_id=build["build_id"])
    proof = digest(binding(plan, build["target"], item))
    (root / evidence[-1]).write_bytes(canonical(dict(row, binding=proof, screens=screens, steps=steps, events=events)))
    return row


def simulated_outage(root, item, plan, target, name):
    row = dict(key=item["key"], status="blocked", reason="environment", observed={}, duration_ms=1,
               evidence=[name], version="", build_id="")
    log = dict(row, steps=item["steps"], events=[{"blocked": "no-display"}], screens={},
               binding=digest(binding(plan, target, item)))
    (root / name).write_bytes(canonical(log))
    return row


class PlanTest(unittest.TestCase):
    def test_infrastructure_requires_both_signed_scope_and_measurements(self):
        from design_schema import INFRASTRUCTURE
        plan = plan_for()
        audit = plan["audit"]
        audit["design"] = dict(infrastructure=list(INFRASTRUCTURE))
        proof = dict(run=1, attempt=1, artifact=42, tree="a" * 40)
        for invalid in (None, {}, dict(proof, attempt=True), dict(proof, tree=""), dict(proof, extra=1)):
            audit["infrastructure"] = invalid
            with self.assertRaisesRegex(ValueError, "signed infrastructure"):
                check_plan(plan, digest(plan), RUN, ATTEMPT)
        audit["infrastructure"] = proof
        check_plan(plan, digest(plan), RUN, ATTEMPT)
        del audit["design"]
        with self.assertRaisesRegex(ValueError, "signed infrastructure"):
            check_plan(plan, digest(plan), RUN, ATTEMPT)

    def test_panel_restart_requires_three_clean_launches_and_exact_post_restart_state(self):
        from contract import check_proof
        item = TRACKED["panel-sidebar.preference-roundtrip"]
        plan = plan_for("stable")
        plan["cases"].append(item)
        plan["order"].append(item["key"])
        plan["audit"]["digest"] = digest(plan["cases"])
        check_plan(plan, digest(plan), RUN, ATTEMPT)
        for target in sorted(STABLE):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                row = simulated_case(root, item, plan["candidates"][target], 0, plan)
                identity = binding(plan, target, item)
                record(plan, target, [row], root)
                check_proof(row, item, root, set(), {}, identity)
                log = read_json(root / "0.json")
                for mutation in ("missing-boot", "wrong-state"):
                    altered, result = deepcopy(log), deepcopy(row)
                    if mutation == "missing-boot":
                        del altered["events"][2:4]
                    else:
                        for data in (altered, result):
                            data["observed"]["trace"][4]["actual"]["panelEnabled"] = True
                    (root / "0.json").write_bytes(canonical(altered))
                    result["evidence"]["0.json"] = proof_file(root, "0.json")
                    with self.assertRaises(ValueError):
                        check_proof(result, item, root, set(), {}, identity)

    def test_frozen_plan_and_current_execution(self):
        plan = plan_for()
        expected = digest(plan)
        check_plan(plan, expected, RUN, ATTEMPT)
        for stamp, run, attempt in ((expected, 887, ATTEMPT), (expected, RUN, 1), ("0" * 64, RUN, ATTEMPT)):
            with self.subTest(run=run, attempt=attempt), self.assertRaises(ValueError):
                check_plan(plan, stamp, run, attempt)

    def test_audit_is_required_for_this_exact_matrix(self):
        for patch in ({"head": BASE}, {"approved": False}, {"approved": 1}, {"findings": ["missing case"]},
                      {"review_id": 0}, {"digest": "0" * 64}, {"candidates": "1" * 64}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                plan = plan_for()
                plan["audit"].update(patch)
                check_plan(plan, digest(plan), RUN, ATTEMPT)

    def test_reject_incomplete_or_unrelated_inputs(self):
        for mutate in (
            lambda p: p.update(mode="trial"),
            lambda p: p["candidates"].pop(TARGET),
            lambda p: p["candidates"][TARGET].update(head=BASE),
            lambda p: p["candidates"][TARGET].update(target="windows-x64"),
            lambda p: p["candidates"][TARGET].update(artifact=True),
            lambda p: p["candidates"][TARGET].update(attempt=0),
            lambda p: p["candidates"][TARGET].update(digest="invalid"),
            lambda p: p["candidates"][TARGET].update(build_id="2026"),
            lambda p: p["cases"].pop(0),
            lambda p: p["cases"].append(p["cases"][0]),
        ):
            plan = plan_for()
            mutate(plan)
            plan["audit"].update(digest=digest(plan["cases"]), candidates=digest(plan["candidates"]))
            with self.subTest(mutate=mutate), self.assertRaises(ValueError):
                check_plan(plan, digest(plan), RUN, ATTEMPT)

    def test_signed_lineage_and_distinct_sessions(self):
        for mutate in (
            lambda p: p["audit"].update(reviewer="writer"),
            lambda p: p.update(executor="auditor"),
            lambda p: p["candidates"][TARGET].update(run=887),
            lambda p: p["candidates"][TARGET].update(attempt=1),
            lambda p: p["candidates"][TARGET].update(sha256=""),
            lambda p: p["candidates"][TARGET]["previous"].update(head=HEAD),
        ):
            plan = plan_for("stable")
            mutate(plan)
            plan["audit"]["candidates"] = digest(plan["candidates"])
            with self.subTest(mutate=mutate), self.assertRaises(ValueError):
                check_plan(plan, digest(plan), RUN, ATTEMPT)

    def test_order_and_provenance_cannot_disagree_with_audited_obligations(self):
        for mutate in (
            lambda p: p.update(order=[]),
            lambda p: p["order"].append(p["order"][0]),
            lambda p: p["order"].pop(),
            lambda p: p.update(review_id=789),
            lambda p: p.update(pr_author=True),
            lambda p: p.update(source_run=900),
            lambda p: p["cases"][0].update(targets=[TARGET]),
            lambda p: p["cases"][0].update(required=False),
            lambda p: p["cases"][0].update(steps=["startup"]),
            lambda p: p["candidates"][TARGET].update(attempt=ATTEMPT + 1),
            lambda p: p["candidates"][TARGET].update(artifact=p["candidates"]["windows-x64"]["artifact"]),
        ):
            plan = plan_for()
            mutate(plan)
            plan["audit"].update(digest=digest(plan["cases"]), candidates=digest(plan["candidates"]))
            with self.subTest(mutation=mutate), self.assertRaises(ValueError):
                check_plan(plan, digest(plan), RUN, ATTEMPT)


class GateTest(unittest.TestCase):
    def prepare(self, mode="pr", optional=False):
        self.plan = plan_for(mode)
        if optional:
            self.plan["cases"][-1]["required"] = False
        self.plan["audit"]["digest"] = digest(self.plan["cases"])
        check_plan(self.plan, digest(self.plan), RUN, ATTEMPT)
        temp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.roots = {}
        for target, build in self.plan["candidates"].items():
            folder = temp / target
            folder.mkdir()
            self.roots[target] = folder
            rows = [simulated_case(folder, case, build, i, self.plan) for i, case in enumerate(self.plan["cases"])
                    if case["automation"] == "auto" and target in case["targets"]]
            record(self.plan, target, rows, folder)
        self.folder = self.roots[TARGET]
        self.results = self.folder / "results.json"
        self.rows = read_json(self.results)

    def reject(self, rows):
        self.results.write_bytes(canonical(rows))
        with self.assertRaises(ValueError):
            aggregate(self.plan, self.roots)

    def test_complete_pr_and_stable(self):
        for mode, count in (("pr", 3), ("stable", 5)):
            with self.subTest(mode=mode):
                self.prepare(mode)
                report = aggregate(self.plan, self.roots)
                self.assertEqual(len(self.plan["candidates"]), count)
                self.assertEqual(len(report["results"]), sum(
                    len(set(i["targets"]) & self.plan["candidates"].keys()) for i in self.plan["cases"]))
                self.assertFalse(report["investigate"])

    def test_missing_duplicate_unplanned_or_unexecuted(self):
        self.prepare()
        with self.assertRaises(ValueError):
            aggregate(self.plan, {TARGET: self.folder})
        self.reject(self.rows[1:])
        self.reject(self.rows + self.rows[:1])
        self.reject([dict(self.rows[0], key="other.new"), *self.rows[1:]])
        for status in ("skipped", "cancelled", "manual-required", "blocked", "fail"):
            with self.subTest(status=status):
                self.reject([dict(self.rows[0], status=status), *self.rows[1:]])

    def test_optional_uncertainty_is_reported_but_a_regression_still_blocks(self):
        self.prepare(optional=True)
        optional = next(i for i in self.plan["cases"] if not i["required"])
        target = next(t for t in self.roots if t in optional["targets"])
        self.results = self.roots[target] / "results.json"
        self.rows = read_json(self.results)
        row = next(r for r in self.rows if r["key"] == optional["key"])
        row.update(status="blocked", observed={}, reason="environment")
        self.results.write_bytes(canonical(self.rows))
        report = aggregate(self.plan, self.roots)
        self.assertEqual(report["investigate"], [[target, row["key"], "blocked"]])
        row.update(status="fail", observed={"ready": False})
        self.reject(self.rows)

    def test_reject_stale_or_swapped_results(self):
        self.prepare()
        for field, value in (
            ("plan", "0" * 64), ("run", 887), ("attempt", 1), ("target", "windows-x64"),
            ("case_digest", "a" * 64), ("expect", {}), ("version", "159.0"),
            ("build_id", "20261101000000"), ("observed", {}), ("duration_ms", 0),
            ("observed", dict(self.rows[0]["expect"], ready=1)),
        ):
            with self.subTest(field=field):
                self.reject([dict(self.rows[0], **{field: value}), *self.rows[1:]])
        for key, value in (("artifact", 1234), ("digest", "a" * 64), ("head", BASE),
                           ("target", "windows-x64"), ("attempt", 1), ("run", 887)):
            with self.subTest(candidate_field=key):
                rows = deepcopy(self.rows)
                rows[0]["candidate"][key] = value
                self.reject(rows)

    def test_missing_altered_or_reused_evidence(self):
        self.prepare()
        image = next(name for name in self.rows[0]["evidence"] if name.endswith(".png"))
        log = next(name for name in self.rows[0]["evidence"] if name.endswith(".json"))
        for missing in (log, image):
            rows = deepcopy(self.rows)
            del rows[0]["evidence"][missing]
            self.reject(rows)
        rows = deepcopy(self.rows)
        other = rows[1]["evidence"]
        previous = next(n for n in other if n.endswith(".png"))
        second_log = next(n for n in other if n.endswith(".json"))
        original = read_json(self.folder / second_log)
        changed = deepcopy(original)
        other.pop(previous)
        other[image] = rows[0]["evidence"][image]
        changed["screens"] = {image: other[image]}
        changed["evidence"] = [image, second_log]
        (self.folder / second_log).write_bytes(canonical(changed))
        other[second_log] = proof_file(self.folder, second_log)
        self.results.write_bytes(canonical(rows))
        with self.assertRaisesRegex(ValueError, "Reused or altered evidence"):
            aggregate(self.plan, self.roots)
        (self.folder / second_log).write_bytes(canonical(original))
        (self.folder / image).write_bytes(screenshot(9))
        self.reject(self.rows)
        (self.folder / image).write_bytes(screenshot()[:-1] + b"x")
        self.rows[0]["evidence"][image] = proof_file(self.folder, image)
        current = read_json(self.folder / log)
        current["screens"][image] = self.rows[0]["evidence"][image]
        (self.folder / log).write_bytes(canonical(current))
        self.rows[0]["evidence"][log] = proof_file(self.folder, log)
        self.results.write_bytes(canonical(self.rows))
        with self.assertRaisesRegex(ValueError, "Invalid screenshot chunk"):
            aggregate(self.plan, self.roots)
        (self.folder / image).unlink()
        self.reject(self.rows)

    def test_rehashed_log_must_prove_the_audited_sequence(self):
        self.prepare()
        path = self.folder / "0.json"
        original = read_json(path)
        for mutate in (
            lambda log: log.update(binding="0" * 64),
            lambda log: log.update(screens={}),
            lambda log: log["evidence"].append(log["evidence"][0]),
            lambda log: log.update(status="fail"),
            lambda log: log.update(steps=["startup"]),
            lambda log: log.update(events=[]),
            lambda log: log["events"][0]["boot"].update(build_id="20261101000000"),
            lambda log: log["events"][0]["boot"].update(floorp_version="12.21.4"),
            lambda log: log["events"][0]["boot"].update(build_id2="5670e7fe-d9a4-488c-beb6-814ed899e9f3"),
            lambda log: log["events"][1]["observed"].update(ready=False),
            lambda log: log["events"].pop(2),
            lambda log: log["events"][-1].update(exit=1),
        ):
            with self.subTest(mutate=mutate):
                log = deepcopy(original)
                mutate(log)
                path.write_bytes(canonical(log))
                self.rows[0]["evidence"][path.name] = proof_file(self.folder, path.name)
                self.reject(self.rows)

    def test_substituted_screenshot_with_updated_result_hash(self):
        self.prepare()
        name = next(n for n in self.rows[0]["evidence"] if n.endswith(".png"))
        (self.folder / name).write_bytes(screenshot(120))
        self.rows[0]["evidence"][name] = proof_file(self.folder, name)
        self.reject(self.rows)

    def test_restart_and_update_must_consume_the_saved_session(self):
        self.prepare("stable")
        self.assertTrue({"common.session", "common.upgrade"} <= {r["key"] for r in self.rows})
        for row in self.rows:
            if row["key"] not in {"common.session", "common.upgrade"}:
                continue
            name = next(n for n in row["evidence"] if n.endswith(".json"))
            original = read_json(self.folder / name)
            sealed, = [e["session_sha256"] for e in original["events"] if "session_sha256" in e]
            self.assertEqual(original["events"][-1], {"consumed_sha256": sealed})
            # Retain every UI observation and the consumed file. Substitute
            # only the previous shutdown's digest and recompute the log hash.
            log = deepcopy(original)
            saved = next(e for e in log["events"] if "session_sha256" in e)
            saved["session_sha256"] = digest(["other session", sealed])
            (self.folder / name).write_bytes(canonical(log))
            row["evidence"][name] = proof_file(self.folder, name)
            self.results.write_bytes(canonical(self.rows))
            with self.assertRaisesRegex(ValueError, "session consumption evidence"):
                aggregate(self.plan, self.roots)
            for tail in ([], [{"consumed_sha256": "1" * 64}]):
                log = deepcopy(original)
                log["events"][-1:] = tail
                (self.folder / name).write_bytes(canonical(log))
                row["evidence"][name] = proof_file(self.folder, name)
                self.reject(self.rows)
            (self.folder / name).write_bytes(canonical(original))
            row["evidence"][name] = proof_file(self.folder, name)
        self.results.write_bytes(canonical(self.rows))
        self.assertFalse(aggregate(self.plan, self.roots)["investigate"])

    def test_reject_unsafe_or_ambiguous_files(self):
        self.prepare()
        for name in ("../image.png", "results.json", "/tmp/a.json"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                proof_file(self.folder, name)
        self.results.write_text('[{"status":"fail","status":"pass"}]')
        with self.assertRaises(ValueError):
            read_json(self.results)
        for invalid in (b"", screenshot()[:-12], screenshot() + b"extra"):
            with self.assertRaises(ValueError):
                png(invalid)

    def test_framing_and_crc_are_insufficient_for_a_screenshot(self):
        for pixels in (b"not pixels", zlib.compress(b"short"), zlib.compress(bytes(65 * 65)),
                       zlib.compress(bytes([5]) * 65 * 64), zlib.compress(bytes(65 * 64)) + b"extra"):
            with self.assertRaises(ValueError):
                png(screenshot(pixels=pixels))

    def test_screen_outage_cannot_be_overridden(self):
        self.prepare()
        self.rows[0].update(simulated_outage(self.folder, self.plan["cases"][0], self.plan, TARGET, "display.json"))
        self.reject(self.rows)
        with self.assertRaises(TypeError):
            aggregate(self.plan, self.roots, [{"status": "pass"}], [42])

    def checkpoint(self, key, target=TARGET, **fields):
        fields.update(target=target, screenshot=base64.b64encode(screenshot()).decode())
        data = dict(json.loads(json.dumps(fields), object_pairs_hook=tuple))
        from contract import DAYLIGHT
        if key in DAYLIGHT:
            check_views(key, data)
            if key in {"daylight.scheduled-delivery", "daylight.update-feed-publication"}:
                data["head"] = self.plan["head"]
            return {"stages": daylight_proof(key, data)}
        proof = {}
        if key in CHECKPOINTS:
            check_views(key, data)
            proof["stages"] = check_stages(key, data.get("stages"))
        if key in {"workspaces.reopen-recent-backup", "workspaces.upgrade-workspace-backup"}:
            proof["history"] = history_checkpoints(data, key)
        return proof

    def test_plan_limit_is_checked_before_publication(self):
        from contract import PLAN_LIMIT, write_plan
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "plan.json"
            plan = {"note": "x" * (PLAN_LIMIT - len(canonical({"note": ""})))}
            write_plan(path, plan)
            self.assertEqual(read_json(path), plan)
            with self.assertRaisesRegex(ValueError, "reader limit"):
                write_plan(path, {"note": plan["note"] + "x"})
            self.assertEqual(read_json(path), plan)

    def test_tracked_daylight_inventory_and_linux_only_controls(self):
        from contract import DAYLIGHT, daylight_checks

        expected = {
            "update-route": PR, "signed-full-update": PR, "full-mar-package": PR,
            "scheduled-delivery": {"linux-x64"}, "update-feed-publication": {"linux-x64"},
            "beta-train": {"linux-x64"},
            "product-isolation": PR, "elevated-channel": {"windows-x64"},
            "macos-channel": {"macos-arm64"},
        }
        self.assertEqual(set(DAYLIGHT), {"daylight." + name for name in expected})
        for name, targets in expected.items():
            case = TRACKED["daylight." + name]  # cases.local() reads the tracked YAML
            self.assertEqual(case["source"], ".github/daylight/_qa/cases.yaml")
            self.assertEqual(case["modes"], ["pr"])
            self.assertEqual(set(case["targets"]), targets)
            self.assertTrue(case["required"])
            self.assertEqual(case["automation"], "device")
        self.assertEqual(sum(map(len, expected.values())), 17)

        key = "daylight.signed-full-update"
        common = {"valid", "retry", "same", "older", "mismatch", "stable_mar",
                  "starlight_mar", "modified_mar", "stable_receives_daylight"}
        # Evaluate Linux first to expose accidental mutation of the shared inventory.
        for target in ("linux-x64", "windows-x64", "macos-arm64"):
            cpus = ["x86_64", "aarch64"] if target == "macos-arm64" else ["x86_64"]
            stages = {f"{cpu}.{stage}" for cpu in cpus for stage in common}
            actual = daylight_checks(key, target)
            if target == "linux-x64":
                for stage in ("x86_64.channel_missing", "x86_64.channel_foreign"):
                    stages.add(stage)
                    self.assertEqual(actual[stage], "UPDATE_SETTINGS_FILE_CHANNEL")
            self.assertEqual(set(actual), stages)
            self.assertEqual(set(DAYLIGHT[key]), common)

    def test_daylight_device_proof_requires_all_platform_records(self):
        from contract import DAYLIGHT, daylight_checks

        self.assertEqual(set(DAYLIGHT), {k for k in TRACKED if k.startswith("daylight.")})
        self.plan = plan_for()
        for key in DAYLIGHT:
            item = TRACKED[key]
            for target in item["targets"]:

                def verify(**fields):
                    return self.checkpoint(key, target, **fields)

                stages = {}
                for name, status in daylight_checks(key, target).items():
                    stages[name] = dict(status=status, artifact=77, input_sha256=digest("input"),
                                        log_sha256=digest(name), before=digest("original"),
                                        after=digest("updated" if status == "updated-once" else "original"))
                if key in {"daylight.scheduled-delivery", "daylight.update-feed-publication"}:
                    for stage in stages.values():
                        stage.update(source_head=self.plan["head"])
                if key == "daylight.scheduled-delivery":
                    stages["eligible"].update(reservations=1)
                    stages["failure"].update(rebuilds=0)
                    stages["resume"].update(uploads=5, replacements=0)
                    stages["published"].update(patches=1, downloads=6, assets=6, feed_writes=1, latest_changes=0)
                if key == "daylight.update-feed-publication":
                    for name in stages:
                        positive = name in {"initial", "race", "recovery"}
                        pushes = 2 if name == "race" else int(positive)
                        stages[name].update(push_attempts=pushes,
                                            published_commits=int(positive),
                                            endpoint_writes=4 * int(positive),
                                            linux_aarch64_writes=0, stable_writes=0)
                linux_update = key == "daylight.signed-full-update" and target == "linux-x64"
                if linux_update:
                    for suffix, channel in (("valid", "floorp-daylight"), ("channel_missing", "absent"),
                                            ("channel_foreign", "foreign"), ("retry", "floorp-daylight")):
                        launched = suffix in ("valid", "retry")
                        stages["x86_64." + suffix].update(
                            channel=channel, replacement_launched=launched, replacement_launches=int(launched),
                            profile_before=digest("marker"), profile_after=digest("marker"))
                else:
                    self.assertFalse({"x86_64.channel_missing", "x86_64.channel_foreign"} & stages.keys())
                views = {name: base64.b64encode(screenshot(i)).decode()
                         for i, name in enumerate(("baseline", "results"), 1)}
                with self.subTest(key=key, target=target):
                    self.assertEqual(verify(stages=stages, views=views)["stages"], stages)
                    if key == "daylight.scheduled-delivery":
                        for name, edit in (("manual", {"source_head": "0"*40}),
                                           ("resume", {"uploads": 6}), ("published", {"patches": True})):
                            with self.assertRaises(ValueError):
                                verify(stages=stages | {name: stages[name] | edit}, views=views)
                    if key == "daylight.update-feed-publication":
                        for name, edit in (("initial", {"push_attempts": 0}),
                                           ("race", {"push_attempts": 1}),
                                           ("initial", {"endpoint_writes": 5}),
                                           ("race", {"stable_writes": 1}),
                                           ("repeat", {"published_commits": 1})):
                            with self.assertRaises(ValueError):
                                verify(stages=stages | {name: stages[name] | edit}, views=views)
                    if key == "daylight.full-mar-package":
                        for stage in ("receipt_match", "signer_revision", "tree_digest",
                                      "helper_mode", "candidate_digest", "missing_receipt"):
                            self.assertIn(stage, stages)
                            with self.assertRaises(ValueError):
                                verify(stages={k: v for k, v in stages.items() if k != stage}, views=views)
                    for fields in ({}, {"views": views}, {"stages": stages}):
                        with self.assertRaises(ValueError):
                            verify(**fields)
                    first, second, *_ = stages
                    wrong_after = (stages[first]["before"] if stages[first]["status"] == "updated-once"
                                   else digest("unexpected"))
                    for edit in (dict(status="pass"), dict(artifact=0), dict(input_sha256=""),
                                 dict(log_sha256=stages[second]["log_sha256"]),
                                 dict(after=wrong_after)):
                        with self.assertRaises(ValueError):
                            verify(stages={**stages, first: {**stages[first], **edit}}, views=views)
                    for name in stages:
                        with self.assertRaises(ValueError):
                            verify(stages={k: v for k, v in stages.items() if k != name}, views=views)
                    if key == "daylight.signed-full-update":
                        if linux_update:
                            from itertools import combinations
                            controls = ("valid", "channel_missing", "channel_foreign", "retry")
                            for left, right in combinations(controls, 2):
                                reused = deepcopy(stages)
                                reused["x86_64." + right]["log_sha256"] = stages["x86_64." + left]["log_sha256"]
                                with self.subTest(reused=(left, right)), self.assertRaisesRegex(
                                        ValueError, "Repeated Daylight log"):
                                    verify(stages=reused, views=views)
                            for suffix in controls:
                                name = "x86_64." + suffix
                                row = stages[name]
                                other = "x86_64.valid" if suffix != "valid" else "x86_64.retry"
                                edits = [
                                    dict(channel="wrong"), dict(profile_after=digest("different")),
                                    dict(profile_before=digest("new"), profile_after=digest("new")),
                                    dict(input_sha256=digest("different")), dict(artifact=78),
                                    dict(before=digest("different")), dict(after=digest("different")),
                                    dict(status="early-channel-rejection"), dict(log_sha256="invalid"),
                                    dict(log_sha256=stages[other]["log_sha256"]),
                                    dict(replacement_launched=not row["replacement_launched"]),
                                    dict(replacement_launched=row["replacement_launches"]),
                                    dict(replacement_launches=row["replacement_launched"]),
                                    dict(replacement_launches=2), dict(replacement_launches=-1),
                                    dict(replacement_launches=1 - row["replacement_launches"]),
                                ]
                                for edit in edits:
                                    with self.subTest(stage=name, field=list(edit)), self.assertRaises(ValueError):
                                        verify(stages={**stages, name: row | edit}, views=views)
                                for field in row:
                                    partial = {k: v for k, v in row.items() if k != field}
                                    with self.subTest(stage=name, missing=field), self.assertRaises(ValueError):
                                        verify(stages={**stages, name: partial}, views=views)
                            forged = deepcopy(stages)
                            for row in forged.values():
                                if "profile_before" in row:
                                    row.update(profile_before="malformed", profile_after="malformed")
                            with self.assertRaises(ValueError):
                                verify(stages=forged, views=views)
                        stages["x86_64.retry"]["input_sha256"] = digest("unrelated")
                        with self.assertRaises(ValueError):
                            verify(stages=stages, views=views)
                    if key == "daylight.product-isolation" and target == "macos-arm64":
                        for cpu in ("aarch64", "x86_64"):
                            for action in ("password_restart", "usb_registration", "usb_sign_in"):
                                name = f"{cpu}.{action}"
                                bad = {**stages[name], "status": "no-prompt"}
                                with self.assertRaises(ValueError):
                                    verify(stages={**stages, name: bad}, views=views)
                    if key == "daylight.macos-channel":
                        for cpu in ("aarch64", "x86_64"):
                            for path in ("framework", "pending"):
                                stages[f"{cpu}.{path}_nil"]["status"] = "early-channel-rejection"
                        self.assertEqual(verify(stages=stages, views=views)["stages"], stages)

    def test_intermediate_checkpoints_are_required_and_bound(self):
        self.plan = plan_for("stable")
        for key, expected in CHECKPOINTS.items():
            item = TRACKED[key]
            stages = deepcopy(expected)
            if key == "workspaces.container-history":
                stages.update(saved_sha256="d"*64, reopened_sha256="d"*64)
            if key == "pwa.reset-deleted-container":
                stages.update(created_container=8, saved_container=8)
            views = {name: base64.b64encode(screenshot(i)).decode()
                     for i, name in enumerate(CHECKPOINT_VIEWS[key].split(), 3)}
            proof = {"stages": stages, "views": views}
            if key == "workspaces.upgrade-workspace-backup":
                proof["history"] = dict(click_ms=5000, saved_sha256="a"*64, reopened_sha256="a"*64,
                                        back=base64.b64encode(screenshot(1)).decode(),
                                        forward=base64.b64encode(screenshot(2)).decode())

            def verify(data):
                return [self.checkpoint(key, **data)]

            self.assertEqual(verify(proof)[0]["stages"], stages)
            first, second = list(views)[:2]
            for invalid in ({}, {**views, first: views[second]}, {**views, first: "AA=="},
                            {**views, first: base64.b64encode(screenshot()).decode()}):
                with self.assertRaises(ValueError):
                    verify(dict(proof, views=invalid))
            for field in stages:
                with self.subTest(case=key, field=field), self.assertRaises(ValueError):
                    verify(dict(proof, stages=dict(stages, **{field: None})))
            with self.assertRaises(ValueError):
                verify({})
            if "history" in proof:
                with self.assertRaises(ValueError):
                    verify({"stages": stages})
                with self.assertRaises(ValueError):
                    verify(dict(proof, history=dict(proof["history"], click_ms=5001)))

    def test_manual_reopen_needs_timing_record_and_three_distinct_views(self):
        self.plan = plan_for()
        item = TRACKED["workspaces.reopen-recent-backup"]
        history = dict(click_ms=5000, saved_sha256=HEAD[:1] * 64, reopened_sha256=HEAD[:1] * 64,
                       back=base64.b64encode(screenshot(1)).decode(),
                       forward=base64.b64encode(screenshot(2)).decode())

        stages_ok = dict(tabs=[["Settings", "Last"], ["Settings", "First"], ["Settings", "Last"]],
                         selected=["Last", "First", "Last"], index=[2, 1, 2],
                         behind=[["First"], [], ["First"]], ahead=[[], ["Last"], []],
                         back=[True, False, True], forward=[False, True, False])

        def verify(stages=stages_ok, **fields):
            return [self.checkpoint(item["key"], stages=stages, **fields)]

        self.assertEqual(verify(history=history)[0]["history"], dict(history, stages=stages_ok))
        for edit in (None, {}, dict(selected=["First", "First", "Last"]), dict(index=[2, 2, 2]),
                     dict(ahead=[[], [], []]), dict(behind=[["about:blank"], [], ["First"]]),
                     dict(forward=[False, True, True]), dict(back=[True]*3),
                     *(dict(tabs=[tabs]*3) for tabs in (["Last"], ["Settings", "Last", "Last"],
                                                       ["Settings", "Last", "about:blank"]))):
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                verify(history=history, stages=stages_ok | edit if edit else edit)
        with self.assertRaises(ValueError):
            verify()
        for key in history:
            with self.subTest(missing=key), self.assertRaises(ValueError):
                verify(history={k: v for k, v in history.items() if k != key})
        for edit in (dict(click_ms=0), dict(click_ms=True), dict(click_ms=5001),
                     dict(reopened_sha256="b" * 64), dict(back=history["forward"]),
                     dict(forward=base64.b64encode(screenshot()).decode()), dict(back="AAAA")):
            with self.subTest(change=edit), self.assertRaises(ValueError):
                verify(history=history | edit)
