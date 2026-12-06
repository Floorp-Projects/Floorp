"""Host-only checks for the original Firefox product cohort planner."""

import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
from unittest import TestCase

BRIDGE = Path(__file__).resolve().parents[1] / "qa" / "native-bridge"
SPEC = importlib.util.spec_from_file_location("product_cohort", BRIDGE / "product_cohort.py")
cohort = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cohort)


class TestProductCohort(TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.plan = json.loads(cohort.PLAN.read_text(encoding="utf-8"))
        self.fixture = copy.deepcopy(self.plan)
        for item in self.fixture["cohorts"]:
            manifest = self.root / item["manifest"]
            manifest.parent.mkdir(parents=True, exist_ok=True)
            for path in item["tests"]:
                (self.root / path).touch()
            raw = "".join(f'["{Path(path).name}"]\n' for path in item["tests"]).encode()
            manifest.write_bytes(raw)
            item["manifest_sha256"] = hashlib.sha256(raw).hexdigest()
        self.support = self.root / "support"
        for name in ("mochitest", "bin", "certs", "modules"):
            (self.support / name).mkdir(parents=True)
        (self.support / "mochitest/runtests.py").touch()
        self.product = self.root / "floorp"
        self.product.touch()

    def test_all_original_tests_once_in_serial_plan(self):
        cohorts = cohort.materialize(self.fixture, self.root)
        jobs = cohort.commands(
            cohorts, self.support, Path(sys.executable), self.product,
            self.root / "evidence", 16,
        )
        cases = [case for job in jobs for case in job["cases"]]
        self.assertEqual([len(c["tests"]) for c in self.plan["cohorts"]], [127, 92, 70])
        self.assertCountEqual(cases, [p for c in self.plan["cohorts"] for p in c["tests"]])
        self.assertEqual(len(set(cases)), 289)
        self.assertEqual(len(jobs), 20)
        self.assertFalse((self.root / "evidence").exists())
        for job in jobs:
            self.assertIn(str(self.product), job["argv"])
            prefs = [
                "extensions.getAddons.langpacks.url=data:;base64,eyJyZXN1bHRzIjpbXX0%3D",
                "floorp.notifications.enabled=false",
                "toolkit.shutdown.fastShutdownStage=0",
            ]
            if job["product_profile"] == "firefox-home":
                prefs.append(cohort.FIREFOX_HOME_PREF)
            for argv in (job["argv"], job["discovery_argv"]):
                self.assertEqual(
                    [value for option, value in zip(argv, argv[1:]) if option == "--setpref"],
                    prefs,
                )
            self.assertNotIn("--timeout", job["argv"])
            self.assertEqual(job["argv"][1], str(self.support / "mochitest/runtests.py"))
            self.assertEqual(job["argv"][-len(job["cases"]):], job["cases"])

    def test_plan_is_pinned_to_locked_runtime(self):
        lock = json.loads((cohort.PLAN.parents[3] / "floorp-runtime.lock.json").read_text(encoding="utf-8"))
        self.assertEqual(self.plan["source_runtime"], lock["source"]["commit"])

    def test_product_assembly_uses_release_version_file_contract(self):
        script = (BRIDGE / "product-assemble.sh").read_text(encoding="utf-8")
        self.assertIn('echo "$(cat ./noraneko/static/gecko/config/version.txt)@$(cat ./browser/config/version.txt)" > "${AUTOGEN_DIR}/version.txt"', script)
        self.assertIn('echo "$(cat ./noraneko/static/gecko/config/version_display.txt)@$(cat ./browser/config/version_display.txt)" > "${AUTOGEN_DIR}/version_display.txt"', script)
        self.assertLess(script.index("${AUTOGEN_DIR}/version.txt"), script.index("--with-version-file-path"))

    def test_shadow_runtime_builds_crashreporter_for_upstream_run_if(self):
        script = (BRIDGE / "product-build-runtime.sh").read_text(encoding="utf-8")
        self.assertIn("ac_add_options --enable-crashreporter", script)
        prefs = (cohort.PLAN.parents[3] / "static/gecko/pref/override.ini").read_text(encoding="utf-8")
        self.assertIn('breakpad.reportURL = ""', prefs)

    def test_shadow_runtime_test_staging_avoids_removed_firefox162_target(self):
        script = (BRIDGE / "product-build-runtime.sh").read_text(encoding="utf-8")
        self.assertIn("stage-config stage-mach stage-extensions", script)
        self.assertNotIn("stage-mochitest", script)

    def test_product_assembly_keeps_shadow_crashreporter_configuration(self):
        script = (BRIDGE / "product-assemble.sh").read_text(encoding="utf-8")
        copy_mozconfig = "cp .github/workflows/mozconfigs/linux-x86_64.mozconfig mozconfig"
        enable = "ac_add_options --enable-crashreporter"
        self.assertIn(enable, script)
        self.assertLess(script.index(copy_mozconfig), script.index(enable))
        self.assertLess(script.index(enable), script.index("./mach configure"))

    def test_experiments_default_endpoint_respects_nonlocal_automation(self):
        source = (
            cohort.PLAN.parents[3] /
            "browser-features/modules/modules/experiments/Experiments.sys.mts"
        ).read_text(encoding="utf-8")
        self.assertIn(
            'Services.env.get("MOZ_DISABLE_NONLOCAL_CONNECTIONS") === "1"', source,
        )
        guard = """    if (
      this.experimentsUrl === DEFAULT_EXPERIMENTS_URL &&
      nonLocalConnectionsDisabled()
    ) {
      return this;
    }
"""
        self.assertIn(guard, source)
        load_state = "this.forceEnrolledExperiments = this.loadForceEnrolledExperiments()"
        self.assertLess(source.index(load_state), source.index(guard))
        self.assertLess(
            source.index(guard),
            source.index("const timeoutMs = options.timeoutMs || 5000;"),
        )

    def test_changed_manifest_fails(self):
        (self.root / self.fixture["cohorts"][0]["manifest"]).write_text("")
        with self.assertRaisesRegex(ValueError, "manifest changed"):
            cohort.materialize(self.fixture, self.root)

    def test_unregistered_and_duplicate_entries_fail(self):
        cases = self.fixture["cohorts"][0]["tests"]
        cases.append(cases[-1])
        with self.assertRaisesRegex(ValueError, "duplicated"):
            cohort.materialize(self.fixture, self.root)
        cases.pop()
        cases.insert(0, "browser/components/tabbrowser/test/browser/tabs/browser_0000_not_registered.js")
        with self.assertRaisesRegex(ValueError, "not uniquely registered"):
            cohort.materialize(self.fixture, self.root)

    def test_missing_case_fails(self):
        (self.root / self.fixture["cohorts"][0]["tests"][0]).unlink()
        with self.assertRaises(FileNotFoundError):
            cohort.materialize(self.fixture, self.root)

    def test_runtime_binary_cannot_be_used_as_default_product(self):
        firefox = self.root / "firefox"
        firefox.touch()
        with self.assertRaisesRegex(ValueError, "explicit Floorp"):
            cohort.commands(
                self.fixture["cohorts"], self.support, Path(sys.executable),
                firefox, self.root / "evidence", 16,
            )

    def test_no_singleton_batch(self):
        cohorts = cohort.materialize(self.fixture, self.root)
        jobs = cohort.commands(
            cohorts, self.support, Path(sys.executable), self.product,
            self.root / "evidence", 14,
        )
        self.assertTrue(all(2 <= len(j["cases"]) <= 14 for j in jobs))
        self.assertCountEqual(
            [path for j in jobs for path in j["cases"]],
            [path for c in cohorts for path in c["tests"]],
        )
        self.assertTrue(all("--dump-tests" in j["discovery_argv"] for j in jobs))

    def test_firefox_home_profile_contains_only_its_two_originals(self):
        cohorts = cohort.materialize(self.fixture, self.root)
        jobs = cohort.commands(
            cohorts, self.support, Path(sys.executable), self.product,
            self.root / "evidence", 16,
        )
        [job] = [j for j in jobs if j["product_profile"] == "firefox-home"]
        self.assertEqual(job["id"], "tabs-firefox-home-001")
        self.assertEqual(
            [Path(test).name for test in job["cases"]],
            ["browser_bfcache_exemption_about_pages.js", "browser_e10s_about_process.js"],
        )
        for default in (j for j in jobs if j != job):
            self.assertEqual(default["product_profile"], "default")
            self.assertFalse(set(default["cases"]) & set(job["cases"]))

    def test_firefox_home_profile_rejects_singleton_duplicate_and_foreign_cases(self):
        tabs = self.fixture["cohorts"][0]
        first, second = tabs["firefox_home_tests"]
        for invalid in ([first], [first, first], [second, self.fixture["cohorts"][1]["tests"][0]]):
            with self.subTest(invalid=invalid):
                tabs["firefox_home_tests"] = invalid
                with self.assertRaisesRegex(ValueError, "invalid Firefox Home profile cases"):
                    cohort.materialize(self.fixture, self.root)

    def test_stock_discovery_requires_exact_active_cases(self):
        item = self.fixture["cohorts"][0]
        job = {"cases": item["tests"][:2], "original_manifest": item["manifest"]}
        active = [{"path": path, "manifest": item["manifest"], "expected": "pass"}
                  for path in job["cases"]]
        cohort.validate_discovery(job, {"active_tests": active[::-1]})
        cohort.validate_discovery(job, {"active_tests": [
            {**row, "manifest": "browser.toml"} for row in active
        ]})
        for records in (
            active[:1], [active[0], active[0]],
            [active[0], {**active[1], "disabled": "debug"}],
            [active[0], {**active[1], "manifest": "browser_oldformat.toml"}],
            [active[0], {**active[1], "expected": "fail"}],
            [*active, {**active[0], "path": "unexpected.js"}],
        ):
            with self.subTest(records=records), self.assertRaises(ValueError):
                cohort.validate_discovery(job, {"active_tests": records})
