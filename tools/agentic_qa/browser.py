# SPDX-License-Identifier: MPL-2.0
"""Product runner. Install one immutable package and use one isolated profile per case."""

import base64
from contextlib import ExitStack, contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import secrets
import subprocess
import tarfile
import tempfile
import time

import backup
import local_pages
import pwa
from settings_ui import ControlUnavailable, Mismatch, controls


HERE = Path(__file__).resolve().parent


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, HERE.parent / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


native = _load("native", "app-shim/test-runtime.py")
session = _load("session", "workspace-restart-development/session.py")
ACTIONS = (HERE / "actions.js.txt").read_text(encoding="utf-8")


class Regression(Exception):
    """An operation on a verified product failed its observable contract."""


def _env():
    # Never inherit controller credentials, runner file commands or a loader override.
    allowed = {
        "HOME", "PATH", "LANG", "DISPLAY", "XAUTHORITY", "MOZ_HEADLESS",
        "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "WINDIR",
        "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "COMSPEC", "PATHEXT",
        "TEMP", "TMP", "TMPDIR", "USER", "USERNAME", "XDG_RUNTIME_DIR",
    }
    env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
    # SHGetKnownFolderPath needs the drive to resolve ProgramData for
    # Gecko's UpdRootD and the Start Menu shortcut log. No path or arguments.
    drive = os.environ.get("SYSTEMDRIVE", "")
    if platform.system() == "Windows" and re.fullmatch("[A-Za-z]:", drive):
        env["SYSTEMDRIVE"] = drive
    return env


def _target():
    os_name = {"Darwin": "macos", "Windows": "windows", "Linux": "linux"}[platform.system()]
    arch = {"x86_64": "x64", "amd64": "x64", "arm64": "arm64", "aarch64": "arm64"}
    return os_name + "-" + arch[platform.machine().lower()]


def _install(package, root, expected, *, native_shortcuts=False):
    package = package.resolve(strict=True)
    if "sha256" in expected:
        with package.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if digest != expected["sha256"].removeprefix("sha256:"):
            raise ValueError("Different package")
    root.mkdir()

    def run(args):
        subprocess.run(args, check=True, timeout=120, env=_env(), cwd=root,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)

    if platform.system() == "Linux":
        with tarfile.open(package, "r:xz") as archive:
            archive.extractall(root, filter="data")
        binary, = [p for p in root.rglob("floorp") if p.is_file() and not p.is_symlink()]
    elif platform.system() == "Darwin":
        mount = root / "mount"
        mount.mkdir()
        app = root / "Floorp.app"
        run(["hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, package])
        try:
            run(["ditto", mount / "Floorp.app", app])
        finally:
            run(["hdiutil", "detach", mount])
        info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
        binary = app / "Contents/MacOS" / info["CFBundleExecutable"]
    else:
        # The SFX passes switches to NSIS, which expects quotes around the value only.
        install = root / "app"
        # Use the normal Start Menu registration in disposable Windows guests
        # for the native shortcut log. Never register a shortcut on local hosts.
        start = "true" if (native_shortcuts and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
                           and os.environ.get("GITHUB_ACTIONS") == "true") else "false"
        run(f'"{package}" -y /S /InstallDirectoryPath="{install}" /DesktopShortcut=false '
            f'/DesktopLauncher=false /StartMenuShortcut={start} /PrivateBrowsingShortcut=false '
            '/TaskbarShortcut=false /MaintenanceService=false /RegisterDefaultAgent=false')
        binary = install / "floorp.exe"
    binary = binary.resolve(strict=True)
    if not binary.is_relative_to(root):
        raise ValueError("Unexpected executable")
    version = subprocess.check_output([binary, "--full-version"], cwd=binary.parent, timeout=30,
                                      stderr=subprocess.DEVNULL, env=_env(), text=True)
    if version.split()[-3:] != [expected["version"], expected["build_id"], expected["build_id"]]:
        raise ValueError("Native version mismatch")
    return binary


def _windows_guest_idle():
    """Do not overlap a fresh launch with content processes from the previous one."""
    if not (platform.system() == "Windows" and os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("QA_OFFLINE") == "Windows"):
        return
    # The verified launcher and parent can exit before Gecko's helpers.
    # Observe only the process count on this disposable single-product guest.
    # No process is terminated, and no browser operation is retried.
    script = """
        $ErrorActionPreference = "Stop"
        $elapsed = [Diagnostics.Stopwatch]::StartNew()
        $count = 0
        do {
            $live = @(Get-Process | Where-Object ProcessName -eq 'floorp').Count
            if ($live -eq 0) { Write-Output $count; exit 0 }
            $count++
            Start-Sleep -Milliseconds 100
        } while ($elapsed.ElapsedMilliseconds -lt 5000)
        exit 1
    """
    result = subprocess.run(["pwsh", "-NoProfile", "-NonInteractive", "-Command", script],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                            env=_env(), timeout=10)
    if result.returncode or not re.fullmatch(rb"[0-9]{1,2}", result.stdout.strip()):
        raise ControlUnavailable("windows-guest-busy")
    print("Windows prelaunch busy samples:", int(result.stdout), flush=True)


@contextmanager
def _browser(binary, profile, port, expected, events):
    _windows_guest_idle()
    with open(os.devnull, "wb") as log:
        # Let the product choose the startup document and restore the selection.
        # A command-line URL requests a competing navigation on every launch.
        host = native.HostProcess(binary, binary, profile, profile.parent, log, env=_env(), open_blank=False)
    client = None
    stage = "marionette-session"
    try:
        def connect():
            code = host.poll()
            if code is not None:
                if type(code) is int and -128 <= code <= 4294967295:
                    raise Regression(f"early-exit-{code}")
                raise Regression("early-exit")
            try:
                return native.Marionette(port, max_frame=8 * 1024 * 1024)
            except ConnectionRefusedError:
                return None

        client = native.wait_for("product startup", connect, 60)
        stage = "verify-session"
        host.verify_session(client.session)
        stage = "chrome-context"
        client.context("chrome")
        stage = "product-identity"
        identity = client.script("""
            const {NoranekoConstants:N} = ChromeUtils.importESModule(
              "resource://noraneko/modules/NoranekoConstants.sys.mjs");
            const app = Services.appinfo;
            return {version: app.version, build_id: app.appBuildID, platform_id: app.platformBuildID,
              floorp_version: N.version2, build_id2: N.buildID2, abi: app.XPCOMABI.split("-")[0]};
        """)
        abi = {"x64": "x86_64", "arm64": "aarch64"}[_target().split("-")[1]]
        if (identity["version"] != expected["version"] or identity["abi"] != abi
                or identity["build_id"] != expected["build_id"] or identity["platform_id"] != expected["build_id"]
                or identity["floorp_version"] != expected["floorp_version"]
                or not re.fullmatch(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", identity["build_id2"])
                or ("build_id2" in expected and identity["build_id2"] != expected["build_id2"])):
            raise ValueError("Unexpected running product")
        events.append({"boot": identity})
        stage = None
        yield client, identity
        client.script("window.setTimeout(() => Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit), 300);")
        host.wait(timeout=30)
        if host.returncode != 0:
            raise Regression("unclean-exit")
        events.append({"exit": host.returncode})
    except TimeoutError:
        # Do not mislabel a case or shutdown timeout as a startup failure.
        if stage is None:
            raise
        phase = "restart" if any("exit" in event for event in events) else "startup"
        raise ControlUnavailable(f"{phase}-{stage}-timeout") from None
    finally:
        try:
            if client:
                client.socket.close()
        finally:
            host.close()


START_TAB = """
const gb = window.wrappedJSObject.gBrowser;
const tab = gb.selectedTab;
function check() {
  if (!tab?.linkedPanel) return "unlinked";
  if (tab.hidden) return "hidden";
  if (tab.hasAttribute("pending")) return "pending";
  const bc = gb.selectedBrowser?.browsingContext;
  if (!bc?.isActive) return "inactive";
  if (!bc.currentWindowGlobal) {
    // Do not navigate, restore or replace the failed starter. Keep the last
    // readiness state observable without exposing its URL or profile details.
    const browser = gb.selectedBrowser;
    if (!browser.isConnected) return "no-document-detached";
    if (tab.hasAttribute("crashed")) return "no-document-crashed";
    if (window.wrappedJSObject.gBrowserInit?.delayedStartupFinished === false)
      return "no-document-startup";
    if (browser.webProgress?.isLoadingDocument) return "no-document-loading";
    return browser.isRemoteBrowser ? "no-document-remote" : "no-document-local";
  }
  if (!bc.currentWindowGlobal?.isCurrentGlobal) return "stale";
  return gb.selectedBrowser.webProgress.isLoadingDocument ? "loading" : true;
}
"""


def _bind_start_tab(client, *, check_home=False):
    """Bind the visible document before the first content action on a fresh profile."""
    _, wait, _, _ = controls(client)
    stage = "inspect-start-tab"
    try:
        # Report only a fixed label from the final readiness snapshot.
        deadline = time.monotonic() + 15
        reason = "unknown"
        while time.monotonic() < deadline:
            state = client.script(START_TAB + "return check();")
            if state is True:
                # Startup can replace the document between the two probes.
                # Keep readiness and handle capture in the original budget.
                # A malformed binding still fails immediately, without input.
                tab = client.script(START_TAB + """
                    const state = check();
                    if (state !== true) return {notReady: state};
                    const {NavigableManager} = ChromeUtils.importESModule(
                        "chrome://remote/content/shared/NavigableManager.sys.mjs");
                    return [tab.linkedPanel, NavigableManager.getIdForBrowser(gb.selectedBrowser)];
                """)
                if not isinstance(tab, dict) or set(tab) != {"notReady"}:
                    break
                state = tab["notReady"]
            reason = state if state in (
                "unlinked", "hidden", "pending", "inactive", "no-document", "stale", "loading",
                "no-document-detached", "no-document-crashed", "no-document-startup",
                "no-document-loading", "no-document-remote", "no-document-local",
            ) else "unknown"
            time.sleep(0.15)
        else:
            raise Mismatch("missing-idle-start-tab-" + reason)
        if not isinstance(tab, list) or len(tab) != 2 or not all(isinstance(v, str) and v for v in tab):
            raise Mismatch("missing-start-tab")
        panel, handle = tab
        stage = "enter-local-page"
        client.context("content")
        stage = "bind-start-tab"
        client.switch(handle)  # focus=False keeps the user's selection intact.
        stage = "inspect-start-page"
        visible = "document.visibilityState === 'visible' && document.readyState === 'complete'"
        if check_home:
            visible += " && location.href === 'about:robots'"
        wait("missing-visible-start-page", visible)
        return panel
    except RuntimeError as exc:
        if stage == "inspect-start-page":
            # Preserve only a fixed WebDriver category. No exception body,
            # document URL or profile data belongs in a public artifact.
            for code in ("no such window", "javascript error", "script timeout",
                         "unexpected alert open", "invalid session id"):
                if str(exc).startswith("WebDriver:ExecuteScript: {'error': '" + code + "'"):
                    stage += "-" + code.replace(" ", "-")
                    break
        raise ControlUnavailable(stage) from None


def _bind_settings_tab(client, starter=None):
    # Settings adapters first check chrome preferences, then enter content.
    try:
        _bind_start_tab(client)
    finally:
        client.context("chrome")
    if starter is not None and not local_pages.settings_ready(client, starter):
        raise Mismatch("wrong-settings-starter")


def _navigate(client, *, check_home=False):
    """Exercise a real link with WebDriver and confirm the independent HTTP receipt."""
    _, wait, _, _ = controls(client)
    with local_pages.serve() as pages:
        stage = "bind-start-tab"
        try:
            panel = _bind_start_tab(client, check_home=check_home)
            stage = "navigate-first-page"
            client.navigate(pages.first)
            # Navigation completion alone does not guarantee a rendered link.
            # Never retry the navigation or click, or forgive a duplicate request.
            stage = "inspect-local-link"
            wait("missing-visible-local-link", f"""location.href === {json.dumps(pages.first)} &&
                document.visibilityState === 'visible' && document.readyState === 'complete' &&
                document.title === 'First' && document.querySelector('a[href="last"]')?.getClientRects().length""")
            stage = "find-local-link"
            link = client.command("WebDriver:FindElement", {"using": "css selector", "value": 'a[href="last"]'})["value"]
            stage = "click-local-link"
            client.command("WebDriver:ElementClick", {"id": link["element-6066-11e4-a52e-4f735466cecf"]})
            stage = "read-local-url"
            actual = client.command("WebDriver:GetCurrentURL")["value"]
            stage = "inspect-last-page"
            wait("missing-visible-last-page", """document.visibilityState === 'visible' &&
                document.readyState === 'complete' && document.title === 'Last'""")
            stage = "return-to-chrome"
        except ControlUnavailable:
            raise
        except (RuntimeError, TimeoutError):
            if stage == "navigate-first-page":
                # Distinguish delivery to the loopback handler without retaining
                # a URL, a browser-supplied message or a profile path.
                if not pages.visits:
                    stage = "navigate-no-request"
                elif pages.visits == [pages.first]:
                    stage = "navigate-first-request"
                else:
                    stage = "navigate-unexpected-requests"
            raise ControlUnavailable(stage) from None
        finally:
            try:
                client.context("chrome")
            except (RuntimeError, TimeoutError):
                # A second transport error must not hide the original failure.
                if stage == "return-to-chrome":
                    raise ControlUnavailable(stage) from None
        try:
            selected = client.script("""
                const gb = window.wrappedJSObject.gBrowser;
                return gb.selectedTab.linkedPanel === arguments[0] &&
                    gb.selectedBrowser.currentURI.spec === arguments[1];
            """, panel, pages.last)
        except (RuntimeError, TimeoutError):
            raise ControlUnavailable("inspect-selected-page") from None
        return {"loaded": selected is True and actual == pages.last and pages.visits == [pages.first, pages.last]}


def _act(client, step, marker, *, check_home=False):
    if step == "navigate":
        return _navigate(client, check_home=check_home)
    outcome = client.command("WebDriver:ExecuteAsyncScript", {"script": ACTIONS, "args": [step, marker]})["value"]
    if not isinstance(outcome, dict) or not outcome or any(type(v) is not bool for v in outcome.values()):
        raise Regression("operation-error")
    return outcome


def _open_tabs_saved(state, marker):
    """Only current history entries in open windows prove a saved session."""
    windows = state.get("windows", [])
    selected = state.get("selectedWindow")
    if type(selected) is not int or not 1 <= selected <= len(windows):
        return False
    left, closed = marker + "-left", marker + "-closed"
    found = []
    for number, window in enumerate(windows, start=1):
        for position, tab in enumerate(window["tabs"], start=1):
            entries = tab["entries"]
            index = tab.get("index", len(entries))
            if type(index) is not int or not 1 <= index <= len(entries):
                continue
            url = entries[index - 1].get("url")
            if url in (left, marker, closed):
                if number != selected or tab.get("hidden", False) is not False:
                    return False
                if url == marker and window.get("selected") != position:
                    return False
                found.append(url)
    return found == [left, marker]


def _session_bytes(path):
    if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= session.LIMIT:
        raise Regression("missing-or-invalid-session")
    return path.read_bytes()


@contextmanager
def _temporary_directory():
    """Allow Windows to release mapped profile and package files after process exit."""
    directory = tempfile.TemporaryDirectory()
    try:
        yield directory.name
    finally:
        # Retry only cleanup. Never restart a browser or repeat a case.
        delays = (0.25, 0.5, 1, 2, 4)
        for attempt in range(len(delays) + 1):
            try:
                directory.cleanup()
                break
            except PermissionError as exc:
                if platform.system() != "Windows" or getattr(exc, "winerror", None) not in (5, 32):
                    raise
                if attempt == len(delays):
                    raise
                time.sleep(delays[attempt])


class Scenario:
    """A fresh disposable profile shared only across a scenario's own launches."""

    def __init__(self, key, profile, prefs, pages, launch, capture):
        self.key, self.profile, self.prefs, self.pages = key, profile, prefs, pages
        self.launch, self._capture, self.captures = launch, capture, {}
        self.isolated_guest = (os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
                               and os.environ.get("GITHUB_ACTIONS") == "true"
                               and os.environ.get("QA_OFFLINE") == platform.system())

    def capture(self, label, *, popup=False):
        if label in self.captures or not re.fullmatch(r"[a-z0-9_]{1,48}", label):
            raise ValueError("Invalid capture label")
        if popup:
            if not self.isolated_guest or label not in ("contact", "menu"):
                raise ValueError("Untrusted popup capture")
            self.captures[label] = self._capture(label, popup=True)
        else:
            self.captures[label] = self._capture(label)
        return self.captures[label]


def scenario_module(key):
    import auto_history
    import auto_layout
    import auto_apps
    import auto_address
    return {
        "workspaces.reopen-recent-backup": auto_history,
        "workspaces.upgrade-workspace-backup": auto_history,
        "workspaces.container-history": auto_history,
        "workspaces.archive-history": auto_layout,
        "workspaces.reopen-layout": auto_layout,
        "workspaces.restored-sidebar-workspaces": auto_layout,
        "common.two-window-restart": auto_apps,
        "pwa.readonly-address": auto_address,
        "pwa.confirm-removal": auto_apps,
        "pwa.reset-deleted-container": auto_apps,
    }[key]


def _case(index, case, candidate, binary, previous, output, proof):
    start = time.monotonic()
    events, observed, evidence, screens = [], {}, [], {}
    row = {"key": case["key"], "status": "blocked", "observed": observed,
           "version": "", "build_id": "", "evidence": evidence}

    def capture(stage, *, popup=False):
        name = f"{index}-{stage}.png"
        if popup:
            from popup import snapshot
            png = snapshot(client, stage)
        else:
            screen = client.command("WebDriver:TakeScreenshot", {"full": False})["value"]
            png = base64.b64decode(screen, validate=True)
        if not png.startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError("Missing screen")
        with (output / name).open("xb") as target:
            target.write(png)
        screens[name] = hashlib.sha256(png).hexdigest()
        evidence.append(name)
        return name

    def capture_prompt(layout, width):
        events[-1].update(navigation=layout, viewport_css_px=width, prompt=capture("prompt"))

    def capture_page(layout, width):
        events[-1].update(navigation=layout, viewport_css_px=width, page=capture("page"))

    steps = case["steps"]
    marker = "about:robots#agentic-" + secrets.token_hex(12)
    with _temporary_directory() as directory, ExitStack() as servers:
        profile = Path(directory).resolve()
        port = native.unused_port()
        prefs = {"marionette.port": port, "browser.shell.checkDefaultBrowser": False,
                 "browser.warnOnQuit": False, "browser.tabs.warnOnClose": False,
                 "app.update.auto": False, "datareporting.policy.dataSubmissionEnabled": False,
                 # Ordinary browsing uses only the disposable loopback server.
                 "network.proxy.type": 1, "network.proxy.http": "127.0.0.1", "network.proxy.http_port": 9,
                 "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": 9,
                 "network.proxy.no_proxies_on": "localhost, 127.0.0.1, ::1",
                 "network.dns.disablePrefetch": True, "network.prefetch-next": False}
        if "pwa-cancel" in steps:
            if steps != ["startup", "pwa-cancel"] or case["fixture"] != "fresh":
                raise ValueError("PWA settings need a separate profile")
            prefs.update(pwa.PREFS)
            store = profile / "ssb" / "ssb.json"
            store.parent.mkdir()
            store.write_bytes(pwa.STORE)
        if "recent-backup" in steps:
            if steps != ["startup", "recent-backup"] or case["fixture"] != "fresh":
                raise ValueError("Backup settings need a separate profile")
            prefs.update(backup.PREFS)
        starter = None
        panel_home = (platform.system() == "Windows" and case["fixture"] == "fresh"
                      and case["key"] in {"panel-sidebar.restored-tabs", "panel-sidebar.vertical-tabs",
                                          "explore.interaction"}
                      and steps[:2] == ["startup", "navigate"])
        if panel_home:
            # A remote placeholder may have no document to bind on Windows.
            # Seed a real document before first launch, outside the HTTP ledger.
            # Never put this in user.js: reapplying it would overwrite the
            # homepage and restore mode saved by the prefs action on restart.
            (profile / "prefs.js").write_text(
                'user_pref("browser.startup.page", 1);\n'
                'user_pref("browser.startup.homepage", "about:robots");\n'
                'user_pref("startup.homepage_welcome_url", "");\n'
                'user_pref("startup.homepage_welcome_url.additional", "");\n',
                encoding="utf-8")
        if platform.system() == "Windows" and ("recent-backup" in steps or "pwa-cancel" in steps):
            # Never prime the backup history or the app URL. The settings
            # tab uses a separate server, origin and request ledger.
            starter = servers.enter_context(local_pages.serve())
            prefs.update(local_pages.settings_home(starter))
        (profile / "user.js").write_text("".join(
            f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k, v in prefs.items()
        ), encoding="utf-8")
        try:
            upgrading = case["fixture"] == "previous-stable"
            scenario = case.get("automation") in {"browser", "generated"}
            if not scenario and (not steps or steps[0] != "startup" or upgrading != ("update" in steps)):
                raise ValueError("Invalid fixture")
            if platform.system() == "Linux" and not (os.environ.get("DISPLAY") or os.environ.get("MOZ_HEADLESS")):
                row["reason"] = "environment"
                raise OSError("No display")
            if scenario:
                candidate_binary, prior_binary = binary, previous

                @contextmanager
                def launch(previous=False):
                    nonlocal client
                    if previous != (upgrading and not events):
                        raise ValueError("Unexpected upgrade order")
                    expected = candidate["previous"] if previous else candidate
                    executable = prior_binary if previous else candidate_binary
                    # Keep the restored profile and session, but bind a fresh
                    # transport endpoint after each verified shutdown.
                    if events:
                        prefs["marionette.port"] = native.unused_port()
                    (profile / "user.js").write_text("".join(
                        f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k, v in prefs.items()
                    ), encoding="utf-8")
                    with _browser(executable, profile, prefs["marionette.port"], expected, events) as (client, identity):
                        if not previous:
                            row.update(version=identity["version"], build_id=identity["build_id"])
                        if not _act(client, "startup", marker).get("ready"):
                            raise Regression("startup")
                        yield client
                        client.context("chrome")
                    client = None

                with local_pages.serve() as pages:
                    ctx = Scenario(case["key"], profile, prefs, pages, launch, capture)
                    if ctx.key.startswith("pwa.") and not ctx.isolated_guest:
                        raise ValueError("Offline hosted guest required")
                    if case["automation"] == "generated":
                        import dynamic_browser
                        from design_schema import validate_steps
                        from contract import canonical
                        validate_steps(steps)
                        measured = dynamic_browser.run(ctx, steps)
                        observed.update(measured, captures=ctx.captures)
                        if canonical(measured) != canonical(case["expect"]):
                            raise Regression("generated-expectation")
                    else:
                        measured = scenario_module(ctx.key).run(ctx)
                        observed.update(measured, captures=ctx.captures)
                        from contract import scenario_evidence
                        scenario_evidence(ctx.key, observed, screens, output)
            offset = len(steps) if scenario else 0
            saved_digest = None
            while offset < len(steps):
                old = offset == 0 and upgrading
                expected = candidate["previous"] if old else candidate
                with _browser(previous if old else binary, profile, port, expected, events) as (client, identity):
                    if not old:
                        row.update(version=identity["version"], build_id=identity["build_id"])
                    ready = _act(client, "startup", marker)
                    if not ready.get("ready"):
                        row["status"] = "fail"
                        raise Regression("startup")
                    while offset < len(steps):
                        step = steps[offset]
                        events.append({"step": step})
                        if step == "startup":
                            values = ready
                        elif step == "restart":
                            values = {"clean_restart": True}
                        elif step == "update":
                            values = {"updated": events[0]["boot"]["build_id2"] != identity["build_id2"]}
                        elif step == "pwa-cancel":
                            _bind_settings_tab(client, starter)
                            values = pwa.cancel(client, capture_prompt)
                        elif step == "recent-backup":
                            _bind_settings_tab(client, starter)
                            with local_pages.serve() as pages:
                                record, delay_ms = backup.save(client, pages, capture_page)
                            if delay_ms > backup.CLICK_WINDOW_MS:
                                raise ControlUnavailable("missed-immediate-backup-window")
                            data, file_digest = backup.read_manual(profile, record, _session_bytes, session.decode)
                            history = backup.history(data, pages.first, pages.last)
                            events[-1].update(cached_before_save="first", backup_sha256=file_digest, history=history, backup_click_ms=delay_ms)
                            values = dict(first_page_saved=True, followed_link=True, manual_backup=True,
                                          current_history=history == backup.EXPECTED_HISTORY)
                        else:
                            values = _act(client, step, marker, check_home=panel_home)
                        # Persist the verdict before capture and process shutdown.
                        # Neither can downgrade a product failure to an outage.
                        if not all(values.values()):
                            row["status"] = "fail"
                        observed.update(values)
                        events[-1]["observed"] = values
                        offset += 1
                        if not all(values.values()) or offset == len(steps) or steps[offset] in ("restart", "update"):
                            break
                    capture(offset)
                if not all(observed.values()):
                    raise Regression("unexpected-observation")
                if "pwa-cancel" in steps:
                    events.append({"pwa_store_sha256": pwa.check_store(store)})
                if "recent-backup" in steps:
                    _, persisted = backup.read_manual(profile, record, _session_bytes, session.decode)
                    if persisted != file_digest:
                        raise Regression("backup-changed-on-quit")
                    events.append({"persisted_backup_sha256": persisted})
                if "prefs" in steps[:offset]:
                    data = _session_bytes(profile / "sessionstore.jsonlz4")
                    if not _open_tabs_saved(session.decode(data), marker):
                        raise Regression("wrong-saved-tabs")
                    if offset < len(steps):
                        saved_digest = hashlib.sha256(data).hexdigest()
                        events.append({"session_sha256": saved_digest})
                    else:
                        # SessionWriter may move the clean file on the second quit.
                        # Compare against the bytes sealed before launch, never
                        # the candidate's newly written sessionstore.jsonlz4.
                        prior = _session_bytes(profile / "sessionstore-backups" / "previous.jsonlz4")
                        consumed = hashlib.sha256(prior).hexdigest()
                        if consumed != saved_digest:
                            raise Regression("different-session-consumed")
                        events.append({"consumed_sha256": consumed})
            row["status"] = "pass" if scenario or observed == case["expect"] else "fail"
        except (Regression, Mismatch) as exc:
            events.append({"failure": str(exc)})
            row["status"] = "fail"
        except ControlUnavailable as exc:
            events.append({"blocked": str(exc)})
        except Exception as exc:
            # A transport, test setup or identity error is not product acceptance.
            # Never emit browser-supplied exception text, page content or profile data.
            events.append({"blocked": "no-display" if row.get("reason") == "environment" else type(exc).__name__})
        # Keep the case trace even if profile cleanup aborts this job.
        # The batch result is returned only after both directories close.
        row["duration_ms"] = max(1, round((time.monotonic() - start) * 1000))
        name = f"{index}.json"
        evidence.append(name)
        with (output / name).open("x", encoding="utf-8") as log:
            json.dump({**row, "binding": proof, "screens": screens, "steps": steps, "events": events},
                      log, sort_keys=True)
    return row


def execute(package: Path, previous: Path | None, candidate: dict, cases: list[dict], output: Path,
            bindings: dict) -> list[dict]:
    """Run audited actions once. The caller checks immutable artifact provenance."""
    if _target() != candidate["target"]:
        raise ValueError("Wrong runner")
    output.mkdir(exist_ok=True, parents=True)
    with _temporary_directory() as directory:
        root = Path(directory).resolve()
        binary = _install(package, root / "candidate", candidate, native_shortcuts=any(
            item["key"] == "pwa.reset-deleted-container" for item in cases))
        prior = _install(previous, root / "previous", candidate["previous"]) if previous else None
        if platform.system() == "Windows" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted":
            subprocess.run(["pwsh", "-NoProfile", "-File", HERE / "offline.ps1", root], check=True, timeout=180)
            os.environ["QA_OFFLINE"] = "Windows"
        return [_case(i, case, candidate, binary, prior, output, bindings[case["key"]])
                for i, case in enumerate(cases)]
