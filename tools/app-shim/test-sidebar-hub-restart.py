# SPDX-License-Identifier: MPL-2.0
"""Exercise the packaged Hub in two disposable windows across a clean restart."""

import argparse
import tempfile
import importlib.util
import json
import time
import platform
import subprocess
from pathlib import Path
from sidebar_build_provenance import (
    verify_build,
    require_same_build,
    functional_success,
)

root = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("candidate", type=Path)
parser.add_argument("--expected-revision")
parser.add_argument(
    "--expected-build-kind",
    choices=["pr-chrome-overlay", "release-overlay"],
    default="pr-chrome-overlay",
)
args = parser.parse_args()
if not __debug__:
    raise SystemExit("Assertions required")
spec = importlib.util.spec_from_file_location("runtime", root / "test-runtime.py")
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)
app = args.candidate.resolve()
run = Path(tempfile.mkdtemp(prefix="sidebar-hub-restart-"))
profile = run / "profile"
profile.mkdir()
sha = (
    args.expected_revision
    or subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=root, text=True
    ).strip()
)
report = {
    **verify_build(app, sha, args.expected_build_kind),
    "attempt": run.name,
    "platform": platform.platform(),
    "status": "failed",
}


def save_report():
    (run / "report.json").write_text(json.dumps(report, indent=2))
    print(run.name, report["status"], run / "report.json", flush=True)


if report["build_provenance"] != "verified":
    report["status"] = "unverified"
    save_report()
    raise SystemExit(2)


def make(id):
    url = "https://messages.google.com/web/?fixture=" + id
    panel = dict(
        id="fixture-" + id,
        type="web",
        url=url,
        width=320,
        userContextId=0,
        zoomLevel=None,
        userAgent=False,
        extensionId=None,
        icon=None,
        loadAtStartupForBadges=id != "B",
    )
    if id != "B":
        panel["badgeStartupIdentity"] = json.dumps(
            ["web", url, 0], separators=(",", ":")
        )
    return panel


a, b, c = map(make, "ABC")
port = h.unused_port()
key = "floorp.panelSidebar.data"
prefs = {
    "marionette.port": port,
    "browser.shell.checkDefaultBrowser": False,
    "browser.aboutwelcome.enabled": False,
    "browser.startup.homepage_override.mstone": "ignore",
    "browser.startup.page": 3,
    "network.proxy.type": 1,
    "network.proxy.http": "127.0.0.1",
    "network.proxy.http_port": 1,
    "network.proxy.ssl": "127.0.0.1",
    "network.proxy.ssl_port": 1,
    "network.trr.mode": 5,
    "floorp.panelSidebar.enabled": True,
}


def wait(label, fn, timeout=25):
    print(label, flush=True)
    return h.wait_for(label, fn, timeout)


def chrome(js, *args):
    client.context("chrome")
    return client.script(js, *args)


def content(js, *args):
    client.context("content")
    return client.script(js, *args)


def state():
    return chrome(
        """return [Array.from(gBrowser.tabs,t=>t.linkedBrowser.currentURI.spec),gBrowser.selectedTab.linkedBrowser.currentURI.spec,gBrowser.tabContainer.verticalMode,Services.prefs.getBoolPref('floorp.workspaces.enabled',false)]"""
    )


def saved():
    return chrome(
        "return JSON.parse(Services.prefs.getStringPref(arguments[0])).data", key
    )


def order():
    return content(
        'return Array.from(document.querySelectorAll(".divide-y span.max-w-md"),s=>s.textContent)'
    )


def hub(records):
    client.context("content")
    client.navigate("about:hub#/features/sidebar")
    wait("native Hub order", lambda: order() == [r["url"] for r in records])
    assert content(
        'return [...document.scripts].some(s=>s.src.startsWith("chrome://noraneko-settings/"))'
    )


def verify_panels():
    assert saved() == [c, a], saved()
    wait(
        "sidebar removal",
        lambda: chrome(
            'return !document.getElementById("fixture-B") && !document.getElementById("sidebar-panel-fixture-B") && !!document.getElementById("fixture-A") && !!document.getElementById("fixture-C")'
        ),
    )


def connect():
    try:
        return h.Marionette(port)
    except OSError:
        return None


for step in range(2):
    (profile / "user.js").write_text(
        "".join(
            f"user_pref({json.dumps(k)},{json.dumps(v)});\n" for k, v in prefs.items()
        )
    )
    client = None
    report["phase"] = "restore" if step else "setup"
    with (run / "browser.log").open("a") as log:
        host = h.HostProcess(
            app, app / "Contents/MacOS/floorp", profile, run, log, open_blank=not step
        )
        try:
            client = wait("connect", connect, 50)
            host.verify_session(client.session)
            require_same_build(app, report)
            if not step:
                chrome(
                    """
      Services.prefs.setBoolPref("sidebar.verticalTabs",true);
      Services.prefs.setBoolPref("sidebar.revamp",true);
      Services.prefs.setBoolPref("floorp.workspaces.enabled",true);
      Services.prefs.setStringPref(arguments[0], JSON.stringify({data:arguments[1]}));
    """,
                    key,
                    [a, b, c],
                )
                hub([a, b, c])
                for index, exp in [(2, [a, c, b]), (1, [c, a, b])]:
                    content(
                        """window.__fixtureDragHandle=document.querySelectorAll('[aria-label="Drag to reorder"]')[arguments[0]];
     window.__fixtureDragHandle.scrollIntoView({block:'center'}); window.__fixtureDragHandle.focus();""",
                        index,
                    )
                    for code, letter, delay in [
                        ("Space", " ", 0.25),
                        ("ArrowUp", "ArrowUp", 0.6),
                        ("Space", " ", 0.65),
                    ]:
                        content(
                            'window.__fixtureDragHandle.dispatchEvent(new KeyboardEvent("keydown",{code:arguments[0],key:arguments[1],bubbles:true}))',
                            code,
                            letter,
                        )
                        time.sleep(delay)
                    print("order", order())
                    wait("saved reorder", lambda: saved() == exp)
                client.context("content")
                first = client.command("WebDriver:GetWindowHandle")
                if isinstance(first, dict):
                    first = first["value"]
                before = set(client.handles())
                chrome(
                    'Services.ww.openWindow(window,"chrome://browser/content/browser.xhtml","_blank","chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=900,height=750",null)'
                )
                client.context("content")
                wait("new window owns tab", lambda: len(client.handles()) > len(before))
                second = wait(
                    "second owner",
                    lambda: next(iter(set(client.handles()) - before), None),
                )
                client.context("content")
                client.switch(second)
                wait(
                    "second ready",
                    lambda: chrome(
                        "return !!window.gBrowserInit?.delayedStartupFinished"
                    ),
                )
                hub([c, a, b])
                content(
                    """document.querySelectorAll('button[aria-label="Delete"]')[2].click()"""
                )
                wait(
                    "real confirmation",
                    lambda: content(
                        """const b=[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='Delete');if(b)b.click();return !!b"""
                    ),
                )
                wait("stored deletion", lambda: saved() == [c, a])
                wanted = []
                for i, handle in enumerate([first, second]):
                    client.context("content")
                    client.switch(handle)
                    verify_panels()
                    chrome(
                        """const tag=arguments[0],selected=gBrowser.selectedTab;
      if(!selected.linkedBrowser.currentURI.spec.startsWith("about:hub"))throw Error("Expected test Hub");
      for(const tab of [...gBrowser.tabs])if(tab!==selected)gBrowser.removeTab(tab,{animate:false}); gBrowser.addTrustedTab('about:robots#'+tag); window.__closing=gBrowser.addTrustedTab('about:license#'+tag);gBrowser.selectedTab=selected;""",
                        i,
                    )
                    wait(
                        "closed tab ready",
                        lambda: chrome(
                            "return window.__closing.linkedBrowser.currentURI.spec.startsWith('about:license')"
                        ),
                    )
                    print("seed", state())
                    wait(
                        "seed tabs",
                        lambda: any(u.startswith("about:robots") for u in state()[0])
                        and any(u.startswith("about:license") for u in state()[0]),
                    )
                    chrome("gBrowser.removeTab(window.__closing,{animate:false})")
                    wait(
                        "closed history",
                        lambda: chrome(
                            'return SessionStore.getClosedTabDataForWindow(window).some(t=>t.state.entries.some(e=>e.url.startsWith("about:license")))'
                        ),
                    )
                    snapshot = state()
                    print(snapshot)
                    assert snapshot[1].startswith("about:hub") and snapshot[2:] == [
                        True,
                        True,
                    ]
                    wanted.append(snapshot)
                assert len(wanted) == 2 and wanted[0] != wanted[1]
                report["before"] = wanted
                chrome(
                    "window.setTimeout(()=>Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit),300)"
                )
                client.close()
                client = None
                wait("clean quit", lambda: host.poll() is not None, 45)
                if host.poll() != 0:
                    raise RuntimeError("Unexpected shutdown during restart")
                report["clean_quit"] = True
            else:
                client.context("content")
                wait("restore two windows", lambda: len(client.handles()) >= 4, 45)
                wait(
                    "two restored Hub owners",
                    lambda: chrome(
                        """return Array.from(Services.wm.getEnumerator("navigator:browser")).filter(w=>w.gBrowser?.selectedTab?.linkedBrowser.currentURI.spec.startsWith("about:hub")).length===2"""
                    ),
                    45,
                )
                seen = []
                windows = set()
                for handle in client.handles():
                    client.context("content")
                    client.switch(handle)
                    if not chrome(
                        'return gBrowser.selectedTab.linkedBrowser.currentURI.spec.startsWith("about:hub")'
                    ):
                        continue
                    owner = chrome(
                        "return gBrowser.selectedTab.linkedBrowser.browsingContext.id"
                    )
                    print("owner", owner, state())
                    if not content(
                        "return document.location.href.startsWith('about:hub')"
                    ):
                        continue
                    if owner in windows:
                        continue
                    windows.add(owner)
                    verify_panels()
                    wait("restored Hub order", lambda: order() == [c["url"], a["url"]])
                    current = state()
                    print(current)
                    seen.append(current)
                    assert chrome(
                        'return SessionStore.getClosedTabDataForWindow(window).some(t=>t.state.entries.some(e=>e.url.startsWith("about:license")))'
                    )
                assert len(seen) == 2 and sorted(seen) == sorted(wanted), seen
                report.update(
                    after=seen, records=saved(), owners=len(windows), phase="complete"
                )
                require_same_build(app, report, completed=True)
                functional_success(report)
        finally:
            if client:
                client.close()
            host.close()
            save_report()
