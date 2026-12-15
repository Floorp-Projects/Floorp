#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Exercise isolated Findbar and Back in an assembled MODE=test Floorp build.

Supply the assembled test build and revision, or run in a disposable checkout:
python3 tools/test-trial-feature-host.py --build-local --live-workspaces --output /new/path
Add --tab-identity to opt into persisted ordinary tab IDs in the temporary profile.
Add --findbar-layout --restart-update to carry an updated child through normal quit.
Add --stall-findbar to check two fault profiles with Back stopped or active at quit.
This trial does not authenticate the build or provide release verification.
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
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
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
EARLY = "dedicated Findbar reply before native restore"
BUSY = "busy state refuses the old cursor despite a live Findbar"
REFUSED = "new request refused while native restore is busy"
LATE = "same Findbar child replies after native restore"
MATCHED = "early and late arrivals agree on the restored tab order and selection"
RESTORE_CHECKS = [EARLY, BUSY, REFUSED, LATE, MATCHED]
END = ["no private marker in normal session or diagnostics", WORK, "exact evaluation count",
       "durable stops without process or registration"]
CHECKS = {
    "exercise": [*START, "trial uses an eligible ordinary window", EARLY, BUSY, REFUSED,
                 "No usable tab snapshot before window readiness",
                 "no early observation during window restore", "bounded admission observes only after window readiness",
                 LATE, MATCHED, "fresh post-restore observation", *ADMIT, *ADMIT, TWO, PRIVATE,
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
LAYOUT_BEFORE = {
    "ordinary recovery menus offer Findbar update and stop": "Findbar starts above content",
    INTACT: "Findbar moves below content after update",
    "old update cannot target a restored v1 generation": "Findbar returns above content on rollback",
}
LAYOUT_AFTER = {
    "Back survives Findbar retirement": "Findbar is below content when disabled",
    "only surviving normal windows regain the policy": "Findbar returns above content on resume",
    "second retirement preserves Back": "menu stop returns Findbar below content",
    "restart offers resume without evaluating Findbar": "restarted Findbar remains below content",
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


# Fault checks run only in independent, owned test profiles. The target
# and bounded duration are fixed by the existing test actor.
STALL_ACTOR = ROOT / "browser-features/chrome/test/utils/feature-host/FindbarStallChild.sys.mjs"
STALL_FINAL = [("quarantined", FIND, 0), ("disabled", BACK, 0)]
SURVIVOR = [("quarantined", FIND, 0), ("survivor", BACK, 1)]
STALL_START = ("stall", "stall-active")
STALL_CHILDREN = {**{boot: [(BACK, "v1"), (FIND, "v1")] for boot in STALL_START},
                  "quarantine": [], "peer-restart": [(BACK, "v1")]}
STALL_CHECKS = [*START, *ADMIT, *ADMIT, "the stalled process consumed CPU",
                "Core menu and tab switch during the stall", "live generation offers observed during the stall", RETIRED,
                "abnormal child exit rejected both queries", "only Findbar quarantined on disk",
                "retired controls leave both journals, tabs and registrations intact",
                "Back still controls only its own window effect",
                *VERIFY, "same Back process answers after the stall"]
STALL_OWNERS = [("startup", BACK, 1), ("startup", FIND, 1), ("peer-only", FIND, 0),
                ("peer-only", BACK, 1)]
CHECKS.update({
    "stall": [*STALL_CHECKS, RETIRED, "Back stopped independently", WORK, "exact evaluation count"],
    "quarantine": [*START, "quarantine survived without reactivation", WORK, "exact evaluation count"],
    "stall-active": [*STALL_CHECKS, "verified Back remains active through normal quit", WORK,
                     "exact evaluation count"],
    "peer-restart": [*START, *ADMIT, "only Back restarts from the previous selection", RETIRED,
                     "Core stops Back after independent restart", WORK, "exact evaluation count"],
})
OWNERSHIP.update({
    "stall": [*STALL_OWNERS, *STALL_FINAL],
    "quarantine": STALL_FINAL,
    "stall-active": [*STALL_OWNERS, *SURVIVOR],
    "peer-restart": [*SURVIVOR, *STALL_FINAL],
})

# Extra boots follow the original two complete controls. One Findbar v2
# process remains live at normal quit. Back is never re-enabled.
UPDATE_CHILDREN = {
    "carry": [(FIND, "v1"), (FIND, "v2")],
    "updated": [(FIND, "v2"), (FIND, "v1")],
    "settled": [],
}
LATE_TAB = "post-update tab and history remain reachable"
UPDATE_PEER = "Back remains stopped across update restart"
CHECKS.update({
    "carry": [*START, "prior disable verified before resume", *ADMIT,
              "resumed Findbar above content", RETIRED, *ADMIT,
              "updated Findbar below content before shutdown", LATE_TAB,
              UPDATE_PEER, *END[:-1], "verified v2 remains active for normal shutdown"],
    "updated": [*START, "successful startup follows the exact menu update",
                *ADMIT, "restarted v2 below content", LATE_TAB, RETIRED, *ADMIT,
                "rollback restores Findbar above content", LATE_TAB, RETIRED,
                "disabled Findbar after rollback", LATE_TAB, UPDATE_PEER, *END],
    "settled": [*START, "no automatic reactivation after rollback",
                "final disabled Findbar below content", LATE_TAB, UPDATE_PEER, *END],
})
OWNERSHIP.update({
    "carry": [("carry", FIND, 1), ("carry", BACK, 0)],
    "updated": [("restored", FIND, 1), ("restored", BACK, 0),
                ("reverted", FIND, 1), ("reverted", BACK, 0), *STOPPED],
    "settled": STOPPED,
})


def check_continuity(previous, current):
    # Disabled hosts do no evaluation or writes on restart. A selected
    # healthy version records a new boot attempt, not another user command.
    before, after = previous["receipts"], current["receipts"]
    if current["boot"] == "restart":
        valid = before[-2:] == after
    elif current["boot"] == "carry":
        valid = before == after[:2]
    elif current["boot"] == "updated":
        valid = before[1] == after[0] and before[-1] == after[1] and before[-1]["after"] < after[2]["after"]
    else:
        valid = current["boot"] == "settled" and [before[-1], before[0]] == after
    check(valid, "changed-menu-receipts")


def preferences(port, *, tab_identity=False, workspace_moves=False, bundled_test=False,
                live_workspaces=False, findbar_layout=False, seed=False):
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
    if findbar_layout:
        common = ["./ui-custom/index.ts"]
        if live_workspaces:
            common.append("./workspaces/index.ts")
        prefs["noraneko.features.enabled"] = json.dumps({"common": common, "static": []})
        prefs["floorp.design.configs"] = json.dumps({"uiCustomization": {"navbar": {"searchBarTop": True}}})
    return prefs


def positive(value):
    return type(value) is int and 0 < value < 2**53


def verify_menu_receipts(rows, boot):
    sequence = [(FIND, "update", "v2"), (FIND, "rollback", "v1"), (FIND, "disable", "v1"),
                (FIND, "enable", "v1"), (FIND, "disable", "v1"), (BACK, "disable", "v1")]
    if boot in ("restart", "settled"):
        sequence = sequence[-2:]
    elif boot == "carry":
        sequence = [*sequence[-2:], (FIND, "enable", "v1"), (FIND, "update", "v2")]
    elif boot == "updated":
        sequence = [sequence[-1], sequence[0], (FIND, "startup_recovery", "v2"), *sequence[1:3]]
    check(isinstance(rows, list) and len(rows) == len(sequence), "menu-receipt")
    revisions = {}
    for row, action in zip(rows, sequence):
        check(isinstance(row, dict) and set(row) == {"id", "op", "version", "before", "after"} and
              (row["id"], row["op"], row["version"]) == action and
              positive(row["before"]) and positive(row["after"]) and row["before"] < row["after"] and
              revisions.get(row["id"], row["before"]) == row["before"], "menu-receipt")
        revisions[row["id"]] = row["after"]


def validate_result(result, boot, pid, *, tab_identity=False, workspace_moves=False, bundled_test=False,
                    live_workspaces=False, findbar_layout=False, restart_update=False, stall_findbar=False):
    check((boot in STALL_CHILDREN) == stall_findbar, "trial-configuration")
    if stall_findbar:
        check(bundled_test and not any((tab_identity, workspace_moves, live_workspaces, findbar_layout,
                                        restart_update)), "trial-configuration")
    check(not restart_update or findbar_layout, "trial-configuration")
    check(boot not in UPDATE_CHILDREN or restart_update, "trial-configuration")
    back = "active" if boot == "stall-active" else "disabled"
    selected = "quarantined" if stall_findbar else "active" if boot == "carry" else "disabled"
    check(not findbar_layout or bundled_test, "trial-configuration")
    check(not live_workspaces or (bundled_test and not workspace_moves), "trial-configuration")
    fields = {
        "status", "boot", "channel", "sandboxLevel", "checks", "children", "evaluations", "findbar", "back", "ownership"
    }
    if boot in STALL_START:
        fields.add("stall")
    if findbar_layout:
        fields.add("receipts")
    check(boot in CHECKS and isinstance(result, dict) and set(result) == fields and
        result["status"] == "passed" and result["boot"] == boot and
        result["findbar"] == selected and result["back"] == back, "probe-failed")
    if findbar_layout:
        verify_menu_receipts(result["receipts"], boot)
    if boot in STALL_START:
        sample = result["stall"]
        check(isinstance(sample, dict) and set(sample) == {"cpuMs", "elapsedMs", "abnormal"} and
              sample["abnormal"] is True and positive(sample["cpuMs"]) and sample["cpuMs"] >= 100 and
              positive(sample["elapsedMs"]) and sample["elapsedMs"] < 12000, "stall-evidence")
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
        if findbar_layout and label in LAYOUT_BEFORE and label not in expected_checks:
            expected_checks.append(LAYOUT_BEFORE[label])
        expected_checks.append(label)
        if findbar_layout and label in LAYOUT_AFTER:
            expected_checks.append(LAYOUT_AFTER[label])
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
    expected = SAMPLES if boot == "exercise" else UPDATE_CHILDREN.get(boot, STALL_CHILDREN.get(boot, []))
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
                ownership=ownership, evaluations=len(expected), findbar=selected, back=back, ownedHostPid=pid,
                **({"stall": result["stall"]} if boot in STALL_START else {}),
                **({"restoreChecks": [s for s in checks if s in RESTORE_CHECKS]} if boot == "exercise" else {}),
                **({"receipts": result["receipts"]} if findbar_layout else {}))


def run_boot(helper, browser, binary, profile, scratch, script, report, boot):
    port = helper.unused_port()
    tab_identity = report["expected"].get("tabIdentity") is True
    workspace_moves = report["expected"].get("workspaceMoves") is True
    bundled = report["expected"].get("bundledTest") is True
    live_workspaces = report["expected"].get("liveWorkspaces") is True
    layout = report["expected"].get("findbarLayout") is True
    prefs = preferences(port, tab_identity=tab_identity, workspace_moves=workspace_moves, bundled_test=bundled,
                        live_workspaces=live_workspaces, findbar_layout=layout, seed=boot == "exercise")
    if boot in STALL_CHILDREN:
        prefs["noraneko.features.enabled"] = json.dumps({"common": [], "static": []})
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
        if boot in STALL_START:
            source = STALL_ACTOR.read_bytes()
            check(hashlib.sha256(source).hexdigest() == report["stallFixtureSha256"], "changed-stall-fixture")
            extensions = profile / "extensions"
            extensions.mkdir(mode=0o700, exist_ok=True)
            check(extensions.resolve(strict=True) == extensions, "stall-fixture-path")
            folder = extensions / "fh-stall"
            folder.mkdir(mode=0o700)
            with (folder / STALL_ACTOR.name).open("xb") as actor:
                actor.write(source)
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
                              live_workspaces=live_workspaces, findbar_layout=layout,
                              restart_update=report["expected"].get("restartUpdate") is True,
                              stall_findbar=report["expected"].get("stallFindbar") is True)
        # Validate the exact feature and version above before choosing the
        # child that must remain live until quit. Never signal a reported PID.
        retired = row["children"]
        active = None
        if boot == "carry":
            retired, active = retired[:-1], retired[-1]
        elif boot == "stall-active":
            active, retired = retired[0], retired[1:]
        for child in retired:
            helper.wait_for("child exit", lambda: not host._process_rows(child["pid"]), 15)
        check(host.poll() is None and host._matching_identity(host.pid) == host.identity, "changed-owner")
        if active is not None:
            check(host._process_rows(active["pid"]), "missing-active-child")
        check(client.script("Services.tm.dispatchToMainThread(() => "
                            "Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); "
                            "return true;") is True, "quit-request")
        host.wait(timeout=30)
        # On macOS poll() is a liveness sentinel. On Windows the launcher's
        # exit alone cannot prove the adopted browser quit before cleanup.
        check(host.poll() == 0 and host.returncode == 0, "unconfirmed-host-exit")
        if helper.IS_WINDOWS and host.pid != host.process.pid:
            helper.wait_for("adopted browser exit", lambda: host._matching_identity(host.pid) != host.identity, 10)
        if active is not None:
            helper.wait_for("active child exit", lambda: not host._process_rows(active["pid"]), 15)
    check(host.requested_signal is None and host.returncode == 0, "forced-host-exit")
    check(final.executable_hash(binary) == report["executableSha256"], "changed-browser")
    row["hostExitCode"] = host.returncode
    return row


def checkout():
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=ROOT, stderr=subprocess.DEVNULL).strip()
    return git("rev-parse", "HEAD").decode("ascii"), bool(git("status", "--porcelain"))


def build_test():
    result = subprocess.run(["deno", "task", "feles-build", "feature-host-test"], cwd=ROOT,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    check(result.returncode == 0, "local-build-failed")


def local_runtime():
    target = {"Linux": "linux", "Windows": "windows", "Darwin": "macos"}.get(platform.system())
    arch = platform.machine().lower()
    arch = "universal" if target == "macos" else {"amd64": "x86_64", "arm64": "aarch64"}.get(arch, arch)
    raw = (ROOT / "floorp-runtime.lock.json").read_bytes()
    lock = json.loads(raw)
    commit = lock["source"]["commit"]
    check(type(commit) is str and re.fullmatch("[a-f0-9]{40}", commit), "invalid-runtime-commit")
    choices = [a for a in lock["artifacts"] if a["platform"] == target and a["architecture"] == arch]
    check(target and len(choices) == 1, "unsupported-local-runtime")
    artifact = choices[0]
    expected = {key: artifact[key] for key in ("buildId", "version", "architecture", "platform")}
    expected.update(sourceCommit=commit, sourceTree=lock["source"]["tree"],
                    artifactSha256=artifact["asset"]["sha256"], artifactId=artifact["asset"]["id"],
                    applicationIniAssetSha256=artifact["applicationIniAsset"]["sha256"],
                    applicationIniAssetId=artifact["applicationIniAsset"]["id"])
    return expected, hashlib.sha256(raw).hexdigest()


def local_evidence(resources, runtime, lock_hash):
    receipt = (ROOT / "_dist/bin/.floorp-runtime-lock.json").read_bytes()
    installed = json.loads(receipt)
    check(all(installed.get(k) == v for k, v in runtime.items()), "local-runtime-mismatch")
    # The executable is only the launcher. Check both manifests and the linked
    # feature, module and startup trees, including generated chunks.
    mounts = resources / "noraneko-devdir"
    # The injected entry point and both sides of delayed startup live
    # outside the mounted trees. A receipt alone cannot detect edits here.
    browser = resources / "browser/chrome/browser/content/browser"
    files = [resources / "chrome.manifest", mounts / "noraneko.manifest",
             browser / "browser.xhtml", browser / "browser-init.js",
             resources / "modules/BrowserUtils.sys.mjs"]
    for name, source, entry in [("content", "loader-features", "core.js"),
                                ("resource", "loader-modules", "modules/BrowserGlue.sys.mjs"),
                                ("startup", "startup", "chrome_root.js")]:
        folder = mounts / name
        check(folder.samefile(ROOT / "bridge" / source / "_dist") and (folder / entry).is_file(),
              "local-mount-mismatch")
        files.extend(path for path in folder.rglob("*") if path.is_file())
    parts = sorted((path.relative_to(resources).as_posix(), final.executable_hash(path)) for path in files)
    return dict(runtimeCommit=runtime["sourceCommit"], runtimeLockSha256=lock_hash,
                installedLockSha256=hashlib.sha256(receipt).hexdigest(),
                chromeSha256=hashlib.sha256(json.dumps(parts).encode()).hexdigest())


def prepare_local(args, report):
    head, dirty = checkout()
    runtime, lock_hash = local_runtime()
    version = json.loads((ROOT / "package.json").read_bytes())["version"]
    marker = ROOT / "_dist/buildid2"
    previous = marker.read_text().strip() if marker.exists() else None
    build_test()
    build_id = marker.read_text().strip()
    check(build_id != previous, "stale-build-id")
    resources = ROOT / "_dist/bin/floorp"
    if runtime["platform"] == "macos":
        args.browser = resources / "Floorp.app"
        resources = args.browser / "Contents/Resources"
    else:
        args.browser = resources / ("floorp.exe" if runtime["platform"] == "windows" else "floorp")
    args.expected_head, args.expected_build_id2 = head, build_id
    args.expected_runtime_build_id = runtime["buildId"]
    args.expected_firefox_version, args.expected_floorp_version = runtime["version"], version
    evidence = local_evidence(resources, runtime, lock_hash)
    report["assembly"] = dict(evidence, sourceDirty=dirty)

    def verify():
        revision, modified = checkout()
        check(head == revision and local_runtime() == (runtime, lock_hash), "changed-source")
        report["assembly"]["sourceDirty"] |= modified
        check(marker.read_text().strip() == build_id and local_evidence(resources, runtime, lock_hash) == evidence,
              "changed-assembly")
    return verify


def exercise(args, scratch, report):
    check(not any(os.environ.get(f"MOZ_DISABLE_{name}_SANDBOX")
                  for name in ("CONTENT", "GMP", "RDD", "GPU")), "sandbox-disabled")
    verify = prepare_local(args, report) if args.build_local else None
    if verify:
        verify()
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
    build = dict(buildID2=args.expected_build_id2, buildID=args.expected_runtime_build_id,
                 version=args.expected_firefox_version, floorpVersion=args.expected_floorp_version)
    expected = dict(build)
    if args.tab_identity:
        expected["tabIdentity"] = True
    if args.workspace_moves:
        expected["workspaceMoves"] = True
    if args.bundled_test:
        expected["bundledTest"] = True
    if args.live_workspaces:
        expected["liveWorkspaces"] = True
    if args.findbar_layout:
        expected["findbarLayout"] = True
    if args.restart_update:
        expected["restartUpdate"] = True
    report.update(expectedHead=args.expected_head, expected=expected, executableSha256=final.executable_hash(binary),
                  probeSha256=hashlib.sha256(script.encode()).hexdigest(), boots=[])
    helper = final.runtime_helpers()
    profile = scratch / "profile"
    profile.mkdir(mode=0o700)
    boots = ["exercise", "restart"]
    if args.restart_update:
        boots.extend(UPDATE_CHILDREN)
    for boot in boots:
        row = run_boot(helper, browser, binary, profile, scratch, script, report, boot)
        if verify:
            verify()
        if report["boots"]:
            check(all(report["boots"][0][k] == row[k] for k in ("channel", "sandboxLevel")), "changed-runtime")
            if args.findbar_layout:
                check_continuity(report["boots"][-1], row)
        report["boots"].append(row)

    if args.stall_findbar:
        # Neither the controls nor the two independent shutdown choices
        # may inherit a selection or receipt from one another.
        report["stallFixtureSha256"] = hashlib.sha256(STALL_ACTOR.read_bytes()).hexdigest()
        report["stallProfile"] = dict(build, bundledTest=True, stallFindbar=True)
        fault = dict(report, expected=report["stallProfile"])
        for start, restart, confirmed in (("stall", "quarantine", "quarantineUnchanged"),
                                          ("stall-active", "peer-restart", "peerQuarantineUnchanged")):
            isolated = scratch / (start + "-profile")
            isolated.mkdir(mode=0o700)
            journal = isolated / ("floorp-feature-" + FIND) / "state.json"
            for boot in (start, restart):
                row = run_boot(helper, browser, binary, isolated, scratch, script, fault, boot)
                if verify:
                    verify()
                check(all(report["boots"][0][k] == row[k] for k in ("channel", "sandboxLevel")), "changed-runtime")
                check(not journal.is_symlink() and journal.is_file() and 0 < journal.stat().st_size <= 262144,
                      "missing-quarantine")
                if boot == start:
                    saved = journal.read_bytes()
                else:
                    check(journal.read_bytes() == saved, "changed-quarantine")
                    report[confirmed] = True
                report["boots"].append(row)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--build-local", action="store_true",
                        help="Build the checkout's offline test Runtime and check its inputs across all boots")
    parser.add_argument("--bundled-test", action="store_true",
                        help="Require the offline test loader in every ordinary and Private window")
    parser.add_argument("--findbar-layout", action="store_true",
                        help="Use recovery menu commands and verify saved outcomes and open Findbar placement")
    parser.add_argument("--restart-update", action="store_true",
                        help="Verify an active update, rollback and final disable across additional normal restarts")
    parser.add_argument("--stall-findbar", action="store_true",
                        help="Exercise a bounded Findbar stall and restart in a separate bundled test profile")
    parser.add_argument("--tab-identity", action="store_true",
                        help="Check Core tab ID continuity and Private exclusion in the temporary trial profile")
    workspaces = parser.add_mutually_exclusive_group()
    workspaces.add_argument("--workspace-moves", action="store_true",
                            help="Check Core workspace moves, stop and restart using synthetic memberships")
    workspaces.add_argument("--live-workspaces", action="store_true",
                            help="Exercise the bundled Workspaces controller with two disposable workspaces")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--browser", type=Path)
    for option in ("head", "build-id2", "runtime-build-id", "firefox-version", "floorp-version"):
        parser.add_argument("--expected-" + option)
    args = parser.parse_args(argv)
    inputs = [args.browser, args.expected_head, args.expected_build_id2, args.expected_runtime_build_id,
              args.expected_firefox_version, args.expected_floorp_version]
    if args.build_local:
        if any(value is not None for value in inputs):
            parser.error("--build-local cannot replace supplied build inputs")
        args.bundled_test = True
    elif any(value is None for value in inputs):
        parser.error("supply --browser and all --expected-* options, or --build-local")
    if args.stall_findbar and not args.bundled_test:
        parser.error("--stall-findbar requires --bundled-test or --build-local")
    if args.live_workspaces and not args.bundled_test:
        parser.error("--live-workspaces requires --bundled-test")
    if args.restart_update and not args.findbar_layout:
        parser.error("--restart-update requires --findbar-layout")
    if args.findbar_layout and not args.bundled_test:
        parser.error("--findbar-layout requires --bundled-test")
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
