# SPDX-License-Identifier: MPL-2.0
"""Exercise the packaged Hub in two disposable windows across a clean restart."""

import argparse
import tempfile
import importlib.util
import json
import time
import platform
from pathlib import Path
from sidebar_build_provenance import (
    source_revision,
    verify_build,
    receipt_path,
    require_same_build,
    functional_success,
)

root = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("candidate", type=Path)
parser.add_argument("--expected-revision")
parser.add_argument(
    "--expected-case-revision",
    help="Approved test source; defaults to the candidate revision",
)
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
case_revision = source_revision(root.parents[1])
sha = args.expected_revision or case_revision
report = {
    **verify_build(app, sha, args.expected_build_kind),
    "attempt": run.name,
    "platform": platform.platform(),
    "case_revision": case_revision,
    "expected_case_revision": args.expected_case_revision or sha,
    "case_path": Path(__file__).name,
    "receipt_name": receipt_path(app).name,
    "status": "failed",
}


def save_report():
    (run / "report.json").write_text(json.dumps(report, indent=2))
    print(run.name, report["status"], run / "report.json", flush=True)


if (
    report["build_provenance"] != "verified"
    or case_revision != report["expected_case_revision"]
):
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


def closed_history():
    return chrome("""
        return SessionStore.getClosedTabDataForWindow(window).map(tab =>
            tab.state.entries.map(entry=>entry.url));
    """)


def state():
    snapshot = chrome(
        """return [Array.from(gBrowser.tabs,t=>t.linkedBrowser.currentURI.spec),gBrowser.selectedTab.linkedBrowser.currentURI.spec,gBrowser.tabContainer.verticalMode,Services.prefs.getBoolPref('floorp.workspaces.enabled',false)]"""
    )

    return [*snapshot, closed_history()]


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
            if source_revision(root.parents[1]) != case_revision:
                report["status"] = "unverified"
                raise SystemExit(2)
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
                hub([a, b, c])
                wanted = []
                for i, handle in enumerate([first, second]):
                    client.context("content")
                    client.switch(handle)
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
                    assert snapshot[1].startswith("about:hub") and snapshot[2:4] == [
                        True,
                        True,
                    ]
                    assert ["about:license#" + str(i)] in snapshot[4]
                    wanted.append(snapshot)
                    for panel_id in ("fixture-A", "fixture-B"):
                        chrome(
                            "document.getElementById(arguments[0]).click()", panel_id
                        )
                        wait(
                            "owning window has committed panel " + panel_id,
                            lambda: chrome(
                                """
                        const host=document.getElementById("sidebar-panel-"+arguments[0]);
                        const browser=host?.browsingContext?.associatedWindow?.floorpWebPanelContentBrowser;
                        const page=browser?.browsingContext?.currentWindowGlobal;
                        return browser?.isConnected && !!page && page.documentURI.spec!=="about:blank";
                        """,
                                panel_id,
                            ),
                        )
                    chrome("""
                        const find=id=>document.getElementById("sidebar-panel-fixture-"+id);
                        const inner=host=>host.browsingContext.associatedWindow.floorpWebPanelContentBrowser;
                        const retained=inner(find('A'));
                        window.__hubSnapshot={host:find('A'),retained,removed:find('B'),
                            deletedBrowser:inner(find('B')),documentId:retained.browsingContext.currentWindowGlobal.innerWindowId,
                            tabs:Array.from(gBrowser.tabs,t=>[t,t.linkedBrowser,t.linkedBrowser.browsingContext.currentWindowGlobal?.innerWindowId])};
                    """)

                def check_owners(deleted):
                    for i, handle in enumerate([first, second]):
                        client.context("content")
                        client.switch(handle)
                        if deleted:
                            verify_panels()
                        assert state() == wanted[i], state()
                        wait(
                            "owning hosts and ordinary tabs",
                            lambda: chrome(
                                """
                          const s=window.__hubSnapshot;
                          const removed=arguments[0] ? !s.removed.isConnected && !s.deletedBrowser.browsingContext :
                            s.removed===document.getElementById('sidebar-panel-fixture-B') && s.deletedBrowser.isConnected;
                          return removed && s.host===document.getElementById('sidebar-panel-fixture-A') &&
                            s.retained.isConnected && s.retained.browsingContext.currentWindowGlobal.innerWindowId===s.documentId &&
                            s.tabs.every(([tab,browser,id],i)=>tab===gBrowser.tabs[i] && tab.linkedBrowser===browser &&
                            browser.browsingContext.currentWindowGlobal?.innerWindowId===id);
                        """,
                                deleted,
                            ),
                        )

                client.context("content")
                client.switch(first)
                chrome("window.focus()")

                assert len(wanted) == 2 and wanted[0] != wanted[1]
                for index, exp in [(2, [a, c, b]), (1, [c, a, b])]:
                    content(
                        """window.__fixtureDragHandle=document.querySelectorAll('[aria-label="Drag to reorder"]')[arguments[0]];
     window.__fixtureDragHandle.scrollIntoView({block:'center'}); window.__fixtureDragHandle.focus(); if(document.activeElement!==window.__fixtureDragHandle) throw Error("Inactive handle");""",
                        index,
                    )
                    for value, delay in [
                        ("\ue00d", 0.25),
                        ("\ue013", 0.6),
                        ("\ue00d", 0.65),
                    ]:
                        client.command(
                            "WebDriver:PerformActions",
                            {
                                "actions": [
                                    {
                                        "type": "key",
                                        "id": "hub",
                                        "actions": [
                                            {"type": "keyDown", "value": value},
                                            {"type": "keyUp", "value": value},
                                        ],
                                    }
                                ]
                            },
                        )
                        time.sleep(delay)
                    print("order", order())
                    wait("saved reorder", lambda: saved() == exp)
                check_owners(False)
                client.context("content")
                client.switch(second)
                chrome("window.focus()")
                client.context("content")
                content(
                    """
                  const row=Array.from(document.querySelectorAll(".divide-y span.max-w-md"))
                    .find(e=>e.textContent===arguments[0]);
                  row.closest(".justify-between").querySelector('button[aria-label="Delete"]').click();
                """,
                    b["url"],
                )
                wait(
                    "real confirmation",
                    lambda: content(
                        """const b=[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='Delete');if(b)b.click();return !!b"""
                    ),
                )
                wait("stored deletion", lambda: saved() == [c, a])
                check_owners(True)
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
                    matching = [snap for snap in wanted if snap[0] == current[0]]
                    assert matching == [current], (
                        "selection, layout or closed history changed in this owner"
                    )
                    tag = current[0][1].split("#")[-1]
                    uri = "about:license#" + tag
                    position = closed_history().index([uri])
                    chrome("window.focus()")
                    wait(
                        "owning browser focused",
                        lambda: chrome("return Services.focus.activeWindow===window"),
                    )
                    chrome(
                        """
                     const tab=SessionStore.undoCloseTab(window,arguments[0],window);
                     if(!tab || !gBrowser.tabs.includes(tab)) throw Error("Incorrect restore owner");
                     gBrowser.selectedTab=tab;
                    """,
                        position,
                    )
                    wait(
                        "owning window reopens its tagged tab",
                        lambda: state()[1] == uri,
                    )
                    assert state()[0] == current[0] + [uri], state()
                    assert [uri] not in closed_history()
                assert len(seen) == 2 and sorted(seen) == sorted(wanted), seen
                if source_revision(root.parents[1]) != case_revision:
                    report["status"] = "unverified"
                    raise SystemExit(2)
                report.update(
                    after=seen, records=saved(), owners=len(windows), phase="complete"
                )
                require_same_build(app, report, completed=True)
                functional_success(report)
        finally:
            try:
                if client:
                    client.close()
            finally:
                try:
                    host.close()
                finally:
                    save_report()
