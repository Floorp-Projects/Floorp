#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Exercise isolated Findbar and Back in an assembled MODE=test Floorp build.

The source revision is supplied by the operator. This trial does not authenticate
the build or provide release verification.
"""

import argparse
from contextlib import ExitStack
from datetime import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import tempfile


SPEC = importlib.util.spec_from_file_location(
    "final", Path(__file__).with_name("test-final-feature-host.py"))
final = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(final)
check = final.check
INVOKE = """const done = arguments[arguments.length - 1];
runTrialProbe({ ChromeUtils, Services, Components, IOUtils, PathUtils }, arguments[0])
  .then(done, () => done({ status: "failed" }));"""
SAMPLES = [("back-button-visibility", "v1"), ("findbar-placement", "v1"),
           ("findbar-placement", "v2"), ("findbar-placement", "v1"), ("findbar-placement", "v1")]
BACK, FIND = SAMPLES[0][0], SAMPLES[1][0]

# The record must include each observation, in order. Never copy arbitrary
# labels or host diagnostics from the browser to the evidence file.
START = ["trial identity", "trial configuration", "test module build", "automatic startup selections"]
VERIFY = ["one live child", "dedicated process without tabs", "child, journal and registration agree"]
ADMIT = [*VERIFY, "new process identity"]
RETIRED = "old actor retired"
INTACT = "tab identity, order and selection preserved"
WORK = "both synthetic tabs, their order, URLs, markers and new selection survive"
TWO = "two ordinary policy windows"
PRIVATE = "private window excluded from both policies"
END = ["no private marker in normal session or diagnostics", WORK, "exact evaluation count",
       "durable stops without process or registration"]
CHECKS = {
    "exercise": [*START, "trial uses an eligible ordinary window", "No usable tab snapshot before window readiness",
                 "no early observation during window restore", "bounded admission observes only after window readiness",
                 "fresh post-restore observation", *ADMIT, *ADMIT, TWO, PRIVATE,
                 "ordinary recovery menus offer Findbar update and stop",
                 "update committed", RETIRED, *ADMIT, TWO, PRIVATE, INTACT,
                 WORK, "Core recovery offers rollback", RETIRED, *ADMIT, TWO, PRIVATE,
                 "old update cannot target a restored v1 generation", INTACT, WORK,
                 "only the second window detached", "surviving window can still select both tabs",
                 RETIRED, *VERIFY, "Back survives Findbar retirement", PRIVATE,
                 "a new normal window offers resume without owning Findbar",
                 "a closed window cannot resume Findbar", PRIVATE, *ADMIT,
                 "only surviving normal windows regain the policy", INTACT, WORK, PRIVATE,
                 "Core menu confirms the resumed Findbar stop",
                 RETIRED, "second retirement preserves Back", PRIVATE, RETIRED, PRIVATE,
                 "private marker excluded from saved work", INTACT, *END],
    "restart": [*START, "restart offers resume without evaluating Findbar", *END],
}
IDENTITY_AFTER = {
    "automatic startup selections": "explicit Core ID trial",
    PRIVATE: "private tab has no Core ID",
    WORK: "work retains ordered Core IDs",
    "private marker excluded from saved work": "saved tabs retain their Core IDs",
}
MOVE_STEPS = [
    "workspace moves denied in private", "workspace move on a hidden tab",
    "workspace move requires a fresh observation", "workspace stop releases only the hide",
    "retired workspace move refused",
]
MOVE_AFTER = {
    "automatic startup selections": "explicit workspace move trial",
    WORK: "work retains committed workspace memberships",
    "private marker excluded from saved work": "saved tabs retain committed workspace memberships",
}
LIVE_AFTER = {
    "automatic startup selections": ["live workspace owner"],
    "fresh post-restore observation": ["competing admission leaves live workspace intact",
                                       "workspace switch keeps an independent tab"],
    PRIVATE: ["private workspace still excluded"],
    WORK: ["workspace selection and hidden work survive"],
    "private marker excluded from saved work": ["workspace membership on disk", "newly hidden page in the same checkpoint"],
    "restart offers resume without evaluating Findbar": ["newly hidden page restores after restart",
                                                         "reopened workspace can reveal saved work"],
}
STOPPED = [("disabled", FIND, 0), ("disabled", BACK, 0)]
OWNERSHIP = {
    "exercise": [("startup", BACK, 1), ("startup", FIND, 1),
                 ("two-windows", FIND, 2), ("two-windows", BACK, 2),
                 ("update", FIND, 2), ("update", BACK, 2), ("rollback", FIND, 2), ("rollback", BACK, 2),
                 ("after-close", FIND, 1), ("after-close", BACK, 1),
                 ("peer-only", FIND, 0), ("peer-only", BACK, 1),
                 ("disabled-late", FIND, 0), ("disabled-late", BACK, 2),
                 ("closed-offer", FIND, 0), ("closed-offer", BACK, 1),
                 ("resumed", FIND, 1), ("resumed", BACK, 1),
                 ("retired-again", FIND, 0), ("retired-again", BACK, 1), *STOPPED],
    "restart": STOPPED,
}


def preferences(port, *, tab_identity=False, workspace_moves=False, bundled_test=False,
                live_workspaces=False, seed=False):
    prefs = {
        "marionette.port": port, "browser.shell.checkDefaultBrowser": False,
        "browser.aboutwelcome.enabled": False, "browser.startup.page": 3,
        "browser.startup.homepage": "about:blank", "browser.startup.homepage_override.mstone": "ignore",
        "browser.sessionstore.resume_from_crash": False, "app.update.enabled": False,
        "datareporting.policy.dataSubmissionEnabled": False, "datareporting.healthreport.uploadEnabled": False,
        "toolkit.telemetry.enabled": False, "dom.ipc.processPrelaunch.enabled": False,
        "nora.dev.allow_http_loader": False,
    }
    for feature in ("findbar_placement", "back_button_visibility"):
        for kind in ("feature", "process"):
            prefs[f"nora.dev.{feature}_{kind}"] = True
    if tab_identity:
        prefs["nora.dev.tab_session_identity"] = True
    if workspace_moves or live_workspaces:
        prefs["nora.dev.workspace_tab_session"] = True
        prefs["floorp.workspaces.enabled"] = True
        if live_workspaces:
            prefs["noraneko.features.enabled"] = json.dumps({"common": ["./workspaces/index.ts"], "static": []})
            if seed:
                first, second = "10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002"
                prefs["floorp.workspaces.v4.store"] = json.dumps({
                    "defaultID": first, "order": [first, second],
                    "data": [[first, {"name": "First", "userContextId": 0}],
                             [second, {"name": "Second", "userContextId": 0}]],
                })
        elif bundled_test:
            # Only the synthetic move test owns this session. Leave the
            # chrome loader active and require the per-document marks.
            prefs["noraneko.features.enabled"] = json.dumps({"common": [], "static": []})
    return prefs


def positive(value):
    return type(value) is int and 0 < value < 2**53


def validate_result(result, boot, pid, *, tab_identity=False, workspace_moves=False, bundled_test=False,
                    live_workspaces=False):
    check(not live_workspaces or (bundled_test and not workspace_moves), "trial-configuration")
    check(boot in CHECKS and isinstance(result, dict) and set(result) == {
        "status", "boot", "channel", "sandboxLevel", "checks", "children", "evaluations", "findbar", "back", "ownership"
    } and result["status"] == "passed" and result["boot"] == boot and
        result["findbar"] == result["back"] == "disabled", "probe-failed")
    channel, level, checks = result["channel"], result["sandboxLevel"], result["checks"]
    check(isinstance(channel, str) and re.fullmatch("[a-zA-Z0-9._-]{1,64}", channel) and
          positive(level), "trial-configuration")
    expected_checks = []
    for label in CHECKS[boot]:
        if bundled_test:
            if label == "automatic startup selections":
                expected_checks.append("bundled chrome in original window")
            elif label == TWO and TWO not in expected_checks:
                expected_checks.append("bundled chrome in second and private windows")
                if live_workspaces:
                    expected_checks.append("live workspace window scopes")
            elif label == "a new normal window offers resume without owning Findbar":
                expected_checks.append("bundled chrome in late window")
                if live_workspaces:
                    expected_checks.append("late workspace owner")
        if workspace_moves and boot == "exercise" and label == WORK and WORK not in expected_checks:
            expected_checks.extend(MOVE_STEPS)
        if live_workspaces and label == "trial uses an eligible ordinary window":
            expected_checks.append("bundled restore control without workspace owner")
        expected_checks.append(label)
        if tab_identity and label in IDENTITY_AFTER:
            expected_checks.append(IDENTITY_AFTER[label])
        if workspace_moves and label in MOVE_AFTER:
            expected_checks.append(MOVE_AFTER[label])
        if live_workspaces and label in LIVE_AFTER:
            expected_checks.extend(LIVE_AFTER[label])
    check(checks == expected_checks, "missing-checks")
    ownership = result["ownership"]
    check(isinstance(ownership, list) and len(ownership) == len(OWNERSHIP[boot]), "missing-ownership")
    for sample, (phase, feature, n) in zip(ownership, OWNERSHIP[boot]):
        settled = dict(phase=phase, id=feature, observers=bool(n), windows=n, tracked=n, resources=n, childScopes=n,
                       pendingTasks=0, taskFailures=0, pendingStartup=0, readyWaiters=0, admissionTasks=0,
                       pendingDetaches=0, cleanupFailures=0)
        check(sample == settled and all(type(sample[k]) is type(v) for k, v in settled.items()), "unsettled-ownership")
    expected = SAMPLES if boot == "exercise" else []
    children = result["children"]
    check(isinstance(children, list) and len(children) == len(expected) and
          type(result["evaluations"]) is int and result["evaluations"] == len(expected), "trial-counts")
    pids, ids = {pid}, set()
    for row, sample in zip(children, expected):
        check(isinstance(row, dict) and set(row) == {"id", "version", "pid", "childID"} and
              (row["id"], row["version"]) == sample and positive(row["pid"]) and positive(row["childID"]) and
              row["pid"] not in pids and row["childID"] not in ids, "child-identity")
        pids.add(row["pid"])
        ids.add(row["childID"])
    return dict(boot=boot, channel=channel, sandboxLevel=level, checkCount=len(checks), children=children,
                ownership=ownership, evaluations=len(expected), findbar="disabled", back="disabled", ownedHostPid=pid)


def run_boot(helper, browser, binary, profile, scratch, script, report, boot):
    port = helper.unused_port()
    tab_identity = report["expected"].get("tabIdentity") is True
    workspace_moves = report["expected"].get("workspaceMoves") is True
    bundled = report["expected"].get("bundledTest") is True
    live_workspaces = report["expected"].get("liveWorkspaces") is True
    prefs = preferences(port, tab_identity=tab_identity, workspace_moves=workspace_moves, bundled_test=bundled,
                        live_workspaces=live_workspaces, seed=boot == "exercise")
    (profile / "user.js").write_text("".join(
        f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k, v in prefs.items()), encoding="utf-8")
    check(final.executable_hash(binary) == report["executableSha256"], "changed-browser")
    with ExitStack() as cleanup:
        with open(os.devnull, "w") as log:
            host = helper.HostProcess(browser, binary, profile, scratch, log,
                                      launch_services=platform.system() == "Darwin")

        cleanup.callback(host.close)

        def connect():
            check(host.poll() is None, "browser-exited")
            try:
                return helper.Marionette(port)
            except OSError:
                return None

        client = helper.wait_for("Marionette", connect, 90)
        cleanup.callback(client.close)
        host.verify_session(client.session)
        check(host.verified and host.identity and positive(host.pid), "unverified-owner")
        client.context("chrome")
        helper.wait_for("trial startup", lambda: client.script(
            'return !!window.wrappedJSObject.gBrowserInit?.delayedStartupFinished && '
            '!!Services.prefs.getStringPref("nora.startup.mode", "");'), 90)
        client.socket.settimeout(100)
        client.command("WebDriver:SetTimeouts", {"script": 90000})
        args = dict(report["expected"], boot=boot, pid=host.pid, profile=str(profile))
        result = client.command("WebDriver:ExecuteAsyncScript", {"script": script, "args": [args]})
        check(host.poll() is None and host._matching_identity(host.pid) == host.identity, "changed-owner")
        row = validate_result(result.get("value", result), boot, host.pid,
                              tab_identity=tab_identity, workspace_moves=workspace_moves, bundled_test=bundled,
                              live_workspaces=live_workspaces)
        # Require OS exit while the owning browser is still alive. Never signal
        # a PID taken from a probe or store a process listing in the evidence.
        for child in row["children"]:
            helper.wait_for("child exit", lambda: not host._process_rows(child["pid"]), 15)
        check(host.poll() is None and host._matching_identity(host.pid) == host.identity, "changed-owner")
        check(client.script("Services.tm.dispatchToMainThread(() => "
                            "Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); "
                            "return true;") is True, "quit-request")
        host.wait(timeout=30)
        # On macOS poll() is a liveness sentinel. On Windows the launcher's
        # exit alone cannot prove the adopted browser quit before cleanup.
        check(host.poll() == 0 and host.returncode == 0, "unconfirmed-host-exit")
        if helper.IS_WINDOWS and host.pid != host.process.pid:
            helper.wait_for("adopted browser exit", lambda: host._matching_identity(host.pid) != host.identity, 10)
    check(host.requested_signal is None and host.returncode == 0, "forced-host-exit")
    check(final.executable_hash(binary) == report["executableSha256"], "changed-browser")
    row["hostExitCode"] = host.returncode
    return row


def exercise(args, scratch, report):
    check(not any(os.environ.get(f"MOZ_DISABLE_{name}_SANDBOX")
                  for name in ("CONTENT", "GMP", "RDD", "GPU")), "sandbox-disabled")
    check(re.fullmatch("[0-9a-f]{40}", args.expected_head) and
          re.fullmatch("[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
                       args.expected_build_id2) and re.fullmatch("[0-9]{14}", args.expected_runtime_build_id) and
          re.fullmatch(r"[0-9]+(?:\.[0-9]+){1,2}", args.expected_firefox_version) and
          re.fullmatch("[0-9][a-zA-Z0-9.+-]{0,63}", args.expected_floorp_version), "invalid-build")
    datetime.strptime(args.expected_runtime_build_id, "%Y%m%d%H%M%S")
    browser = binary = args.browser.resolve(strict=True)
    if browser.is_dir():
        name = plistlib.loads((browser / "Contents/Info.plist").read_bytes())["CFBundleExecutable"]
        check(name and Path(name).name == name, "bundle-executable")
        binary = browser / "Contents/MacOS" / name
    script = final.browser_function("feature_host_trial_probe.js", "runTrialProbe") + "\n" + INVOKE
    expected = dict(buildID2=args.expected_build_id2, buildID=args.expected_runtime_build_id,
                    version=args.expected_firefox_version, floorpVersion=args.expected_floorp_version)
    if args.tab_identity:
        expected["tabIdentity"] = True
    if args.workspace_moves:
        expected["workspaceMoves"] = True
    if args.bundled_test:
        expected["bundledTest"] = True
    if args.live_workspaces:
        expected["liveWorkspaces"] = True
    report.update(expectedHead=args.expected_head, expected=expected, executableSha256=final.executable_hash(binary),
                  probeSha256=hashlib.sha256(script.encode()).hexdigest(), boots=[])
    helper = final.runtime_helpers()
    profile = scratch / "profile"
    profile.mkdir(mode=0o700)
    for boot in ("exercise", "restart"):
        row = run_boot(helper, browser, binary, profile, scratch, script, report, boot)
        if report["boots"]:
            check(all(report["boots"][0][k] == row[k] for k in ("channel", "sandboxLevel")), "changed-runtime")
        report["boots"].append(row)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--bundled-test", action="store_true",
                        help="Require the offline test loader in every ordinary and Private window")
    parser.add_argument("--tab-identity", action="store_true",
                        help="Check Core tab ID continuity and Private exclusion in the temporary trial profile")
    workspaces = parser.add_mutually_exclusive_group()
    workspaces.add_argument("--workspace-moves", action="store_true",
                            help="Check Core workspace moves, stop and restart using synthetic memberships")
    workspaces.add_argument("--live-workspaces", action="store_true",
                            help="Exercise the bundled Workspaces controller with two disposable workspaces")
    for option in ("browser", "output"):
        parser.add_argument("--" + option, type=Path, required=True)
    for option in ("head", "build-id2", "runtime-build-id", "firefox-version", "floorp-version"):
        parser.add_argument("--expected-" + option, required=True)
    args = parser.parse_args(argv)
    if args.live_workspaces and not args.bundled_test:
        parser.error("--live-workspaces requires --bundled-test")
    report = dict(status="failed", scope="assembled-test", os=platform.system(), architecture=platform.machine())
    try:
        args.output.mkdir(mode=0o700, parents=True)
        with tempfile.TemporaryDirectory() as scratch:
            try:
                exercise(args, Path(scratch).resolve(), report)
                report["status"] = "passed"
            except final.Rejected as error:
                report["failure"] = str(error)
            except Exception:
                # Browser responses, native errors and paths may contain private data.
                report["failure"] = "unconfirmed-probe"
        with (args.output / "report.json").open("x", encoding="utf-8") as stream:
            json.dump(report, stream, indent=2)
            stream.write("\n")
    except OSError:
        report["status"] = "failed"
    print(json.dumps({"status": report["status"]}))
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
