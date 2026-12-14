#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""UV-26 for a previously authenticated, signed final Floorp package."""

import argparse
from contextlib import contextmanager, ExitStack
from datetime import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import socket
import tempfile
import threading


SOURCE = Path(__file__).parent / "src"
MODES = ["production", "dev", "test"]
INVOKE = """const done = arguments[arguments.length - 1];
runFinalProbe({ ChromeUtils, Services, Components, IOUtils, PathUtils }, arguments[0], checkBuiltinGates)
  .then(done, () => done({ status: "failed" }));"""


class Rejected(ValueError):
    """Only fixed, local reason codes may appear in the report."""


def check(ok, code):
    if not ok:
        raise Rejected(code)


def runtime_helpers():
    spec = importlib.util.spec_from_file_location(
        "native_runtime_helpers", Path(__file__).parent / "app-shim/test-runtime.py")
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    return helper


def validate_record(record, args):
    # The final-package workflow authenticates the archive and its associated
    # native record upstream. Bind this trial to that record's v2 identifiers.
    # Match the closed objects in release_provenance.ts.
    check(set(record) == {"schema_version", "verification", "floorp", "runtime", "floorp_package",
                          "target_key", "native_arch", "app_build_id", "platform_build_id", "build_id2",
                          "firefox_version"} and record["schema_version"] == 2 and record["verification"] ==
          {"status": "verified", "method": "full-version"}, "native-verification")
    floorp, runtime, package = record["floorp"], record["runtime"], record["floorp_package"]
    source_keys = {"repository", "head_sha", "workflow_run_id"}
    artifact_keys = {"artifact_id", "artifact_digest"}
    check(set(floorp) == source_keys and set(runtime) == source_keys | artifact_keys | {"expected_build_id"}
          and set(package) == artifact_keys | {"artifact_name", "unsigned"}, "native-fields")
    check(floorp["repository"] == "Floorp-Projects/Floorp" and
          runtime["repository"] == "Floorp-Projects/Floorp-Runtime" and
          re.fullmatch("[0-9a-f]{40}", args.expected_head) and floorp["head_sha"] == args.expected_head and
          re.fullmatch("[0-9a-f]{40}", runtime["head_sha"]), "source-mismatch")
    for value in (floorp["workflow_run_id"], runtime["workflow_run_id"],
                  runtime["artifact_id"], package["artifact_id"]):
        check(type(value) is int and 0 < value < 2**53, "invalid-artifact-id")
    for item in (runtime, package):
        check(re.fullmatch("sha256:[0-9a-f]{64}", item["artifact_digest"]), "invalid-digest")
    arch = platform.machine().lower()
    arch = {"amd64": "x86_64", "arm64": "aarch64"}.get(arch, arch)
    target, name = {
        ("Linux", "x86_64"): ("linux", "linux-x86_64"),
        ("Linux", "aarch64"): ("linuxAarch64", "linux-aarch64"),
        ("Windows", "x86_64"): ("windows", "windows-x86_64"),
        ("Darwin", "x86_64"): ("mac", "mac-universal"),
        ("Darwin", "aarch64"): ("mac", "mac-universal"),
    }.get((platform.system(), arch), (None, None))
    check(target and record["target_key"] == target and record["native_arch"] == arch and
          package["unsigned"] is False and package["artifact_name"] == f"noraneko-{name}-installer",
          "production-package")
    build = runtime["expected_build_id"]
    check(re.fullmatch("[0-9]{14}", build) and record["app_build_id"] == record["platform_build_id"] == build,
          "native-build-id")
    datetime.strptime(build, "%Y%m%d%H%M%S")
    check(re.fullmatch("[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
                       record["build_id2"]), "floorp-build-id")
    check(re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){1,2}", args.expected_firefox_version) and
          args.expected_firefox_version == record["firefox_version"] and
          re.fullmatch("[0-9][a-zA-Z0-9.+-]{0,63}", args.expected_floorp_version), "invalid-version")


def validate_result(result, record, version):
    check(isinstance(result, dict) and result.get("status") == "passed" and
          result.get("modes") == MODES, "probe-failed")
    identity = result.get("identity")
    expected = dict(version=record["firefox_version"], appBuildID=record["app_build_id"],
                    platformBuildID=record["platform_build_id"], floorpVersion=version,
                    buildID2=record["build_id2"], startupMode="production")
    check(isinstance(identity, dict) and set(identity) == set(expected) | {
        "httpLoaderAllowed", "sandboxLevel", "channel"} and
        all(identity[k] == v for k, v in expected.items()) and identity["httpLoaderAllowed"] is False and
        type(identity["sandboxLevel"]) is int and identity["sandboxLevel"] > 0 and
        isinstance(identity["channel"], str) and re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}", identity["channel"]),
        "running-identity")
    checks = result.get("checks")
    check(isinstance(checks, list) and checks and all(isinstance(s, str) and s.strip() for s in checks),
          "missing-checks")
    for mode in MODES:
        check(checks.count("no Core tab identity after TabOpen and flush for " + mode) == 1, "tab-identity")
    rows = result.get("modeResults")
    check(isinstance(rows, list) and len(rows) == len(MODES), "missing-modes")
    counts = dict(evaluations=0, launches=0, publications=0, acquisitionDenials=1)
    for row, mode in zip(rows, MODES):
        check(row == dict(counts, mode=mode) and all(type(row[k]) is int for k in counts), "mode-result")
    totals = {k: sum(row[k] for row in rows) for k in counts}
    check(all(type(result.get(k)) is int and result[k] == n for k, n in totals.items()), "probe-counts")
    return dict(identity=identity, modes=MODES, modeResults=rows, checkCount=len(checks),
                tabIdentityDenials=len(MODES), **totals)


@contextmanager
def loopback(report):
    # Count TCP accepts before TLS. Serve no certificate, trust root or data.
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        listener.settimeout(2)
        address = listener.getsockname()
        report["connections"] = 0

        def accept():
            connection, peer = listener.accept()
            connection.close()
            report["connections"] += 1
            return peer

        with socket.create_connection(address, timeout=2) as control:
            check(accept() == control.getsockname(), "loopback-control")
        report["listenerControl"] = report["connections"]
        check(report["listenerControl"] == 1, "loopback-count")
        report["connections"] = 0
        listener.settimeout(0.05)
        stop = threading.Event()
        drained = threading.Event()

        def observe():
            while True:
                try:
                    accept()
                except socket.timeout:
                    if stop.is_set():
                        drained.set()
                        return
                except OSError:
                    return

        worker = threading.Thread(target=observe, daemon=True)
        worker.start()
        try:
            yield f"https://127.0.0.1:{address[1]}"
        finally:
            # Drain pending connections after the owned browser has exited.
            stop.set()
            worker.join(timeout=2)
            check(drained.is_set() and not worker.is_alive(), "listener-failed")
            check(report["connections"] == 0, "unexpected-connection")


def preferences(port):
    prefs = {
        "marionette.port": port, "browser.shell.checkDefaultBrowser": False,
        "browser.aboutwelcome.enabled": False, "browser.startup.page": 0,
        "browser.startup.homepage": "about:blank", "browser.startup.homepage_override.mstone": "ignore",
        "browser.sessionstore.resume_from_crash": False, "app.update.enabled": False,
        "datareporting.policy.dataSubmissionEnabled": False, "dom.ipc.processPrelaunch.enabled": False,
        "floorp.workspaces.enabled": True, "floorp.tabstrip.wheelguard": 3,
        "nora.dev.hub_menu_feature": True, "nora.dev.hub_menu_manual_host": True,
        "nora.dev.hub_panel_menu_process": True, "nora.dev.workspace_tab_session": True,
        "nora.dev.tab_session_identity": True,
    }
    for feature in ("findbar_placement", "back_button_visibility", "forward_button_visibility",
                    "multirow_newtab", "tab_strip_wheel_guard"):
        for kind in ("feature", "process"):
            prefs[f"nora.dev.{feature}_{kind}"] = True
    return prefs


def executable_hash(binary):
    with binary.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def exercise(args, scratch, report):
    check(not any(os.environ.get(f"MOZ_DISABLE_{name}_SANDBOX")
                  for name in ("CONTENT", "GMP", "RDD", "GPU")), "sandbox-disabled")
    data = args.native_record.read_bytes()
    record = json.loads(data)
    validate_record(record, args)
    browser = binary = args.browser.resolve(strict=True)
    if browser.is_dir():
        name = plistlib.loads((browser / "Contents/Info.plist").read_bytes())["CFBundleExecutable"]
        check(Path(name).name == name, "bundle-executable")
        binary = browser / "Contents/MacOS" / name
    report.update(commit=args.expected_head, nativeRecordSha256=hashlib.sha256(data).hexdigest(),
                  runtimeHead=record["runtime"]["head_sha"])
    for key, name in (("runtime", "runtime"), ("floorp_package", "package")):
        report[name] = {field: record[key][field] for field in ("artifact_id", "artifact_digest")}
    result = run_probe(browser, binary, scratch, report)
    report.update(validate_result(result, record, args.expected_floorp_version))


def browser_function(filename, name):
    # Marionette executes a script, not an ES module. Both source files
    # contain a single self-contained function checked by Deno.
    text = (SOURCE / filename).read_text(encoding="utf-8")
    marker = f"export async function {name}("
    check(text.count(marker) == 1, "gate-probe")
    return text.replace(marker, marker.removeprefix("export "))


def run_probe(browser, binary, scratch, report):
    probe = "\n".join((browser_function("feature_host_window_policy_gates.js", "checkBuiltinGates"),
                       browser_function("feature_host_final_probe.js", "runFinalProbe"), INVOKE))
    report.update(executableSha256=executable_hash(binary),
                  probeSha256=hashlib.sha256(probe.encode()).hexdigest())
    helper = runtime_helpers()
    profile = scratch / "profile"
    profile.mkdir(mode=0o700)
    with loopback(report) as origin, ExitStack() as cleanup:
        port = helper.unused_port()
        (profile / "user.js").write_text("".join(
            f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k, v in preferences(port).items()),
            encoding="utf-8")
        with open(os.devnull, "w") as log:
            host = helper.HostProcess(browser, binary, profile, scratch, log,
                                      launch_services=platform.system() == "Darwin")

        @cleanup.callback
        def close_host():
            try:
                check(host.poll() is None, "unexpected-host-exit")
            finally:
                host.close()
            check(host.is_requested_exit(host.returncode), "unconfirmed-host-exit")
            report["hostExitCode"] = host.returncode

        def connect():
            check(host.poll() is None, "browser-exited")
            try:
                return helper.Marionette(port)
            except OSError:
                return None

        client = helper.wait_for("Marionette", connect, 90)
        cleanup.callback(client.close)
        host.verify_session(client.session)
        check(host.verified and host.identity and type(host.pid) is int and host.pid > 0, "unverified-owner")
        report["ownedHostPid"] = host.pid
        client.context("chrome")
        helper.wait_for("packaged startup", lambda: client.script(
            'return !!window.wrappedJSObject.gBrowserInit?.delayedStartupFinished && '
            '!!Services.prefs.getStringPref("nora.startup.mode", "");'), 90)
        client.command("WebDriver:SetTimeouts", {"script": 45000})
        result = client.command("WebDriver:ExecuteAsyncScript", {"script": probe, "args": [origin]})
        check(host.poll() is None and host._matching_identity(host.pid) == host.identity and
              executable_hash(binary) == report["executableSha256"], "changed-browser")
        return result.get("value", result)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("browser", "native-record", "output"):
        parser.add_argument("--" + option, type=Path, required=True)
    for option in ("expected-floorp-version", "expected-firefox-version", "expected-head"):
        parser.add_argument("--" + option, required=True)
    args = parser.parse_args(argv)
    args.output.mkdir(parents=True, exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix="run-", dir=args.output.resolve()))
    report = dict(status="failed", os=platform.system(), architecture=platform.machine())
    try:
        with tempfile.TemporaryDirectory(dir=output) as scratch:
            exercise(args, Path(scratch), report)
        report["status"] = "passed"
    except Rejected as error:
        report["failure"] = str(error)
    except Exception:
        # Native errors, Marionette messages and browser output can include private data.
        report["failure"] = "unconfirmed-probe"
    path = output / "report.json"
    path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": report["status"], "report": str(path)}))
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
