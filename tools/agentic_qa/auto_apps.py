# SPDX-License-Identifier: MPL-2.0
"""Packaged two-window restoration and guest-only Web Apps edit checks."""
import hashlib
import json
import os
import platform
import time
from urllib.parse import urljoin

import local_pages
import pwa
from settings_ui import ControlUnavailable, Mismatch, controls


def require(ok, label):
    if not ok:
        raise Mismatch(label)


def until(label, probe, seconds=20):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = probe()
        if value:
            return value
        time.sleep(.15)
    raise Mismatch(label)


WINDOWS = """
const wins = Array.from(Services.wm.getEnumerator("navigator:browser"));
const {PrivateBrowsingUtils} = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
if (wins.length !== 2 || Services.prefs.getBoolPref("floorp.workspaces.enabled") ||
    Services.prefs.getIntPref("browser.startup.page") !== 3) return null;
const rows = [];
for (const w of wins) {
  const g = w.gBrowser;
  if (!w.gBrowserInit?.delayedStartupFinished || PrivateBrowsingUtils.isWindowPrivate(w) ||
      w.toolbar.visible === false || g.tabs.length !== 2 || g.visibleTabs.length !== 2 ||
      g.selectedBrowser.webProgress.isLoadingDocument) return null;
  const tabs = [];
  for (const t of g.tabs) {
    if (t.hidden || t.closing || t.hasAttribute("busy")) return null;
    const state = JSON.parse(w.SessionStore.getTabState(t));
    const entry = state.entries?.[(state.index ?? state.entries.length) - 1];
    if (!entry || !t.label || (t.linkedPanel && !t.hasAttribute("pending") &&
        t.linkedBrowser.currentURI.spec !== entry.url)) return null;
    tabs.push([entry.url, t.label]);
  }
  rows.push([tabs, g.selectedBrowser.currentURI.spec]);
}
return rows;
"""


def window_rows(rows, pages):
    if not rows or len(rows) != 2:
        return None
    names = {urljoin(pages.first, name.lower()): name for name in ("First", "Last", "One", "Two")}
    values = []
    for tabs, selected in rows:
        if (len(tabs) != 2 or any(url not in names or names[url] != title for url, title in tabs)
                or selected not in [url for url, title in tabs]):
            return None
        values.append([*(title for url, title in tabs), names[selected]])
    # Window enumeration order can follow OS focus. Never reorder tabs inside a window.
    return sorted(values)


def saved_windows(state, pages):
    rows = []
    for win in state["windows"]:
        selected = win["selected"]
        require(not win.get("isPrivate") and not win.get("isPopup") and type(selected) is int
                and 1 <= selected <= len(win["tabs"]), "wrong-saved-window")
        tabs = []
        for tab in win["tabs"]:
            index = tab.get("index", len(tab["entries"]))
            require(not tab.get("hidden") and type(index) is int and 1 <= index <= len(tab["entries"]),
                    "wrong-saved-tab")
            entry = tab["entries"][index-1]
            tabs.append([entry["url"], entry["title"]])
        rows.append([tabs, tabs[selected-1][0]])
    return window_rows(rows, pages)


def capture_windows(ctx, client, label, pages):
    # Bind the already selected tab in each window without focusing it or
    # selecting an inactive tab. Record both native windows individually.
    for suffix, url in (("", pages.last), ("_b", urljoin(pages.first, "one"))):
        handle = client.script("""
            const {NavigableManager} = ChromeUtils.importESModule(
              "chrome://remote/content/shared/NavigableManager.sys.mjs");
            const selected = Array.from(Services.wm.getEnumerator("navigator:browser"),
                w => w.gBrowser.selectedBrowser).filter(b => b.currentURI.spec === arguments[0]);
            return selected.length === 1 ? NavigableManager.getIdForBrowser(selected[0]) : null;
        """, url)
        require(isinstance(handle, str) and handle, "missing-window-handle")
        client.context("content")
        client.switch(handle)
        client.context("chrome")
        require(client.script("return window.wrappedJSObject.gBrowser.selectedBrowser.currentURI.spec") == url,
                "wrong-screenshot-window")
        # Exercise both compact and wide chrome without touching tab order or
        # selection. A pixel-identical restored window cannot prove two captures.
        width = {"before": 920, "after": 1140}[label]
        client.command("WebDriver:SetWindowRect", {"width": width, "height": 680})
        until("window-size-or-selection", lambda: client.script("""
            const w = window.wrappedJSObject;
            return w.outerWidth === arguments[0] &&
                w.gBrowser.selectedBrowser.currentURI.spec === arguments[1];
        """, width, url) is True)
        ctx.capture(label + suffix)


WINDOW_SEED = """
const [urls, done] = arguments;
const w = window.wrappedJSObject;
let stage = "a-startup";
async function wait(check) {
    for (let i = 0; i < 100; i++) {
        if (check()) return;
        await new Promise(r => w.setTimeout(r, 100));
    }
    throw new Error();
}
function ready(tab, selected) {
    const browser = tab?.linkedBrowser;
    const context = browser?.browsingContext;
    return tab?.linkedPanel && !tab.hidden && !tab.closing &&
        !tab.hasAttribute("pending") && !tab.hasAttribute("busy") &&
        browser?.isConnected && context?.currentWindowGlobal?.isCurrentGlobal &&
        (!selected || context.isActive) && browser.webProgress?.isLoadingDocument === false;
}
async function seed(win, id, pair, titles, active) {
    stage = id + "-startup";
    let g, old;
    await wait(() => {
        g = win.gBrowser;
        if (!win.gBrowserInit?.delayedStartupFinished || !ready(g?.selectedTab, true) ||
            g.selectedBrowser !== g.selectedTab.linkedBrowser) return false;
        old = Array.from(g.tabs);
        return true;
    });
    stage = id + "-add";
    const tabs = pair.map(url => g.addTab(url, {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        skipAnimation: true
    }));
    stage = id + "-select";
    g.selectedTab = tabs[active];
    // A URL may change before the new document and its label have committed.
    // Do not discard the starter until both pages are actually present.
    await wait(() => {
        stage = id + "-select";
        if (g.selectedTab !== tabs[active] || g.selectedBrowser !== tabs[active].linkedBrowser)
            return false;
        return tabs.every((tab, i) => {
            stage = id + "-load-" + i;
            const b = tab.linkedBrowser;
            return ready(tab, i === active) && b.currentURI.spec === pair[i] &&
                b.contentTitle === titles[i] && tab.label === titles[i];
        });
    });
    stage = id + "-remove";
    for (const tab of old) g.removeTab(tab, {animate: false});
}
(async () => {
    await seed(w, "a", urls.slice(0, 2), ["First", "Last"], 1);
    stage = "b-open";
    await seed(w.OpenBrowserWindow(), "b", urls.slice(2), ["One", "Two"], 0);
})().then(() => done(true), () => done(stage));
"""
_SEED_STAGES = {"b-open"} | {
    window + "-" + stage for window in ("a", "b")
    for stage in ("startup", "add", "select", "load-0", "load-1", "remove")
}


def seed_windows(client, pages, urls):
    result = client.command("WebDriver:ExecuteAsyncScript", {"args": [urls], "script": WINDOW_SEED})["value"]
    if result is not True:
        label = result if type(result) is str and result in _SEED_STAGES else "invalid"
        raise Mismatch("two-window-seed-" + label)
    for url, title in zip(urls, ("first", "last", "one", "two"), strict=True):
        require(url in pages.visits, "two-window-seed-missing-" + title)


def two_windows(ctx):
    from browser import _session_bytes, session

    ctx.prefs.update({"floorp.workspaces.enabled": False, "browser.startup.page": 3,
                      "browser.tabs.warnOnCloseOtherTabs": False, "floorp.browser.ssb.enabled": False})
    urls = [ctx.pages.first, ctx.pages.last, urljoin(ctx.pages.first, "one"), urljoin(ctx.pages.first, "two")]
    stages = {}
    for label in ("before", "after"):
        with ctx.launch() as client:
            client.context("chrome")
            if label == "before":
                seed_windows(client, ctx.pages, urls)
            observed = until("two-window-state", lambda: window_rows(client.script(WINDOWS), ctx.pages))
            stages[label] = observed
            require(observed == [["First", "Last", "Last"], ["One", "Two", "One"]], "wrong-window-state")
            capture_windows(ctx, client, label, ctx.pages)
            require(window_rows(client.script(WINDOWS), ctx.pages) == observed, "capture-changed-selection")
            if label == "after":
                stages["windows"] = len(observed)
                contact(ctx, client)
        state = session.decode(_session_bytes(ctx.profile / "sessionstore.jsonlz4"))
        require(saved_windows(state, ctx.pages) == observed, "two-window-saved-state")
    return stages


BLUE, RED = pwa.NAMES
OCEAN = "QA Ocean"
RED_URL = pwa.URL + "-red"
TEMP_CONTAINER = "QA Temporary"
VISIBLE = """el => !!el?.checkVisibility({visibilityProperty:true, opacityProperty:true}) &&
    el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0"""
ROW = '//p[normalize-space(.)="{}"]/ancestor::div[.//button[normalize-space(.)="Uninstall App"]][1]'
DIALOG = '//*[@role="dialog"]'
CONTAINERS = """const {ContextualIdentityService: svc} = ChromeUtils.importESModule(
    "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs");"""


def reset_store():
    """Guest launcher writes need decodable, sized icons for scaling and badges."""
    import base64
    import struct
    import zlib

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    # Keep the same two identities as the manual fixture. Its empty SVG can
    # pass straight through on unbadged Linux shortcuts but has no intrinsic
    # dimensions or painted pixels for native rasterization.
    apps = json.loads(pwa.reset_fixture())
    for key, rgb in ((pwa.URL + ":0", b"\x18\x62\xce"), (RED_URL + ":1", b"\xc4\x24\x36")):
        header = struct.pack(">2I5B", 128, 128, 8, 2, 0, 0, 0)
        pixels = (b"\0" + rgb * 128) * 128
        png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
               + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b""))
        apps[key]["icon"] = "data:image/png;base64," + base64.b64encode(png).decode("ascii")
    return json.dumps(apps, sort_keys=True, separators=(",", ":")).encode()


def unique(pairs):
    require(len(dict(pairs)) == len(pairs), "duplicate-app-field")
    return dict(pairs)


def identities(raw, blue, red_url, red_container):
    """Match store key, ID, display name, start URL and effective context together."""
    data = json.loads(raw, object_pairs_hook=unique)
    expected = {"qa-sample-1": (RED, red_url, red_container)}
    if blue:
        expected["qa-sample-0"] = (blue, pwa.URL, 0)
    records = {}
    for key, app in data.items():
        ident, name, url = app["id"], app["name"], app["start_url"]
        # The native store omits userContextId when resetting to default.
        container = app.get("userContextId", 0)
        require(type(container) is int and key == f"{url}:{container}" and ident not in records
                and expected.get(ident) == (name, url, container), "unexpected-app-identity")
        records[ident] = [key, ident, name, container]
    require(records.keys() == expected.keys(), "missing-web-app")
    return records


def stored(path, *expected):
    require(path.is_file() and not path.is_symlink() and not path.parent.is_symlink()
            and 0 < path.stat().st_size <= 65536, "invalid-app-store")
    return identities(path.read_bytes(), *expected)


def prepare_guest(ctx):
    ctx.prefs.update(pwa.edit_preferences())
    if platform.system() == "Windows":
        # A fresh guest's default start tab can remain a remote browser
        # without a current document. Give the ordinary browser its own
        # offline page at profile creation, never the Web App's start URL.
        ctx.prefs.update(local_pages.settings_home(ctx.pages))


def start_settings(ctx, client, *, source_page="first"):
    from browser import _bind_settings_tab

    client.context("chrome")
    _bind_settings_tab(client)
    if platform.system() == "Windows":
        require(local_pages.settings_ready(client, ctx.pages, source_page), "wrong-web-app-starter")
    require(client.script("""
        const {PwaContainerExperiment} = ChromeUtils.importESModule(
            "resource://noraneko/modules/pwa/PwaContainerExperiment.sys.mjs");
        return Services.prefs.getBoolPref("floorp.browser.ssb.enabled") &&
            PwaContainerExperiment.isEnabled();
    """) is True, "missing-web-app-experiment")


def open_apps(client):
    client.context("content")
    controls(client)[3]("webapps")


# Windows Server 2025, hosted guest, 100% scaling. Hash of the exact
# 350 x 158 RGB toast interior including the app name, pin question and
# both buttons, verified in independent runs 50262864727 and 50263488272.
# A different locale, theme, position or fixture must never receive input.
OCEAN_PIN = "9e5114d089200898f1d18c12cef3557b524f9165d6415e4263ba2eb7edc0f822"


def decline_ocean_pin(desktop, mouse, observed=None):
    primary = desktop.monitors[1]
    if any(primary[k] != v for k, v in dict(left=0, top=0, width=1024, height=768).items()):
        if observed is not None:
            observed.add("geometry")
        return False
    for index in range(2):
        shot = desktop.grab(dict(left=650, top=540, width=350, height=158))
        if hashlib.sha256(shot.rgb).hexdigest() != OCEAN_PIN:
            if observed is not None:
                observed.add("changed" if index else "unmatched")
            return False
    # Centre of "No, thanks" in the verified toast. No keyboard fallback.
    if not mouse.SetCursorPos(910, 675):
        if observed is not None:
            observed.add("position")
        return False
    # Keep the pointer on the verified button while Windows processes the
    # press and release. Never send another click if the dialog stays open.
    try:
        mouse.mouse_event(2, 0, 0, 0, 0)
        time.sleep(.04)
    finally:
        mouse.mouse_event(4, 0, 0, 0, 0)
    time.sleep(.05)
    mouse.SetCursorPos(512, 320)
    return True


def guest_pin_prompt(observed=None):
    if not (os.environ.get("QA_OFFLINE") == "Windows" and os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted" and platform.system() == "Windows"):
        return False
    import ctypes
    import mss
    with mss.mss() as desktop:
        return decline_ocean_pin(desktop, ctypes.windll.user32, observed)


# Only fixed labels leave the guest. Never export desktop pixels or digests.
PIN_FAILURES = ("position", "changed", "geometry", "unmatched")


def listed(client, blue, red_url, red_container, badge=None):
    # Inspect the rendered list before asking the read-only bridge for its
    # independently persisted identities. Neither step reloads or focuses it.
    names = ([blue] if blue else []) + [RED]

    pin_state = None
    observed = set()

    def read():
        nonlocal pin_state
        rows = client.script("""
            const visible = """ + VISIBLE + """;
            const alert = document.querySelector('[role=alert]');
            if (alert) {
                const text = alert.innerText.trim();
                if (text === "Could not rename this Web App.") return "rename";
                if (text === "Failed to set container") return "container";
                if (text.startsWith("This macOS Web App keeps the container")) return "native";
                if (text === "Could not uninstall this Web App.") return "uninstall";
                return "error";
            }
            if (location.hash !== '#/features/webapps' ||
                document.querySelector('[role=dialog], dialog[open]')) return null;
            const apps = Array.from(document.querySelectorAll('button'))
                .filter(b => b.innerText.trim() === 'Uninstall App')
                .map(b => b.parentElement.parentElement);
            return apps.map(row => {
                const [name, url] = row.querySelectorAll("p");
                const badge = name?.parentElement.querySelector('span');
                const buttons = Array.from(row.querySelectorAll("button")).filter(visible);
                return {name:name?.innerText.trim(), url:url?.innerText.trim(),
                    visible:visible(name) && visible(url),
                    container:buttons.some(b => b.innerText.trim()==="Container"),
                    badge:visible(badge) ? badge.firstChild.textContent.trim() : null,
                    reset:buttons.some(b => b.innerText.trim()==="Reset")};
            });
        """)
        if isinstance(rows, str):
            # Never export arbitrary alert text from the product.
            code = rows if rows in {"rename", "container", "native", "uninstall"} else "unknown"
            raise Mismatch("web-app-alert-" + code)
        if not rows and blue == OCEAN and red_container == 1 and pin_state != "sent" and platform.system() == "Windows":
            if client.script("""return document.querySelector(
                '[role=dialog] input[aria-label="Enter new name"]')?.value === "QA Ocean";""") is True:
                pin_state = "sent" if guest_pin_prompt(observed) else "unconfirmed"
        if not rows or sorted(row["name"] for row in rows) != sorted(names):
            return None
        for row in rows:
            if not row["visible"] or not row["container"]:
                return None
            is_red = row["name"] == RED
            require(row["url"] == (red_url if is_red else pwa.URL), "wrong-app-url")
            expected_badge = badge if is_red else None
            if expected_badge == "existing":
                if not row["badge"] or row["badge"] == "Container deleted":
                    return None
            elif row["badge"] != expected_badge:
                return None
            if row["reset"] != (expected_badge == "Container deleted"):
                return None
        return rows

    try:
        rows = until("web-app-list", read)
    except Mismatch as exc:
        if str(exc) == "web-app-list" and pin_state:
            if pin_state == "unconfirmed":
                pin_state = next((k for k in PIN_FAILURES if k in observed), pin_state)
            raise Mismatch("web-app-list-pin-" + pin_state) from None
        raise
    raw = client.command("WebDriver:ExecuteAsyncScript", {"args": [], "script": """
        const done = arguments[0];
        const w = window.wrappedJSObject;
        w.NRGetInstalledApps(value => done(value));
    """})["value"]
    require(isinstance(raw, str) and 0 < len(raw) <= 65536, "missing-app-bridge")
    records = identities(raw, blue, red_url, red_container)
    by_name = {row[2]: row for row in records.values()}
    return [by_name[row["name"]] for row in rows], next(
        row["reset"] for row in rows if row["name"] == RED)


def open_menu(client):
    client.context("chrome")
    _, wait, click, _ = controls(client)
    click("open-browser-menu", '//*[@id="PanelUI-menu-button"]')
    wait("browser-menu-not-open", """document.getElementById("appMenu-popup")?.state === "open" &&
        document.getElementById("appMenu-mainView")?.getBoundingClientRect().height > 0""")


def close_menu(client):
    client.script("window.wrappedJSObject.PanelUI.hide();")
    controls(client)[1]("menu-still-open", 'document.getElementById("appMenu-popup")?.state === "closed"')


def contact(ctx, client):
    open_menu(client)
    ctx.capture("contact", popup=True)
    close_menu(client)


def menu(ctx, client, expected, capture=False):
    open_menu(client)
    _, wait, click, _ = controls(client)
    wait("missing-web-app-menu", """document.getElementById("appMenu-ssb-button")?.getClientRects().length""")
    click("open-web-app-menu", '//*[@id="appMenu-ssb-button"]')

    def read():
        items = client.script("""
            const visible = """ + VISIBLE + """;
            const list = document.getElementById("panelMenu_installedSsbMenu");
            if (!visible(list)) return null;
            return [...list.querySelectorAll("toolbarbutton")].map(b =>
                [b.id, b.getAttribute("label"), visible(b)]);
        """)
        if not items or len(items) != len(expected) or not all(item[2] for item in items):
            return None
        ids = [button.removeprefix("ssb-") for button, label, visible in items]
        if set(ids) != expected.keys():
            return None
        for ident, (_, label, _) in zip(ids, items, strict=True):
            name = expected[ident][2]
            require(label == name or label.startswith(name + " ("), "wrong-menu-app")
        return ids

    ids = until("missing-menu-apps", read)
    if capture:
        ctx.capture("menu", popup=True)
    close_menu(client)
    return ids


def dialog(client, name, action):
    _, wait, click, _ = controls(client)
    click("open-" + action, ROW.format(name) + f'//button[normalize-space(.)="{action}"]')
    wait("missing-edit-dialog", """(() => {
        const node = document.querySelector('[role=dialog]');
        return node && getComputedStyle(node).opacity === "1" &&
          !node.getAnimations().some(a => a.playState === "running");
    })()""")


def uninstall(client):
    """Observe every rendered transition in the original document, without a focus refresh."""
    trace = client.command("WebDriver:ExecuteAsyncScript", {"args": [BLUE, RED], "script": """
        const [blue, red, done] = arguments;
        const dialog = document.querySelector('[role=dialog]');
        const buttons = [...dialog.querySelectorAll('button')].filter(
            b => b.innerText.trim()==='Uninstall' && !b.disabled);
        const trace = [];
        let ended = false, timer, settled;
        function finish(value) {
            if (ended) return;
            ended = true;
            observer.disconnect();
            clearTimeout(timer);
            clearTimeout(settled);
            window.removeEventListener("blur", lost);
            window.removeEventListener("pagehide", lost);
            document.removeEventListener("visibilitychange", lost);
            done(value);
        }
        const lost = () => finish(null);
        function sample() {
            if (ended) return;
            const names = [...document.querySelectorAll("p")].map(p => p.innerText.trim())
                .filter(name => name===blue || name===red);
            const open = !!document.querySelector('[role=dialog]');
            if (document.querySelector('[role=alert]') || document.hidden ||
                names.filter(n => n===red).length !== 1 || names.length > 2 ||
                (trace.some(s => !s.names.includes(blue)) && names.includes(blue))) return lost();
            const row = {open, names};
            if (JSON.stringify(trace.at(-1)) !== JSON.stringify(row)) trace.push(row);
            if (!open && !names.includes(blue) && !settled) settled = setTimeout(() => finish(trace), 200);
        }
        const observer = new MutationObserver(sample);
        observer.observe(document.body, {attributes:true, childList:true, characterData:true, subtree:true});
        window.addEventListener("blur", lost);
        window.addEventListener("pagehide", lost);
        document.addEventListener("visibilitychange", lost);
        timer = setTimeout(lost, 15000);
        sample();
        if (!ended && buttons.length === 1 && buttons[0].getClientRects().length) buttons[0].click();
        else lost();
    """})["value"]
    require(isinstance(trace, list) and len(trace) >= 2
            and trace[0] == dict(open=True, names=[BLUE, RED])
            and trace[-1] == dict(open=False, names=[RED]), "unverified-uninstall-transition")


def viewport(client, width):
    # Exercise both the sidebar and compact Settings layouts on actual reloads.
    rect = {"width": width, "height": 940}
    if width == 880 and platform.system() == "Darwin":
        # Keep the compact window's menu near the right edge of the guest
        # display. Never interact with a system prompt covering the center.
        area = client.script("return [window.screen.availLeft, window.screen.availWidth];")
        require(type(area) is list and len(area) == 2 and all(type(n) is int for n in area)
                and area[0] == 0 and width <= area[1] <= 8192, "unexpected-guest-screen")
        rect["x"] = area[1] - width
    client.command("WebDriver:SetWindowRect", rect)


_SHOW_APPS = """
const [expected, done] = arguments;
const buttons = [...document.querySelectorAll("button")]
    .filter(b => b.innerText.trim() === "Uninstall App");
const rows = buttons.map(b => b.parentElement.parentElement);
if (rows.length !== expected.length || !rows.length) return done(false);
rows.at(-1).scrollIntoView({block:"end", behavior:"instant"});
function visible(node) {
    if (!node?.isConnected) return false;
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth &&
        r.top >= 0 && r.bottom <= innerHeight &&
        node.contains(document.elementFromPoint(r.left+r.width/2, r.top+r.height/2));
}
requestAnimationFrame(() => requestAnimationFrame(() => {
    const names = rows.map(row => row.querySelector("p"));
    done(names.every(visible) && buttons.every(visible) &&
         expected.every(s => names.filter(n => n.innerText.trim() === s).length === 1) &&
         rows.every(row => [...row.querySelectorAll("span,button")]
             .filter(el => el.firstChild?.textContent.trim() === "Container deleted" ||
                           el.innerText.trim() === "Reset").every(visible)));
}));
"""


def capture_apps(ctx, client, label, names):
    result = client.command("WebDriver:ExecuteAsyncScript", {"args": [names], "script": _SHOW_APPS})
    require(result["value"] is True, "web-app-rows-outside-viewport")
    ctx.capture(label)


def confirm(ctx, store, stages):
    with ctx.launch() as client:
        start_settings(ctx, client)
        viewport(client, 1480)
        open_apps(client)
        rows, _ = listed(client, BLUE, pwa.URL, 1, "existing")
        stages["initial"] = [row[1] for row in rows]
        capture_apps(ctx, client, "initial", [BLUE, RED])
        dialog(client, BLUE, "Uninstall App")
        text = client.script("return document.querySelector('[role=dialog]').innerText;")
        require(text.count(BLUE) == 1 and RED not in text, "wrong-uninstall-target")
        stages["dialog"] = text[text.index(BLUE):text.index(BLUE)+len(BLUE)]
        ctx.capture("dialog")
        uninstall(client)
        for label in ("immediate", "reloaded"):
            if label == "reloaded":
                viewport(client, 1180)
                client.command("WebDriver:Refresh")
            rows, _ = listed(client, None, pwa.URL, 1, "existing")
            stages[label] = [row[1] for row in rows]
            capture_apps(ctx, client, label, [RED])
        client.context("chrome")
    for label in ("before_restart", "after_restart"):
        records = stored(store, None, pwa.URL, 1)
        key, ident, _, container = records["qa-sample-1"]
        stages[label] = [key, ident, container]
        if label == "before_restart":
            with ctx.launch() as client:
                start_settings(ctx, client)
                viewport(client, 880)
                open_apps(client)
                rows, _ = listed(client, None, pwa.URL, 1, "existing")
                stages["restarted"] = [row[1] for row in rows]
                capture_apps(ctx, client, "restarted", [RED])
                contact(ctx, client)
                stages["menu"] = menu(ctx, client, records, True)


def remove_disposable(client, ident):
    # Delete through the actual container settings control. Never remove a
    # default/container tab or fall back to mutating the store directly.
    client.context("chrome")
    require(client.script(CONTAINERS + """
        const [id,name] = arguments;
        return svc.getPublicIdentityFromId(id)?.name === name && !svc.countContainerTabs(id);
    """, ident, TEMP_CONTAINER) is True, "wrong-removal-container")
    client.context("content")
    client.navigate("about:preferences#containers")
    until("missing-container-settings-control", lambda: client.script("""
        if (location.hash !== "#containers") return false;
        const roots = [document], buttons = [];
        for (const root of roots) {
            for (const node of root.querySelectorAll("*")) {
                if (node.shadowRoot) roots.push(node.shadowRoot);
                if (node.matches('moz-button[action="remove"]') &&
                    node.getAttribute("value") === String(arguments[0]) &&
                    node.getBoundingClientRect().width > 0) buttons.push(node);
            }
        }
        if (buttons.length !== 1 || buttons[0].disabled) return false;
        buttons[0].scrollIntoView({block:"center",behavior:"instant"});
        buttons[0].click();
        return true;
    """, ident))
    client.context("chrome")
    until("container-not-deleted", lambda: client.script(
        CONTAINERS + "return !svc.getPublicIdentityFromId(arguments[0]);", ident))


def before_rename(client):
    try:
        return listed(client, BLUE, RED_URL, 1, "existing")
    except Mismatch as error:
        if str(error) == "web-app-list":
            raise Mismatch("web-app-list-before-rename") from None
        raise


def observe_rename(client):
    try:
        return listed(client, OCEAN, RED_URL, 1, "existing")
    except Mismatch as error:
        label = str(error)
        if label == "web-app-list" or label in {
                "web-app-list-pin-" + state for state in ("sent", "unconfirmed", *PIN_FAILURES)}:
            pin = label.removeprefix("web-app-list")
            # Sample the dialog before switching away from the content context.
            try:
                dialog_state = client.script("""
                    if (document.querySelector('[role=dialog] input[aria-label="Enter new name"]'))
                        return "open";
                    return document.querySelector('[role=dialog], dialog[open]') ? "other" : "closed";
                """)
            except Exception:
                dialog_state = None
            if dialog_state not in ("open", "closed", "other"):
                dialog_state = "unknown"
            label = "web-app-list-after-rename-dialog-" + dialog_state + pin
        elif label != "web-app-alert-rename":
            raise
        # WindowsSupport recreates the app directory, icon and shortcut in
        # that order before saving the name. Inspect only the known guest
        # fixture paths. Never create launchers or return paths or console text.
        try:
            client.context("chrome")
            state = client.script("""
                if (Services.appinfo.OS !== "WINNT") return null;
                const dir = Services.dirsvc.get("ProfD", Ci.nsIFile);
                dir.append("ssb");
                dir.append("qa-sample-0");
                if (!dir.exists()) return "no-directory";
                if (dir.isSymlink() || !dir.isDirectory()) return null;
                dir.append("icon.ico");
                if (!dir.exists() || !dir.isFile() || !dir.fileSize) return "no-icon";
                // console.error receives the exception separately from the label.
                // Reduce it in the browser. No argument, stack or path is exported.
                const label = "[SiteSpecificBrowserManager] Rename failed:";
                let failure = "";
                try {
                    const storage = Cc["@mozilla.org/consoleAPI-storage;1"].getService(Ci.nsIConsoleAPIStorage);
                    const event = storage.getEvents().reverse().find(
                        e => e.level === "error" && e.arguments?.[0] === label);
                    const error = event?.arguments?.[1];
                    if (error != null) {
                        const code = typeof error === "number" ? error : error.result;
                        if (typeof code === "number") {
                            for (const name of ["NS_ERROR_FILE_ACCESS_DENIED", "NS_ERROR_FILE_NOT_FOUND",
                                                "NS_ERROR_INVALID_ARG", "NS_ERROR_FAILURE"]) {
                                if ((Cr[name] >>> 0) === (code >>> 0)) failure = name;
                            }
                        }
                        failure += " " + String(error) + " " + (error.stack || "");
                    }
                } catch {}
                if (!failure) failure = (Services.console.getMessageArray?.() || [])
                    .map(m => m.message || "").reverse().find(text => text.includes(label));
                // Gecko resolves the update root for the shortcut log before
                // writing the link. Probe only after the rename has failed.
                try {
                    Services.dirsvc.get("UpdRootD", Ci.nsIFile);
                } catch {
                    return "update-root-unavailable";
                }
                if (failure) {
                    if (failure.includes("NS_ERROR_FILE_ACCESS_DENIED")) return "access-denied";
                    if (failure.includes("NS_ERROR_FILE_NOT_FOUND")) return "not-found";
                    if (failure.includes("NS_ERROR_INVALID_ARG")) return "invalid-argument";
                    if (failure.includes("NS_ERROR_FAILURE")) return "native-error";
                    if (failure.includes("TypeError")) return "type-error";
                    if (failure.includes("writeShortcutIcon")) return "write-icon";
                    if (failure.includes("saveSsbData")) return "save-data";
                    if (failure.includes("nsIWindowsShellService.createShortcut")) return "create-shortcut";
                    if (failure.includes("createShortcutForSsb")) return "shortcut-wrapper";
                }
                if (!Services.prefs.getBoolPref("browser.shell.shortcut.test", false)) return "pref-disabled";
                const shortcut = Services.dirsvc.get("Progs", Ci.nsIFile);
                shortcut.append("QA Ocean.lnk");
                return shortcut.exists() && shortcut.isFile() && shortcut.fileSize ?
                    "shortcut-present" : "no-shortcut";
            """)
        except Exception:
            # Diagnostics must never downgrade a product failure to blocked.
            state = None
        if state in ("no-directory", "no-icon", "no-shortcut", "shortcut-present",
                     "access-denied", "not-found", "invalid-argument", "create-shortcut", "write-icon",
                     "native-error", "save-data", "type-error", "pref-disabled", "shortcut-wrapper",
                     "update-root-unavailable"):
            raise Mismatch(label + "-win-" + state) from None
        raise Mismatch(label) from None


def reset(ctx, store, initial, stages):
    with ctx.launch() as client:
        start_settings(ctx, client)
        viewport(client, 1480)
        contact(ctx, client)
        menu(ctx, client, initial)
        open_apps(client)
        before_rename(client)
        dialog(client, BLUE, "Rename App")
        field = client.command("WebDriver:FindElement", {"using": "xpath",
            "value": DIALOG + '//input[@aria-label="Enter new name"]'})["value"]
        element = field["element-6066-11e4-a52e-4f735466cecf"]
        require(client.script("return document.querySelector('[role=dialog] input').value;") == BLUE,
                "wrong-rename-target")
        client.command("WebDriver:ElementClear", {"id": element})
        client.command("WebDriver:ElementSendKeys", {"id": element, "text": OCEAN})
        _, wait, click, _ = controls(client)
        wait("name-not-typed", """document.querySelector('[role=dialog] input')?.value === "QA Ocean" """)
        click("rename-app", DIALOG + '//button[normalize-space(.)="Rename"]')
        rows, _ = observe_rename(client)
        stages["renamed"] = [row[2] for row in sorted(rows, key=lambda item: item[1])]
        capture_apps(ctx, client, "renamed", [OCEAN, RED])
        client.context("chrome")
        created = client.script(CONTAINERS + """
            if (svc.getPublicIdentities().some(c => c.name === arguments[0])) return null;
            return svc.create(arguments[0], "fingerprint", "blue").userContextId;
        """, TEMP_CONTAINER)
        require(type(created) is int and created > 1, "missing-new-container")
        stages["created_container"] = created
        open_apps(client)
        listed(client, OCEAN, RED_URL, 1, "existing")
        dialog(client, RED, "Container")
        click("pick-container", DIALOG + f'//select[@aria-label="Container"]/option[@value="{created}"'
              f' and normalize-space(.)="{TEMP_CONTAINER}"]')
        require(client.script("return document.querySelector('[role=dialog] select').value;") == str(created),
                "wrong-container-selected")
        click("save-container", DIALOG + '//button[normalize-space(.)="Save"]')
        listed(client, OCEAN, RED_URL, created, TEMP_CONTAINER)
        open_apps(client)
        rows, _ = listed(client, OCEAN, RED_URL, created, TEMP_CONTAINER)
        stages["saved_container"] = next(row[3] for row in rows if row[2] == RED)
        remove_disposable(client, created)
        open_apps(client)
        _, stages["deleted_warning"] = listed(client, OCEAN, RED_URL, created, "Container deleted")
        capture_apps(ctx, client, "deleted_warning", [OCEAN, RED])
        click("reset-deleted-container", ROW.format(RED) + '//button[normalize-space(.)="Reset"]')
        _, stages["reset_warning"] = listed(client, OCEAN, RED_URL, 0)
        capture_apps(ctx, client, "reset", [OCEAN, RED])
        client.context("chrome")
    stored(store, OCEAN, RED_URL, 0)
    with ctx.launch() as client:
        start_settings(ctx, client)
        viewport(client, 880)
        open_apps(client)
        rows, stages["restarted_warning"] = listed(client, OCEAN, RED_URL, 0)
        stages["restarted"] = [v for row in sorted(rows, key=lambda item: item[1]) for v in row[1:]]
        capture_apps(ctx, client, "restarted", [OCEAN, RED])
        client.context("chrome")
    stored(store, OCEAN, RED_URL, 0)


def run(ctx):
    if ctx.key == "common.two-window-restart":
        return dict(stages=two_windows(ctx))
    if ctx.key not in ("pwa.confirm-removal", "pwa.reset-deleted-container"):
        raise ValueError("Unsupported app case")
    if getattr(ctx, "isolated_guest", False) is not True:
        raise ControlUnavailable("disposable-offline-guest-required")
    uninstall = ctx.key == "pwa.confirm-removal"
    prepare_guest(ctx)
    if not uninstall:
        # Gecko otherwise permits shortcut writes to report success without
        # doing file I/O under automation. Only enable them in the guest.
        ctx.prefs["browser.shell.shortcut.test"] = True
    ctx.prefs.update({"privacy.userContext.enabled": True, "privacy.userContext.ui.enabled": True})
    store = ctx.profile / "ssb" / "ssb.json"
    store.parent.mkdir(mode=0o700)
    with store.open("xb") as f:
        f.write(pwa.STORE if uninstall else reset_store())
    initial = stored(store, BLUE, pwa.URL if uninstall else RED_URL, 1)
    stages = {}
    if uninstall:
        confirm(ctx, store, stages)
    else:
        reset(ctx, store, initial, stages)
    return dict(stages=stages)
