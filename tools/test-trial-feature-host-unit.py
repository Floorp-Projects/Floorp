#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Test the offline trial runner without opening a browser."""

from contextlib import redirect_stderr, redirect_stdout
import copy
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch


SPEC = importlib.util.spec_from_file_location(
    "trial", Path(__file__).with_name("test-trial-feature-host.py"))
qa = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(qa)
PRIVATE = "https://example.invalid/private"
BUILD = dict(buildID2="01a27245-bfe2-7414-8e17-00efbb8ddb16", buildID="20261112140843",
             version="160.0.1", floorpVersion="13.1.0")


class TrialTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.browser = self.root / "floorp"
        self.browser.write_bytes(b"test executable")
        self.output = self.root / "out"
        self.args = ["--browser", str(self.browser), "--expected-head", "a" * 40,
                     "--expected-build-id2", BUILD["buildID2"], "--expected-runtime-build-id", BUILD["buildID"],
                     "--expected-firefox-version", BUILD["version"], "--expected-floorp-version", BUILD["floorpVersion"],
                     "--output", str(self.output)]
        self.probe = self.root / "feature_host_trial_probe.js"
        self.probe.write_text("export async function runTrialProbe() {}", encoding="utf-8")
        self.script = "async function runTrialProbe() {}\n" + qa.INVOKE
        children = [
            dict(id=feature, version=version, pid=pid, childID=pid + 100)
            for pid, (feature, version) in enumerate([
                ("back-button-visibility", "v1"), ("findbar-placement", "v1"),
                ("findbar-placement", "v2"), ("findbar-placement", "v1"), ("findbar-placement", "v1")], 20)
        ]
        def ownership(phase, feature, n):
            return dict(phase=phase, id=feature, observers=bool(n), windows=n, tracked=n,
                        resources=n, childScopes=n, pendingTasks=0, taskFailures=0,
                        pendingStartup=0, readyWaiters=0, admissionTasks=0, pendingDetaches=0, cleanupFailures=0)

        back, find = "back-button-visibility", "findbar-placement"
        stopped = [ownership("disabled", find, 0), ownership("disabled", back, 0)]
        self.first = dict(status="passed", boot="exercise", channel="test-qa", sandboxLevel=4,
                          checks=list(qa.CHECKS["exercise"]), children=children, evaluations=5,
                          ownership=[ownership("startup", back, 1), ownership("startup", find, 1),
                                     ownership("two-windows", find, 2), ownership("two-windows", back, 2),
                                     ownership("update", find, 2), ownership("update", back, 2),
                                     ownership("rollback", find, 2), ownership("rollback", back, 2),
                                     ownership("after-close", find, 1), ownership("after-close", back, 1),
                                     ownership("peer-only", find, 0), ownership("peer-only", back, 1),
                                     ownership("disabled-late", find, 0), ownership("disabled-late", back, 2),
                                     ownership("closed-offer", find, 0), ownership("closed-offer", back, 1),
                                     ownership("resumed", find, 1), ownership("resumed", back, 1),
                                     ownership("retired-again", find, 0), ownership("retired-again", back, 1), *stopped],
                          findbar="disabled", back="disabled")
        self.second = dict(self.first, boot="restart", children=[], evaluations=0,
                           checks=list(qa.CHECKS["restart"]), ownership=stopped)
        self.helper = Mock(IS_WINDOWS=False)
        self.helper.wait_for.side_effect = self.wait_for
        self.helper.unused_port.side_effect = [2828, 2829]
        self.hosts = [Mock(pid=pid, verified=True, returncode=0, requested_signal=None) for pid in (11, 12)]
        self.clients = [Mock(), Mock()]
        self.helper.Marionette.side_effect = self.clients
        for host, client, result in zip(self.hosts, self.clients, [self.first, self.second]):
            host.poll.return_value = None
            host.wait.side_effect = lambda timeout, owner=host: setattr(owner.poll, "return_value", 0)
            host.identity = host._matching_identity.return_value = (host.pid, "time", PRIVATE)
            host._process_rows.return_value = []
            host.is_requested_exit.return_value = True
            client.script.return_value = True
            client.command.side_effect = [{}, {"value": result}]
        self.prefs = []
        self.helper.HostProcess.side_effect = self.launch
        for p in (patch.object(qa.final, "SOURCE", self.root),
                  patch.object(qa.final, "runtime_helpers", return_value=self.helper),
                  patch.object(qa.platform, "system", return_value="Linux"), patch.dict(qa.os.environ, clear=True)):
            p.start()
            self.addCleanup(p.stop)

    @staticmethod
    def wait_for(label, callback, timeout):
        ready = callback()
        if not ready:
            raise RuntimeError(PRIVATE)
        return ready

    def launch(self, browser, binary, profile, scratch, log, launch_services):
        if self.prefs:
            self.hosts[0].close.assert_called_once()
            self.assertTrue((profile / "first-boot").exists())
        else:
            (profile / "first-boot").touch()
        self.prefs.append((profile / "user.js").read_text(encoding="utf-8"))
        return self.hosts[len(self.prefs) - 1]

    def invoke(self, success):
        with redirect_stdout(io.StringIO()) as stdout:
            code = qa.main(self.args)
        text = (self.output / "report.json").read_text(encoding="utf-8")
        self.assertEqual(code, 0 if success else 1, text)
        self.assertEqual([file.name for file in self.output.iterdir()], ["report.json"])
        self.assertNotIn(PRIVATE, text + stdout.getvalue())
        self.assertNotIn(str(self.root), text)
        report = json.loads(text)
        self.assertEqual(report["status"], "passed" if success else "failed")
        return report

    def test_stall_profile_follows_the_controls_and_preserves_the_quarantine(self):
        self.args.extend(["--bundled-test", "--stall-findbar"])
        observed = []

        def boot(_helper, _browser, _binary, profile, scratch, _script, report, name):
            observed.append((name, profile))
            if name in ("stall", "quarantine", "stall-active", "peer-restart"):
                self.assertEqual(report["expected"], dict(BUILD, bundledTest=True, stallFindbar=True))
                journal = profile / "floorp-feature-findbar-placement" / "state.json"
                if name in ("stall", "stall-active"):
                    self.assertFalse(journal.exists())
                    journal.parent.mkdir()
                    journal.write_bytes(b"fixed-quarantine")
                else:
                    self.assertEqual(journal.read_bytes(), b"fixed-quarantine")
            else:
                self.assertNotIn("stallFindbar", report["expected"])
            return dict(boot=name, channel="test-qa", sandboxLevel=4)

        with patch.object(qa, "run_boot", side_effect=boot):
            report = self.invoke(True)
        self.assertEqual([item[0] for item in observed], [
            "exercise", "restart", "stall", "quarantine", "stall-active", "peer-restart"])
        self.assertEqual(observed[0][1], observed[1][1])
        self.assertEqual(observed[2][1], observed[3][1])
        self.assertNotEqual(observed[0][1], observed[2][1])
        self.assertEqual(observed[4][1], observed[5][1])
        self.assertEqual(len({profile for _, profile in observed}), 3)
        self.assertTrue(report['peerQuarantineUnchanged'])
        self.assertTrue(report["quarantineUnchanged"])
        self.assertEqual(report["stallFixtureSha256"], hashlib.sha256(qa.STALL_ACTOR.read_bytes()).hexdigest())
        self.assertTrue(all(not profile.exists() for _, profile in observed))

    def test_active_peer_survives_until_verified_browser_quit(self):
        controls = [*qa.START, *qa.ADMIT, *qa.ADMIT, "the stalled process consumed CPU",
                    "Core menu and tab switch during the stall", "live generation offers observed during the stall", qa.RETIRED,
                    "abnormal child exit rejected both queries", "only Findbar quarantined on disk",
                    "retired controls leave both journals, tabs and registrations intact",
                    "Back still controls only its own window effect",
                    *qa.VERIFY, "same Back process answers after the stall"]
        controls.insert(controls.index("automatic startup selections"), "bundled chrome in original window")
        args = dict(bundled_test=True, stall_findbar=True)
        off = dict(self.second["ownership"][0], phase="quarantined")
        active = dict(self.first["ownership"][0], phase="survivor")
        held = dict(self.first, boot="stall-active", back="active", findbar="quarantined",
                    checks=[*controls, "verified Back remains active through normal quit", qa.WORK,
                            "exact evaluation count"], children=self.first["children"][:2], evaluations=2,
                    ownership=[*self.first["ownership"][:2], *self.first["ownership"][10:12], off, active],
                    stall=dict(cpuMs=145, elapsedMs=2300, abnormal=True))
        row = qa.validate_result(held, "stall-active", 11, **args)
        self.assertEqual(row["back"], "active")
        self.assertEqual(row["stall"], held["stall"])
        for bad in (dict(back="disabled"), dict(ownership=held["ownership"][:-1]),
                    dict(stall={}), dict(children=held["children"][::-1]), dict(checks=held["checks"][:-1])):
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(dict(held, **bad), "stall-active", 11, **args)
        restart = dict(self.second, boot="peer-restart", findbar="quarantined", evaluations=1,
                       checks=[*controls[:5], *qa.ADMIT, "only Back restarts from the previous selection",
                               qa.RETIRED, "Core stops Back after independent restart", qa.WORK,
                               "exact evaluation count"],
                       ownership=[off, active, off, self.second["ownership"][1]],
                       children=[dict(held["children"][0], pid=35)])
        self.assertEqual(qa.validate_result(restart, "peer-restart", 12, **args)["evaluations"], 1)
        for bad in (dict(children=[], evaluations=0), dict(children=held["children"][1:]),
                    dict(back="active"), dict(findbar="disabled"), dict(ownership=restart["ownership"][2:])):
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(dict(restart, **bad), "peer-restart", 12, **args)

        # The first child, not the second, is expected to live until quit.
        self.clients[0].command.side_effect = [{}, {"value": held}]
        host = self.hosts[0]
        seen = []
        def process_rows(pid):
            before_quit = host.poll() is None
            seen.append((pid, before_quit))
            return [pid] if pid == 20 and before_quit else []
        host._process_rows.side_effect = process_rows
        profile = self.root / "peer"
        profile.mkdir()
        report = dict(expected=dict(BUILD, bundledTest=True, stallFindbar=True),
                      executableSha256=qa.final.executable_hash(self.browser),
                      stallFixtureSha256=hashlib.sha256(qa.STALL_ACTOR.read_bytes()).hexdigest())
        finished = qa.run_boot(self.helper, self.browser, self.browser, profile, self.root,
                               self.script, report, "stall-active")
        self.assertEqual(finished["hostExitCode"], 0)
        self.assertEqual(seen, [(21, True), (20, True), (20, False)])

    def test_peer_restart_cannot_rewrite_findbar_quarantine(self):
        self.args.extend(["--bundled-test", "--stall-findbar"])
        def boot(_helper, _browser, _binary, profile, _scratch, _script, _report, name):
            journal = profile / "floorp-feature-findbar-placement" / "state.json"
            if name in ("stall", "stall-active"):
                journal.parent.mkdir()
                journal.write_bytes(b"fixed")
            elif name == "peer-restart":
                journal.write_bytes(b"rewritten")
            return dict(boot=name, channel="test-qa", sandboxLevel=4)
        with patch.object(qa, "run_boot", side_effect=boot):
            report = self.invoke(False)
        self.assertEqual(report["failure"], "changed-quarantine")
        self.assertTrue(report["quarantineUnchanged"])
        self.assertNotIn("peerQuarantineUnchanged", report)

    def test_stall_restart_cannot_rewrite_the_quarantine(self):
        self.args.extend(["--bundled-test", "--stall-findbar"])
        def boot(_helper, _browser, _binary, profile, _scratch, _script, _report, name):
            if name in ("stall", "quarantine"):
                journal = profile / "floorp-feature-findbar-placement" / "state.json"
                journal.parent.mkdir(exist_ok=True)
                journal.write_text(name, encoding="utf-8")
            return dict(boot=name, channel="test-qa", sandboxLevel=4)

        with patch.object(qa, "run_boot", side_effect=boot):
            report = self.invoke(False)
        self.assertEqual(report["failure"], "changed-quarantine")
        self.assertNotIn("quarantineUnchanged", report)

    def test_stall_requires_bundled_mode_before_start(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            qa.main([*self.args, "--stall-findbar"])
        self.helper.HostProcess.assert_not_called()

    def test_stall_probe_rejects_loss_of_evidence_or_extra_evaluation(self):
        checks = [*qa.START, *qa.ADMIT, *qa.ADMIT, "the stalled process consumed CPU",
                  "Core menu and tab switch during the stall", "live generation offers observed during the stall", qa.RETIRED,
                  "abnormal child exit rejected both queries", "only Findbar quarantined on disk",
                  "retired controls leave both journals, tabs and registrations intact",
                  "Back still controls only its own window effect",
                  *qa.VERIFY, "same Back process answers after the stall", qa.RETIRED,
                  "Back stopped independently", qa.WORK, "exact evaluation count"]
        checks.insert(checks.index("automatic startup selections"), "bundled chrome in original window")
        final = [dict(self.second["ownership"][0], phase="quarantined"), self.second["ownership"][1]]
        first = dict(self.first, boot="stall", checks=checks, children=self.first["children"][:2],
                     ownership=[*self.first["ownership"][:2], *self.first["ownership"][10:12],
                                *final],
                     findbar="quarantined", evaluations=2, stall=dict(cpuMs=105, elapsedMs=2200, abnormal=True))
        args = dict(bundled_test=True, stall_findbar=True)
        verified = qa.validate_result(first, "stall", 11, **args)
        self.assertEqual(verified["stall"], first["stall"])
        self.assertEqual(verified["findbar"], "quarantined")
        with self.assertRaises(qa.final.Rejected):
            qa.validate_result(first, "stall", 11, bundled_test=True)
        for bad in (dict(evaluations=3), dict(findbar="disabled"), dict(checks=checks[:-1]),
                    dict(checks=[s for s in checks if s != "retired controls leave both journals, tabs and registrations intact"]),
                    dict(children=first["children"][::-1]), dict(ownership=first["ownership"][:-1]),
                    *(dict(stall=dict(first["stall"], **mutation)) for mutation in
                      (dict(cpuMs=99), dict(elapsedMs=12000), dict(elapsedMs=True), dict(abnormal=False),
                       dict(abnormal=1), dict(source=PRIVATE)))):
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(dict(first, **bad), "stall", 11, **args)
        restart = dict(self.second, boot="quarantine", findbar="quarantined", ownership=final,
                       checks=[*checks[:5], "quarantine survived without reactivation", qa.WORK,
                               "exact evaluation count"])
        self.assertEqual(qa.validate_result(restart, "quarantine", 12, **args)["children"], [])
        with self.assertRaises(qa.final.Rejected):
            qa.validate_result(dict(restart, evaluations=1), "quarantine", 12, **args)

    def local_build(self, system="Linux"):
        self.setup_bundled()
        self.args = ["--build-local", "--output", str(self.output)]
        dist = self.root / "_dist"
        bin_dir = dist / "bin" / "floorp"
        resources = bin_dir
        if system == "Darwin":
            bundle = bin_dir / "Floorp.app" / "Contents"
            resources = bundle / "Resources"
            (bundle / "MacOS").mkdir(parents=True)
            (bundle / "Info.plist").write_bytes(plistlib.dumps({"CFBundleExecutable":"floorp"}))
            self.browser = bundle / "MacOS" / "floorp"
        else:
            self.browser = bin_dir / ("floorp.exe" if system == "Windows" else "floorp")
        resources.mkdir(parents=True)
        self.browser.write_bytes(b"executable")
        (resources / "chrome.manifest").write_bytes(b"manifest")
        self.startup_inputs = [
            resources / "browser/chrome/browser/content/browser" / leaf
            for leaf in ("browser.xhtml", "browser-init.js")
        ] + [resources / "modules/BrowserUtils.sys.mjs"]
        for path in self.startup_inputs:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"original")
        mounts = resources / "noraneko-devdir"
        mounts.mkdir()
        (mounts / "noraneko.manifest").write_bytes(b"mounted")
        for name, source, file in [("content", "loader-features", "core.js"),
                                   ("resource", "loader-modules", "modules/BrowserGlue.sys.mjs"),
                                   ("startup", "startup", "chrome_root.js")]:
            dest = self.root / "bridge" / source / "_dist"
            (dest / file).parent.mkdir(parents=True)
            (dest / file).write_bytes(b"entry")
            (mounts / name).symlink_to(dest, target_is_directory=True)
        self.chunk = mounts / "resource" / "extra.mjs"
        self.chunk.write_bytes(b"earlier")
        platform, arch = {"Linux": ("linux", "x86_64"), "Darwin": ("macos", "universal"),
                          "Windows": ("windows", "x86_64")}[system]
        destination = dict(platform=platform, architecture=arch, version=BUILD["version"], buildId=BUILD["buildID"])
        source = dict(commit="b"*40, tree="c"*40)
        asset = dict(id=10, sha256="d"*64)
        ini = dict(id=12, sha256="e"*64)
        lock = dict(source=source, artifacts=[dict(**destination, asset=asset, applicationIniAsset=ini)])
        (self.root / "floorp-runtime.lock.json").write_text(json.dumps(lock))
        installed = dict(**destination, sourceCommit=source["commit"], sourceTree=source["tree"],
                         artifactId=asset["id"], artifactSha256=asset["sha256"],
                         applicationIniAssetId=ini["id"], applicationIniAssetSha256=ini["sha256"])
        self.receipt = dist / "bin" / ".floorp-runtime-lock.json"
        self.receipt.write_text(json.dumps(installed))
        (self.root / "package.json").write_text(json.dumps(dict(version=BUILD["floorpVersion"])))
        self.buildid = dist / "buildid2"
        self.build = Mock(side_effect=lambda: self.buildid.write_text(BUILD["buildID2"]))
        self.source = Mock(return_value=("a"*40, False))
        for p in (patch.object(qa,"ROOT",self.root),patch.object(qa,"checkout",self.source),
                  patch.object(qa,"build_test",self.build),patch.object(qa.platform,"system",return_value=system),
                  patch.object(qa.platform,"machine",return_value="AMD64" if system=="Windows" else "x86_64")):
            p.start()
            self.addCleanup(p.stop)

    def test_local_build_checks_source_receipt_chrome_and_both_starts(self):
        self.local_build()
        report = self.invoke(True)
        self.build.assert_called_once_with()
        self.assertEqual(report["expectedHead"], "a"*40)
        self.assertEqual(report["expected"], dict(BUILD, bundledTest=True))
        self.assertEqual(report["assembly"]["runtimeCommit"], "b"*40)
        self.assertFalse(report["assembly"]["sourceDirty"])
        self.assertRegex(report["assembly"]["chromeSha256"], "^[0-9a-f]{64}$")
        self.assertEqual(len(report["boots"]),2)

    def test_local_build_windows(self):
        self.local_build("Windows")
        self.invoke(True)
        self.assertEqual(self.helper.HostProcess.call_args.args[:2],(self.browser,self.browser))

    def test_local_build_universal_mac(self):
        self.local_build("Darwin")
        self.invoke(True)
        self.assertEqual(self.helper.HostProcess.call_args.args[:2],(self.browser.parents[2],self.browser))

    def test_local_build_rejects_another_runtimes_receipt(self):
        self.local_build()
        self.receipt.write_text(json.dumps(dict(json.loads(self.receipt.read_text()),artifactSha256="f"*64)))
        self.assertEqual(self.invoke(False)["failure"],"local-runtime-mismatch")
        self.helper.HostProcess.assert_not_called()

    def test_local_build_rejects_drift_in_injected_document(self):
        self.local_build()
        self.hosts[0].close.side_effect = lambda: self.startup_inputs[0].write_bytes(b"changed")
        self.assertEqual(self.invoke(False)["failure"], "changed-assembly")
        self.assertEqual(len(self.prefs), 1)

    def test_local_build_rejects_drift_in_startup_sender(self):
        self.local_build()
        self.hosts[0].close.side_effect = lambda: self.startup_inputs[1].write_bytes(b"changed")
        self.assertEqual(self.invoke(False)["failure"], "changed-assembly")
        self.assertEqual(len(self.prefs), 1)

    def test_local_build_rejects_drift_in_startup_module(self):
        self.local_build()
        self.hosts[0].close.side_effect = lambda: self.startup_inputs[2].write_bytes(b"changed")
        self.assertEqual(self.invoke(False)["failure"], "changed-assembly")
        self.assertEqual(len(self.prefs), 1)

    def test_local_build_reports_a_changed_module_before_restart(self):
        self.local_build()
        self.hosts[0].close.side_effect = lambda: self.chunk.write_bytes(b"changed")
        self.assertEqual(self.invoke(False)["failure"],"changed-assembly")
        self.assertEqual(len(self.prefs),1)

    def test_local_build_checks_for_changes_after_restart_too(self):
        self.local_build()
        self.hosts[1].close.side_effect = lambda: self.chunk.unlink()
        self.assertEqual(self.invoke(False)["failure"],"changed-assembly")
        self.assertEqual(len(self.prefs),2)

    def test_local_build_rejects_an_old_build_id(self):
        self.local_build()
        self.buildid.write_text(BUILD["buildID2"])
        self.assertEqual(self.invoke(False)["failure"],"stale-build-id")
        self.helper.HostProcess.assert_not_called()

    def test_local_build_refuses_a_checkout_change(self):
        self.local_build()
        self.source.side_effect = [("a"*40,False),("b"*40,False)]
        self.assertEqual(self.invoke(False)["failure"],"changed-source")
        self.helper.HostProcess.assert_not_called()

    def test_runtime_commit_is_never_arbitrary_receipt_text(self):
        self.local_build()
        lock = self.root / "floorp-runtime.lock.json"
        data = json.loads(lock.read_text())
        data["source"]["commit"] = PRIVATE
        lock.write_text(json.dumps(data))
        self.receipt.write_text(json.dumps(dict(json.loads(self.receipt.read_text()), sourceCommit=PRIVATE)))
        self.assertEqual(self.invoke(False)["failure"], "invalid-runtime-commit")
        self.build.assert_not_called()
        self.helper.HostProcess.assert_not_called()

    def test_build_local_distinguishes_a_modified_checkout(self):
        self.local_build()
        self.source.return_value = ("a" * 40, True)
        self.assertTrue(self.invoke(True)["assembly"]["sourceDirty"])

    def test_missing_linked_entry_stops_before_launch(self):
        self.local_build()
        (self.chunk.parent / "modules/BrowserGlue.sys.mjs").unlink()
        self.assertEqual(self.invoke(False)["failure"], "local-mount-mismatch")
        self.helper.HostProcess.assert_not_called()

    def test_build_local_does_not_change_an_existing_report(self):
        self.local_build()
        self.output.mkdir()
        old = self.output / "report.json"
        old.write_text("previous")
        with redirect_stdout(io.StringIO()):
            self.assertEqual(qa.main(self.args), 1)
        self.assertEqual(old.read_text(), "previous")
        self.build.assert_not_called()
        self.helper.HostProcess.assert_not_called()

    def test_local_build_cannot_override_supplied_expectations(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            qa.main(self.args+["--build-local"])
        self.assertFalse(self.output.exists())

    def test_two_owned_boots(self):
        report = self.invoke(True)
        self.assertEqual(report["expected"], BUILD)
        self.assertEqual(report["expectedHead"], "a" * 40)
        self.assertEqual(report["probeSha256"], hashlib.sha256(self.script.encode()).hexdigest())
        self.assertEqual(report["executableSha256"], hashlib.sha256(self.browser.read_bytes()).hexdigest())
        self.assertEqual([row["checkCount"] for row in report["boots"]], [77, 9])
        self.assertEqual([row["ownership"] for row in report["boots"]],
                         [self.first["ownership"], self.second["ownership"]])
        self.assertEqual([row["hostExitCode"] for row in report["boots"]], [0, 0])
        self.assertEqual([row["children"] for row in report["boots"]], [self.first["children"], []])
        profile = self.helper.HostProcess.call_args.args[2]
        self.assertFalse(profile.exists())
        for index, boot in enumerate(["exercise", "restart"]):
            host, client = self.hosts[index], self.clients[index]
            host.verify_session.assert_called_once_with(client.session)
            host.wait.assert_called_once_with(timeout=30)
            host.close.assert_called_once()
            client.close.assert_called_once()
            client.script.assert_called_with("Services.tm.dispatchToMainThread(() => "
                                             "Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); "
                                             "return true;")
            self.assertGreater(client.socket.settimeout.call_args.args[0], 60)
            self.assertGreaterEqual(client.command.call_args_list[0].args[1]["script"], 60000)
            expected = dict(BUILD, boot=boot, pid=host.pid, profile=str(profile))
            client.command.assert_called_with("WebDriver:ExecuteAsyncScript", {"script": self.script, "args": [expected]})
            prefs = self.prefs[index].splitlines()
            self.assertIn('user_pref("browser.startup.page", 3);', prefs)
            self.assertEqual({p for p in prefs if "nora." in p}, {
                'user_pref("nora.dev.findbar_placement_feature", true);',
                'user_pref("nora.dev.findbar_placement_process", true);',
                'user_pref("nora.dev.back_button_visibility_feature", true);',
                'user_pref("nora.dev.back_button_visibility_process", true);',
                'user_pref("nora.dev.allow_http_loader", false);',
            })
            for key in ("dom.ipc.processPrelaunch.enabled", "datareporting.policy.dataSubmissionEnabled"):
                self.assertIn(f'user_pref("{key}", false);', prefs)
        for child in self.first["children"]:
            self.hosts[0]._process_rows.assert_any_call(child["pid"])

    def setup_tab_identity(self):
        self.args.append("--tab-identity")
        after = {
            "automatic startup selections": "explicit Core ID trial",
            "private window excluded from both policies": "private tab has no Core ID",
            "both synthetic tabs, their order, URLs, markers and new selection survive": "work retains ordered Core IDs",
            "private marker excluded from saved work": "saved tabs retain their Core IDs",
        }
        for result in (self.first, self.second):
            checks = []
            for label in result["checks"]:
                checks.append(label)
                if label in after:
                    checks.append(after[label])
            result["checks"] = checks

    def test_tab_identity_requires_explicit_opt_in_on_both_boots(self):
        self.setup_tab_identity()
        report = self.invoke(True)
        self.assertEqual(report["expected"], dict(BUILD, tabIdentity=True))
        self.assertEqual([row["checkCount"] for row in report["boots"]], [91, 11])
        self.assertNotIn("Core ID", json.dumps(report))
        for index, boot in enumerate(("exercise", "restart")):
            sent = self.clients[index].command.call_args.args[1]["args"][0]
            self.assertEqual(sent["boot"], boot)
            self.assertIs(sent["tabIdentity"], True)
            self.assertEqual([line for line in self.prefs[index].splitlines() if "tab_session_identity" in line],
                             ['user_pref("nora.dev.tab_session_identity", true);'])

    def setup_workspace_moves(self):
        self.args.append("--workspace-moves")
        for result in (self.first, self.second):
            labels = result["checks"]
            old = labels.copy()
            labels.clear()
            start = "explicit Core ID trial" if "--tab-identity" in self.args else "automatic startup selections"
            work = "work retains ordered Core IDs" if "--tab-identity" in self.args else qa.WORK
            disk = "saved tabs retain their Core IDs" if "--tab-identity" in self.args else "private marker excluded from saved work"
            for label in old:
                if label == qa.WORK and result is self.first and qa.WORK not in labels:
                    labels.extend(["workspace moves denied in private", "workspace move on a hidden tab",
                                   "workspace move requires a fresh observation", "workspace stop releases only the hide",
                                   "retired workspace move refused"])
                labels.append(label)
                if label == start:
                    labels.append("explicit workspace move trial")
                if label == work:
                    labels.append("work retains committed workspace memberships")
                if label == disk:
                    labels.append("saved tabs retain committed workspace memberships")

    def test_workspace_moves_do_not_enable_tab_ids(self):
        self.setup_workspace_moves()
        report = self.invoke(True)
        self.assertEqual(report["expected"], dict(BUILD, workspaceMoves=True))
        self.assertEqual([row["checkCount"] for row in report["boots"]], [88, 11])
        for index, text in enumerate(self.prefs):
            self.assertNotIn("tab_session_identity", text)
            self.assertIn('user_pref("nora.dev.workspace_tab_session", true);', text)
            self.assertIs(self.clients[index].command.call_args.args[1]["args"][0]["workspaceMoves"], True)

    def test_workspace_moves_and_tab_ids_are_checked_together(self):
        self.setup_tab_identity()
        self.setup_workspace_moves()
        report = self.invoke(True)
        self.assertEqual(report["expected"], dict(BUILD, workspaceMoves=True, tabIdentity=True))
        self.assertEqual([row["checkCount"] for row in report["boots"]], [102, 13])
        self.assertNotIn("membership", json.dumps(report))

    def setup_bundled(self):
        self.args.append("--bundled-test")
        for result in (self.first, self.second):
            labels = result["checks"]
            labels.insert(labels.index("automatic startup selections"), "bundled chrome in original window")
            if result is self.first:
                labels.insert(labels.index(qa.TWO), "bundled chrome in second and private windows")
                labels.insert(labels.index("a new normal window offers resume without owning Findbar"),
                              "bundled chrome in late window")

    def setup_layout(self):
        self.setup_bundled()
        self.args.append("--findbar-layout")
        labels = self.first["checks"]
        labels.insert(labels.index("ordinary recovery menus offer Findbar update and stop"),"Findbar starts above content")
        labels.insert(labels.index(qa.INTACT),"Findbar moves below content after update")
        labels.insert(labels.index("old update cannot target a restored v1 generation"),"Findbar returns above content on rollback")
        for point, observation in [
            ("Back survives Findbar retirement","Findbar is below content when disabled"),
            ("only surviving normal windows regain the policy","Findbar returns above content on resume"),
            ("second retirement preserves Back","menu stop returns Findbar below content")
        ]:
            labels.insert(labels.index(point)+1,observation)
        self.second["checks"].insert(self.second["checks"].index("restart offers resume without evaluating Findbar")+1,
                                     "restarted Findbar remains below content")
        self.first["receipts"] = [
            dict(id=qa.FIND, op=op, version=version, before=2*i+1, after=2*i+3)
            for i,(op,version) in enumerate([
                ("update","v2"), ("rollback","v1"), ("disable","v1"), ("enable","v1"), ("disable","v1")
            ])
        ]
        self.first["receipts"].append(dict(id=qa.BACK,op="disable",version="v1",before=3,after=8))
        self.second["receipts"] = copy.deepcopy(self.first["receipts"][-2:])

    def setup_restart_update(self):
        self.setup_layout()
        self.args.append("--restart-update")
        self.helper.unused_port.side_effect = range(2828, 2833)
        def receipt(operation, version, before, after):
            return dict(id=qa.FIND, op=operation, version=version, before=before, after=after)
        enable = receipt("enable", "v1", 11, 13)
        update = receipt("update", "v2", 13, 15)
        restored = receipt("startup_recovery", "v2", 15, 18)
        rollback = receipt("rollback", "v1", 18, 20)
        stop = receipt("disable", "v1", 20, 22)
        saved, back = self.second["receipts"]
        prefix = self.second["checks"][:5]
        late = "post-update tab and history remain reachable"
        intact = ["Back remains stopped across update restart", *qa.END[:-1]]
        active, disabled = self.first["ownership"][1], self.second["ownership"]
        def observation(phase):
            return [dict(active, phase=phase), dict(disabled[1], phase=phase)]
        def child(version, pid):
            return dict(id=qa.FIND, version=version, pid=pid, childID=pid+1000)
        self.carry = dict(self.second, boot="carry", findbar="active", evaluations=2,
                          checks=[*prefix, "prior disable verified before resume", *qa.ADMIT,
                                  "resumed Findbar above content", qa.RETIRED, *qa.ADMIT,
                                  "updated Findbar below content before shutdown", late,
                                  *intact, "verified v2 remains active for normal shutdown"],
                          receipts=[saved, back, enable, update],
                          children=[child("v1", 51), child("v2", 52)],
                          ownership=observation("carry"))
        self.updated = dict(self.second, boot="updated", evaluations=2,
                            checks=[*prefix, "successful startup follows the exact menu update",
                                    *qa.ADMIT, "restarted v2 below content", late,
                                    qa.RETIRED, *qa.ADMIT, "rollback restores Findbar above content", late,
                                    qa.RETIRED, "disabled Findbar after rollback", late, *intact, qa.END[-1]],
                            receipts=[back, update.copy(), restored, rollback, stop],
                            children=[child("v2", 61),child("v1", 62)],
                            ownership=[*observation("restored"), *observation("reverted"), *disabled])
        self.settled = dict(self.second, boot="settled", checks=[*prefix, "no automatic reactivation after rollback",
                            "final disabled Findbar below content", late, *intact, qa.END[-1]],
                            receipts=[stop,back])
        for pid, result in enumerate((self.carry, self.updated, self.settled), 13):
            host = Mock(pid=pid, verified=True, returncode=0, requested_signal=None)
            host.poll.return_value = None
            host.wait.side_effect = lambda timeout, owner=host: setattr(owner.poll, "return_value", 0)
            host.identity = host._matching_identity.return_value = (pid, "time", PRIVATE)
            host._process_rows.side_effect = lambda child, owner=host: (
                [PRIVATE] if child == 52 and owner.pid == 13 and owner.poll() is None else [])
            self.hosts.append(host)
            client = Mock()
            client.script.return_value = True
            client.command.side_effect = [{}, {"value":result}]
            self.clients.append(client)
        self.helper.Marionette.side_effect = self.clients

    def test_menu_update_survives_normal_quit_before_rollback_and_final_restart(self):
        self.setup_restart_update()
        report = self.invoke(True)
        self.assertTrue(report["expected"]["restartUpdate"])
        self.assertEqual([b["boot"] for b in report["boots"]], ["exercise","restart","carry","updated","settled"])
        self.assertEqual([b["evaluations"] for b in report["boots"]], [5,0,2,2,0])
        self.assertEqual([b["findbar"] for b in report["boots"]], ["disabled","disabled","active","disabled","disabled"])
        self.assertEqual([c.args[0] for c in self.hosts[2]._process_rows.call_args_list], [51,52,52])
        for host in self.hosts:
            host.close.assert_called_once()

    def test_carried_child_must_still_exist_before_quit(self):
        self.setup_restart_update()
        self.hosts[2]._process_rows.side_effect = lambda pid: []
        report = self.invoke(False)
        self.assertEqual(report["failure"], "missing-active-child")
        self.assertEqual(len(report["boots"]), 2)
        self.hosts[2].wait.assert_not_called()

    def test_started_version_must_record_a_new_revision(self):
        self.setup_restart_update()
        self.updated["receipts"][2] = dict(self.updated["receipts"][2], after=15)
        self.updated["receipts"][3] = dict(self.updated["receipts"][3], before=15)
        report = self.invoke(False)
        self.assertEqual(report["failure"], "menu-receipt")
        self.assertEqual(len(report["boots"]), 3)

    def test_startup_must_follow_the_exact_revision_held_at_quit(self):
        self.setup_restart_update()
        self.updated["receipts"][1] = dict(self.updated["receipts"][1], after=14)
        self.updated["receipts"][2] = dict(self.updated["receipts"][2], before=14)
        report = self.invoke(False)
        self.assertEqual(report["failure"], "changed-menu-receipts")
        self.assertEqual(len(report["boots"]), 3)

    def test_carried_child_must_exit_with_its_parent(self):
        self.setup_restart_update()
        self.hosts[2]._process_rows.side_effect = lambda pid: [PRIVATE] if pid == 52 else []
        self.assertEqual(len(self.invoke(False)["boots"]), 2)
        self.hosts[3].wait.assert_not_called()

    def test_changed_source_receipt_at_active_restart_is_refused(self):
        self.setup_restart_update()
        self.updated["receipts"][1] = dict(self.updated["receipts"][1], before=14)
        self.assertEqual(len(self.invoke(False)["boots"]),3)
        self.hosts[4].wait.assert_not_called()

    def test_wrong_final_revision_cannot_attest_a_disable(self):
        self.setup_restart_update()
        self.settled["receipts"][0] = dict(self.settled["receipts"][0],after=23)
        self.assertEqual(len(self.invoke(False)["boots"]),4)

    def test_extended_results_require_the_complete_work_and_process_evidence(self):
        self.setup_restart_update()
        for row in (self.carry,self.updated,self.settled):
            options = dict(findbar_layout=True, bundled_test=True, restart_update=True)
            for key in ("checks","ownership","receipts"):
                for index in range(len(row[key])):
                    fields = copy.deepcopy(row)
                    del fields[key][index]
                    with self.assertRaises(qa.final.Rejected):
                        qa.validate_result(fields,row["boot"],11,**options)
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(row,row["boot"],11,bundled_test=True,findbar_layout=True)
        with self.assertRaises(qa.final.Rejected):
            qa.validate_result(dict(self.updated,children=self.carry["children"]),"updated",11,**options)

    def test_restart_update_requires_the_bundled_layout(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            qa.main(self.args + ["--bundled-test","--restart-update"])
        self.assertFalse(self.prefs)

    def test_findbar_layout_needs_actual_placement_evidence_for_every_transition(self):
        self.setup_layout()
        report = self.invoke(True)
        self.assertEqual(report["expected"],dict(BUILD,bundledTest=True,findbarLayout=True))
        self.assertEqual([b["checkCount"] for b in report["boots"]],[86,11])
        self.assertEqual([b["receipts"] for b in report["boots"]],
                         [self.first["receipts"], self.second["receipts"]])
        for text in self.prefs:
            self.assertIn("./ui-custom/index.ts",text)
            self.assertIn("searchBarTop",text)
        for result,boot,pid in [(self.first,"exercise",11),(self.second,"restart",12)]:
            for i in range(len(result["checks"])):
                short = copy.deepcopy(result)
                del short["checks"][i]
                with self.assertRaisesRegex(qa.final.Rejected,"missing-checks"):
                    qa.validate_result(short,boot,pid,bundled_test=True,findbar_layout=True)

    def test_layout_rejects_missing_replayed_or_unbounded_menu_evidence(self):
        self.setup_layout()
        for i in range(6):
            for invalid in [dict(id="other"), dict(op="different"),dict(before=True),dict(after=0),
                            dict(after=2**53),dict(note=PRIVATE),dict(version="v3")]:
                result = copy.deepcopy(self.first)
                result["receipts"][i].update(invalid)
                with self.assertRaises(qa.final.Rejected):
                    qa.validate_result(result,"exercise",11,bundled_test=True,findbar_layout=True)
            for gap in [True,False]:
                result = copy.deepcopy(self.first)
                if gap:
                    result["receipts"].pop(i)
                else:
                    result["receipts"].insert(i, result["receipts"][i])
                with self.assertRaises(qa.final.Rejected):
                    qa.validate_result(result,"exercise",11,bundled_test=True,findbar_layout=True)
        self.first["receipts"][2]["before"] += 1
        self.assertEqual(self.invoke(False)["failure"], "menu-receipt")

    def test_layout_rechecks_same_disable_receipts_after_restart(self):
        self.setup_layout()
        self.second["receipts"][1]["after"] += 1
        self.assertEqual(self.invoke(False)["failure"], "changed-menu-receipts")

    def test_findbar_layout_requires_a_bundled_adapter(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            qa.main(self.args+["--findbar-layout"])
        self.helper.HostProcess.assert_not_called()

    def test_bundled_requires_all_window_marks_on_both_boots(self):
        self.setup_bundled()
        report = self.invoke(True)
        self.assertEqual(report["expected"], dict(BUILD, bundledTest=True))
        self.assertEqual([row["checkCount"] for row in report["boots"]], [80, 10])
        for index, result in enumerate((self.first, self.second)):
            self.assertNotIn("noraneko.features.enabled", self.prefs[index])
            self.assertIs(self.clients[index].command.call_args.args[1]["args"][0]["bundledTest"], True)
            labels = result["checks"]
            for i, label in enumerate(labels):
                if label.startswith("bundled chrome"):
                    with self.assertRaises(qa.final.Rejected):
                        qa.validate_result(dict(result, checks=labels[:i] + labels[i + 1:]),
                                           result["boot"], 11, bundled_test=True)

    def test_synthetic_moves_do_not_compete_with_the_bundled_workspace_controller(self):
        self.setup_tab_identity()
        self.setup_workspace_moves()
        self.setup_bundled()
        report = self.invoke(True)
        self.assertEqual([row["checkCount"] for row in report["boots"]], [105, 14])
        for prefs in self.prefs:
            line = next(row for row in prefs.splitlines() if '"noraneko.features.enabled"' in row)
            self.assertEqual(json.loads(json.loads(line.split(", ", 1)[1][:-2])), {"common": [], "static": []})

    def test_bundled_refuses_an_unmarked_core_only_run(self):
        self.args.append("--bundled-test")
        self.assertEqual(self.invoke(False)["failure"], "missing-checks")

    def test_live_workspaces_seed_only_once_and_witness_each_operation(self):
        self.setup_tab_identity()
        self.setup_bundled()
        self.args.append("--live-workspaces")
        after = {
            "explicit Core ID trial": "live workspace owner",
            "fresh post-restore observation": "workspace switch keeps an independent tab",
            "bundled chrome in second and private windows": "live workspace window scopes",
            "private tab has no Core ID": "private workspace still excluded",
            "work retains ordered Core IDs": "workspace selection and hidden work survive",
            "bundled chrome in late window": "late workspace owner",
            "saved tabs retain their Core IDs": "workspace membership on disk",
            "restart offers resume without evaluating Findbar": "reopened workspace can reveal saved work",
        }
        for result in (self.first, self.second):
            labels = result["checks"]
            result["checks"] = [item for label in labels for item in
                                ([label, after[label]] if label in after else [label])]
        labels = self.first["checks"]
        labels.insert(labels.index("trial uses an eligible ordinary window"), "bundled restore control without workspace owner")
        labels.insert(labels.index("workspace switch keeps an independent tab"), "competing admission leaves live workspace intact")
        labels.insert(labels.index("workspace membership on disk") + 1, "newly hidden page in the same checkpoint")
        labels = self.second["checks"]
        labels.insert(labels.index("reopened workspace can reveal saved work"), "newly hidden page restores after restart")
        report = self.invoke(True)
        self.assertEqual(report["expected"], dict(BUILD, tabIdentity=True, bundledTest=True, liveWorkspaces=True))
        for index, result in enumerate((self.first, self.second)):
            labels = result["checks"]
            prefs = self.prefs[index]
            self.assertIn('user_pref("nora.dev.workspace_tab_session", true);', prefs)
            self.assertIn("./workspaces/index.ts", prefs)
            self.assertEqual("floorp.workspaces.v4.store" in prefs, index == 0)
            for i, label in enumerate(labels):
                if label in after.values() or label in ("bundled restore control without workspace owner",
                                                       "competing admission leaves live workspace intact",
                                                       "newly hidden page in the same checkpoint",
                                                       "newly hidden page restores after restart"):
                    with self.assertRaises(qa.final.Rejected):
                        qa.validate_result(dict(result, checks=labels[:i] + labels[i + 1:]),
                                           result["boot"], 11, tab_identity=True, bundled_test=True, live_workspaces=True)

    def test_live_workspaces_never_runs_as_a_core_mock(self):
        for flags in (["--live-workspaces"], ["--bundled-test", "--workspace-moves", "--live-workspaces"]):
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
                qa.main([*self.args, *flags])
            self.assertEqual(error.exception.code, 2)
        self.helper.HostProcess.assert_not_called()

    def test_every_workspace_observation_is_required(self):
        self.setup_workspace_moves()
        for result in (self.first, self.second):
            boot, checks = result["boot"], result["checks"]
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(result, boot, 11)
            for i, label in enumerate(checks):
                if "workspace" not in label:
                    continue
                for altered in (checks[:i] + checks[i + 1:], checks[:i] + [PRIVATE] + checks[i + 1:]):
                    with self.subTest(boot=boot, label=label), self.assertRaises(qa.final.Rejected):
                        qa.validate_result(dict(result, checks=altered), boot, 11, workspace_moves=True)

    def test_abbreviated_flag_does_not_opt_in(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
            qa.main([*self.args, "--tab"])
        self.assertEqual(error.exception.code, 2)
        self.helper.HostProcess.assert_not_called()

    def test_tab_identity_refuses_partial_or_misordered_evidence(self):
        self.setup_tab_identity()
        for result in (self.first, self.second):
            boot, checks = result["boot"], result["checks"]
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(result, boot, 11)
            for index, label in enumerate(checks):
                if "Core ID" not in label:
                    continue
                swapped = checks.copy()
                swapped[index - 1], swapped[index] = swapped[index], swapped[index - 1]
                for altered in (checks[:index] + checks[index + 1:], swapped):
                    with self.subTest(boot=boot, index=index), self.assertRaises(qa.final.Rejected):
                        qa.validate_result(dict(result, checks=altered), boot, 11, tab_identity=True)

    def test_tab_identity_rejects_default_restart_and_extra_fields(self):
        original = self.second["checks"]
        self.setup_tab_identity()
        with self.assertRaises(qa.final.Rejected):
            qa.validate_result(dict(self.second, checks=original), "restart", 12, tab_identity=True)
        self.second["tabId"] = PRIVATE
        report = self.invoke(False)
        self.assertEqual([row["boot"] for row in report["boots"]], ["exercise"])

    def test_macos_bundle(self):
        app = self.root / "Floorp.app"
        binary = app / "Contents/MacOS/floorp"
        binary.parent.mkdir(parents=True)
        self.browser.rename(binary)
        (app / "Contents/Info.plist").write_bytes(plistlib.dumps({"CFBundleExecutable": "floorp"}))
        self.args[1] = str(app)
        with patch.object(qa.platform, "system", return_value="Darwin"):
            self.invoke(True)
        self.assertEqual(self.helper.HostProcess.call_args.args[:2], (app, binary))
        self.assertTrue(self.helper.HostProcess.call_args.kwargs["launch_services"])

    def test_invalid_evidence_never_launches(self):
        for i, value in [(3, "A" * 40), (5, "bad"), (7, "20260230000000"), (9, PRIVATE), (11, PRIVATE)]:
            with self.subTest(i=i):
                args = self.args.copy()
                args[i] = value
                self.output = Path(args[-1] + str(i))
                args[-1] = str(self.output)
                with patch.object(self, "args", args):
                    self.invoke(False)
        self.helper.HostProcess.assert_not_called()

    def test_existing_evidence_is_not_overwritten(self):
        self.output.mkdir()
        marker = self.output / "report.json"
        marker.write_text("previous", encoding="utf-8")
        with redirect_stdout(io.StringIO()):
            self.assertEqual(qa.main(self.args), 1)
        self.assertEqual(marker.read_text(encoding="utf-8"), "previous")
        self.helper.HostProcess.assert_not_called()

    def test_sandbox_disabled(self):
        with patch.dict(qa.os.environ, {"MOZ_DISABLE_CONTENT_SANDBOX": "1"}):
            self.invoke(False)
        self.helper.HostProcess.assert_not_called()

    def test_restore_requires_both_child_replies_and_a_consistent_snapshot(self):
        probes = [
            "dedicated Findbar reply before native restore",
            "busy state refuses the old cursor despite a live Findbar",
            "new request refused while native restore is busy",
            "same Findbar child replies after native restore",
            "early and late arrivals agree on the restored tab order and selection",
        ]
        checks = self.first["checks"]
        self.assertEqual([s for s in checks if s in probes], probes)
        row = qa.validate_result(self.first, "exercise", 11)
        self.assertEqual(row["restoreChecks"], probes)
        for label in probes:
            index = checks.index(label)
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(dict(self.first, checks=checks[:index] + checks[index + 1:]), "exercise", 11)
        early, late = checks.index(probes[0]), checks.index(probes[3])
        swapped = list(checks)
        swapped[early], swapped[late] = swapped[late], swapped[early]
        with self.assertRaises(qa.final.Rejected):
            qa.validate_result(dict(self.first, checks=swapped), "exercise", 11)

    def test_closed_result(self):
        def rejects(result, boot="exercise"):
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(result, boot, 11)
        for key in self.first:
            rejects({k: v for k, v in self.first.items() if k != key})
        for key, value in (("unknown", PRIVATE), ("checks", []), ("checks", [" "]), ("channel", PRIVATE),
                           ("sandboxLevel", True), ("sandboxLevel", 0), ("status", "failed"), ("boot", "restart"),
                           ("back", "enabled"), ("findbar", "enabled"), ("evaluations", 3), ("children", [])):
            rejects(dict(self.first, **{key: value}))
        for key, value in (("pid", 11), ("pid", True), ("pid", 21), ("childID", 121), ("childID", 0),
                           ("childID", True), ("id", "findbar-placement"), ("version", "v2"), ("extra", PRIVATE)):
            result = copy.deepcopy(self.first)
            result["children"][0][key] = value
            rejects(result)
        rejects(dict(self.second, evaluations=False), "restart")
        rejects(dict(self.second, children=self.first["children"]), "restart")

    def test_incomplete_probe_cannot_pass(self):
        for sample in (self.first, self.second):
            with self.subTest(boot=sample["boot"]):
                with self.assertRaises(qa.final.Rejected):
                    qa.validate_result(dict(sample, checks=sample["checks"][:-1]), sample["boot"], 11)
                with self.assertRaises(qa.final.Rejected):
                    qa.validate_result(dict(sample, checks=sample["checks"][::-1]), sample["boot"], 11)
                with self.assertRaises(qa.final.Rejected):
                    qa.validate_result({k: v for k, v in sample.items() if k != "ownership"}, sample["boot"], 11)

    def test_no_arbitrary_check_in_evidence(self):
        self.second["checks"][-1] = PRIVATE
        self.invoke(False)

    def test_wrong_phase_and_unreleased_ownership(self):
        for sample in (self.first, self.second):
            rows = sample["ownership"]
            for altered in (rows[:-1], rows[::-1], rows + rows[-1:]):
                with self.assertRaises(qa.final.Rejected):
                    qa.validate_result(dict(sample, ownership=altered), sample["boot"], 11)
            for i, row in enumerate(rows):
                for field, value in row.items():
                    wrong = int(value) if type(value) is bool else 1 - value if type(value) is int else PRIVATE
                    for invalid in (wrong, bool(value) if type(value) is int else None):
                        with self.subTest(boot=sample["boot"], index=i, field=field, invalid=invalid):
                            altered = [*rows[:i], dict(row, **{field: invalid}), *rows[i+1:]]
                            with self.assertRaises(qa.final.Rejected):
                                qa.validate_result(dict(sample, ownership=altered), sample["boot"], 11)

    def test_unknown_ownership_data_never_written(self):
        self.first["ownership"][0]["details"] = PRIVATE
        self.invoke(False)

    def test_missing_reactivation_evidence(self):
        checks = self.first["checks"]
        self.assertIn("a closed window cannot resume Findbar", checks)
        self.assertIn("only surviving normal windows regain the policy", checks)
        for sample in [dict(self.first, evaluations=4, children=self.first["children"][:-1]),
                       dict(self.first, ownership=[s for s in self.first["ownership"] if s["phase"] != "resumed"])]:
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(sample, "exercise", 11)
        for key in ("pid", "childID"):
            reused = copy.deepcopy(self.first)
            reused["children"][-1][key] = self.first["children"][-2][key]
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(reused, "exercise", 11)

    def test_missing_recovery_menu_evidence(self):
        for label in ("ordinary recovery menus offer Findbar update and stop",
                      "old update cannot target a restored v1 generation",
                      "Core menu confirms the resumed Findbar stop",
                      "restart offers resume without evaluating Findbar"):
            sample = self.second if label.startswith("restart") else self.first
            checks = sample["checks"].copy()
            self.assertIn(label, checks)
            checks.remove(label)
            with self.assertRaises(qa.final.Rejected):
                qa.validate_result(dict(sample, checks=checks), sample["boot"], 11)

    def test_missing_mixed_window_checks(self):
        for result, expected in [(self.first, 8), (self.second, 0)]:
            self.assertEqual(result["checks"].count("private window excluded from both policies"), expected)
            self.assertIn("no private marker in normal session or diagnostics", result["checks"])
        checks = self.first["checks"]
        checks[checks.index("private window excluded from both policies")] = "two ordinary policy windows"
        self.invoke(False)

    def test_session_mismatch_stops_before_chrome(self):
        self.hosts[0].verify_session.side_effect = RuntimeError(PRIVATE)
        self.invoke(False)
        self.clients[0].context.assert_not_called()
        self.hosts[0].close.assert_called_once()
        self.helper.HostProcess.assert_called_once()

    def test_script_failure_closes_host_even_if_client_close_fails(self):
        self.clients[0].command.side_effect = [{}, RuntimeError(PRIVATE)]
        self.clients[0].close.side_effect = OSError(PRIVATE)
        self.invoke(False)
        self.clients[0].close.assert_called_once()
        self.hosts[0].close.assert_called_once()
        self.helper.HostProcess.assert_called_once()

    def test_os_still_reports_child(self):
        self.hosts[0]._process_rows.return_value = [(20, "time", PRIVATE)]
        self.invoke(False)
        self.hosts[0].close.assert_called_once()
        self.helper.HostProcess.assert_called_once()

    def test_unexpected_exit_prevents_restart(self):
        self.hosts[0].returncode = -15
        self.invoke(False)
        self.helper.HostProcess.assert_called_once()

    def test_quit_timeout_requires_cleanup_but_never_restart(self):
        host = self.hosts[0]
        host.wait.side_effect = subprocess.TimeoutExpired(PRIVATE, 30)
        self.invoke(False)
        host.close.assert_called_once()
        self.helper.HostProcess.assert_called_once()

    def test_owner_rechecked_after_waiting_for_children(self):
        host = self.hosts[0]
        host._process_rows.side_effect = lambda pid: setattr(host._matching_identity, "return_value", None)
        self.invoke(False)
        self.clients[0].script.assert_called_once()  # startup only
        host.close.assert_called_once()

    def test_macos_poll_sentinel_is_insufficient(self):
        self.hosts[0].returncode = None
        with patch.object(qa.platform, "system", return_value="Darwin"):
            self.invoke(False)
        self.helper.HostProcess.assert_called_once()

    def test_windows_launcher_exit_with_adopted_browser_still_running(self):
        self.helper.IS_WINDOWS = True
        self.hosts[0].process.pid = 99
        with patch.object(qa.platform, "system", return_value="Windows"):
            self.invoke(False)
        self.hosts[0].close.assert_called_once()
        self.helper.HostProcess.assert_called_once()

    def test_changed_owner(self):
        self.hosts[0]._matching_identity.return_value = None
        self.invoke(False)
        self.hosts[0].close.assert_called_once()
        self.helper.HostProcess.assert_called_once()

    def test_changed_executable_prevents_restart(self):
        self.hosts[0].close.side_effect = lambda: self.browser.write_bytes(b"changed")
        self.invoke(False)
        self.helper.HostProcess.assert_called_once()

    def test_failed_restart_discards_response_and_closes_host(self):
        self.second["extra"] = PRIVATE
        self.invoke(False)
        self.hosts[1].close.assert_called_once()

    def test_runtime_drift_between_boots(self):
        self.second["channel"] = "different"
        self.invoke(False)
        self.hosts[1].close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
