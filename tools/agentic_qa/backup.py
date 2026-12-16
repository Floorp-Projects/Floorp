# SPDX-License-Identifier: MPL-2.0
"""A synthetic two-page history saved through the installed Backup settings."""
import hashlib
import time

from settings_ui import ControlUnavailable, Mismatch, controls


PREFS = {"floorp.workspaces.enabled": False, "intl.locale.requested": "en-US"}
# Keep the two clicks well inside the normal 15 s SessionStore interval.
# A slow driver cannot demonstrate an immediate backup.
CLICK_WINDOW_MS = 5000
EXPECTED_HISTORY = {"matches": 1, "url": "last", "entries": ["first", "last"], "index": 2}
MANUAL = """Array.from(document.querySelectorAll('li')).filter(row =>
    row.innerText.includes('Manual') && row.innerText.includes('Reopen tabs') &&
    row.querySelector('p[id^=backup-desc-]'))"""


def save(client, pages, capture):
    see, wait, click, open_page = controls(client)
    if not see('!Services.prefs.getBoolPref("floorp.workspaces.enabled")'):
        raise Mismatch("unexpected-workspace-mode")
    try:
        client.context("content")
        layout = open_page("backup")
        wait("missing-backup-control", """location.hash === '#/features/backup' &&
             Array.from(document.querySelectorAll('button')).some(b =>
                 b.innerText.trim() === 'Back up now' && !b.disabled)""")
        if not see(f"{MANUAL}.length === 0"):
            raise Mismatch("unexpected-prior-backup")
        hub = client.command("WebDriver:GetWindowHandle")["value"]
        tab = client.command("WebDriver:NewWindow", {"type": "tab"})
        client.command("WebDriver:SwitchToWindow", {"handle": tab["handle"], "focus": True})
        client.navigate(pages.first)
        wait("first-page", """document.visibilityState === 'visible' && document.readyState === 'complete'
                            && document.querySelector('a')""")
        # Establish the older history entry once. Never flush the second
        # navigation here. That is the responsibility of Back up now.
        client.context("chrome")
        initial = client.command("WebDriver:ExecuteAsyncScript", {"script": """
            const [url, done] = arguments;
            const w = window.wrappedJSObject, tab = w.gBrowser.selectedTab;
            const {TabStateFlusher} = ChromeUtils.importESModule(
              "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
            TabStateFlusher.flush(tab.linkedBrowser).then(() => {
                const state = JSON.parse(w.SessionStore.getTabState(tab));
                done(state.entries?.length === 1 && state.entries[0].url === url);
            }).catch(() => done(false));
        """, "args": [pages.first]})["value"]
        if initial is not True:
            raise ControlUnavailable("first-history-entry")
        client.context("content")
        started = time.monotonic()
        click("follow-local-link", '//a[normalize-space(.)="Open next page"]')
        wait("missing-second-page", """document.visibilityState === 'visible' &&
            document.title === 'Last' && document.readyState === 'complete'""")
        if client.command("WebDriver:GetCurrentURL")["value"] != pages.last or pages.visits != [pages.first, pages.last]:
            raise Mismatch("wrong-second-page")
        width = client.script("return window.innerWidth;")
        client.context("chrome")
        if client.script("""const b = window.wrappedJSObject.gBrowser.selectedTab.linkedBrowser;
                return b.currentURI.spec === arguments[0] && b.webNavigation.canGoBack;""", pages.last) is not True:
            raise Mismatch("missing-back-entry")
        capture(layout, width)
        # Sample the parent history without flushing the new navigation.
        # If Last arrived independently this attempt cannot exercise H-24.
        stale = client.script("""
            const w = window.wrappedJSObject, tab = w.gBrowser.selectedTab;
            const state = JSON.parse(w.SessionStore.getTabState(tab));
            return tab.linkedBrowser.currentURI.spec === arguments[1] &&
                state.entries?.length === 1 && state.entries[0].url === arguments[0] &&
                state.index === 1;
        """, pages.first, pages.last)
        if stale is not True:
            raise ControlUnavailable("missing-stale-history-precondition")
        client.context("content")
        client.command("WebDriver:SwitchToWindow", {"handle": hub, "focus": True})
        click("backup-now", '//button[normalize-space(.)="Back up now"]')
        elapsed = max(1, round((time.monotonic() - started) * 1000))
        if elapsed > CLICK_WINDOW_MS:
            raise ControlUnavailable("backup-click-window-exceeded")
        wait("missing-manual-backup", f"{MANUAL}.length === 1")
        row = client.script(f"""
            const row = {MANUAL}[0];
            row.scrollIntoView({{block:'center',behavior:'instant'}});
            return row.querySelector('p[id^=backup-desc-]').id;
        """)
        return row, elapsed
    finally:
        client.context("chrome")


def read_manual(profile, record, read, decode):
    """Find the displayed record by equality. Never treat UI text as a path."""
    folder = profile / "workspaces" / "backup"
    if folder.parent.is_symlink() or folder.is_symlink() or not folder.is_dir():
        raise Mismatch("missing-backup-folder")
    for path in folder.glob("backup-*.jsonlz4"):
        if record == "backup-desc-" + path.name:
            raw = read(path)
            data = decode(raw)
            if data.get("mode") != "tabs" or data.get("kind") != "manual":
                raise Mismatch("wrong-backup-record")
            return data, hashlib.sha256(raw).hexdigest()
    raise Mismatch("missing-backup-record")


def history(data, first, last):
    """Report position and order without retaining arbitrary URLs or titles."""
    matches = [tab for window in data["windows"] for tab in window["tabs"]
               if tab.get("url") in (first, last)]
    if len(matches) != 1:
        return {"matches": len(matches)}
    state = matches[0].get("state") or {}
    names = {first: "first", last: "last"}
    return dict(matches=1, url=names[matches[0]["url"]],
                entries=[names.get(e.get("url"), "other") for e in state.get("entries", [])[:3]],
                index=state.get("index") if type(state.get("index")) is int else None)
