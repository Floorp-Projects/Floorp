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
           ("findbar-placement", "v2"), ("findbar-placement", "v1")]


def preferences(port):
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
    return prefs


def positive(value):
    return type(value) is int and 0 < value < 2**53


def validate_result(result, boot, pid):
    check(isinstance(result, dict) and set(result) == {
        "status", "boot", "channel", "sandboxLevel", "checks", "children", "evaluations", "findbar", "back"
    } and result["status"] == "passed" and result["boot"] == boot and
        result["findbar"] == result["back"] == "disabled", "probe-failed")
    channel, level, checks = result["channel"], result["sandboxLevel"], result["checks"]
    check(isinstance(channel, str) and re.fullmatch("[a-zA-Z0-9._-]{1,64}", channel) and
          positive(level), "trial-configuration")
    check(isinstance(checks, list) and checks and all(isinstance(s, str) and s.strip() for s in checks),
          "missing-checks")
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
                evaluations=len(expected), findbar="disabled", back="disabled", ownedHostPid=pid)


def run_boot(helper, browser, binary, profile, scratch, script, report, boot):
    port = helper.unused_port()
    (profile / "user.js").write_text("".join(
        f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k, v in preferences(port).items()), encoding="utf-8")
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
        row = validate_result(result.get("value", result), boot, host.pid)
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
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("browser", "output"):
        parser.add_argument("--" + option, type=Path, required=True)
    for option in ("head", "build-id2", "runtime-build-id", "firefox-version", "floorp-version"):
        parser.add_argument("--expected-" + option, required=True)
    args = parser.parse_args(argv)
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
