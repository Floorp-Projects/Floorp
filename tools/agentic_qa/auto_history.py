# SPDX-License-Identifier: MPL-2.0
"""Exercise packaged Backup settings and read restored history at each stop."""
import hashlib
import json
import math
import re
import time

import backup
import browser
import local_pages
from settings_ui import ControlUnavailable, Mismatch, controls


RECENT = "workspaces.reopen-recent-backup"
UPGRADE = "workspaces.upgrade-workspace-backup"
CONTAINER = "workspaces.container-history"
RECORD = re.compile(r"backup-desc-backup-[0-9]{8}-[0-9]{6}-[a-f0-9]{8}\.jsonlz4")
GB = "const w = window.wrappedJSObject, gb = w.gBrowser;"
MANUAL = """Array.from(document.querySelectorAll('li')).filter(row =>
    row.innerText.includes('Manual') && row.querySelector('p[id^=backup-desc-]'))"""


def _require(ok, label):
    if not ok:
        raise Mismatch(label)


def _flush(client):
    # Never call this between following First's link and pressing Back up now.
    result = client.command("WebDriver:ExecuteAsyncScript", {"script": GB + """
        const done = arguments[arguments.length - 1], t = gb.selectedTab;
        const {TabStateFlusher} = ChromeUtils.importESModule(
            "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
        TabStateFlusher.flush(t.linkedBrowser).then(ok => done(ok !== false && gb.selectedTab === t))
            .catch(() => done(false));
    """, "args": []})
    _require(result["value"] is True, "history-flush")


def _tabs(client):
    return client.script(GB + """
        if (Array.from(Services.wm.getEnumerator("navigator:browser")).length !== 1) return [];
        return Array.from(gb.tabs, t => {
            const b = t.linkedBrowser;
            const state = JSON.parse(w.SessionStore.getTabState(t));
            return {url: t.hasAttribute("pending") ?
                       state.entries?.[state.index-1]?.url : b.currentURI.spec,
                    selected: t === gb.selectedTab, hidden: t.hidden, label: t.label,
                    workspace: t.getAttribute("floorpWorkspaceId")};
        });
    """)


def _workspace_pair(client, pages):
    tabs = _tabs(client)
    _require(len(tabs) == 2, "workspace-count")
    a, b = sorted(tabs, key=lambda t: t["hidden"])
    _require(a["url"] == pages.first and a["selected"] and not a["hidden"]
             and b["url"] == pages.other and b["hidden"] and not b["selected"]
             and a["workspace"] and b["workspace"] and a["workspace"] != b["workspace"],
             "workspace-visibility")
    names = {pages.first: "First", pages.other: "Other"}
    return (a["workspace"], b["workspace"]), dict(visible=names[a["url"]], hidden=names[b["url"]])


def _single_entry(client, url, failure):
    # Do not navigate or replace state here. A profile that already has a
    # Back entry cannot establish which navigation introduced an extra page.
    _require(client.script(GB + """
        const t = gb.selectedTab, b = t.linkedBrowser;
        const state = JSON.parse(w.SessionStore.getTabState(t));
        return b.currentURI.spec === arguments[0] && !b.webNavigation.canGoBack &&
            !b.webNavigation.canGoForward && state.index === 1 &&
            state.entries?.length === 1 && state.entries[0].url === arguments[0];
    """, url) is True, failure)


def _seed_workspace(client, title, url):
    # The old release's starter can be about:home or its configured new-tab
    # page. Navigating it in place can retain that page behind First. Open
    # the loopback URL as a new tab's initial load in the same workspace.
    _require(client.script(GB + """
        const starter = gb.selectedTab;
        const workspace = starter.getAttribute("floorpWorkspaceId");
        if (!workspace || gb.visibleTabs.length !== 1 || gb.visibleTabs[0] !== starter ||
            !starter.linkedBrowser.currentURI.spec.startsWith("about:")) return false;
        const tab = gb.addTab(arguments[0], {
            skipAnimation:true, triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()
        });
        gb.selectedTab = tab;
        if (tab.getAttribute("floorpWorkspaceId") !== workspace) return false;
        gb.removeTab(starter, {animate:false});
        return true;
    """, url) is True, "workspace-starter")
    browser._bind_start_tab(client)
    controls(client)[1]("workspace-source", f"""document.title === '{title}' &&
        document.visibilityState === 'visible' && document.readyState === 'complete'""")
    client.context("chrome")
    _flush(client)
    _single_entry(client, url, "workspace-seed-history")


def _prepare(ctx):
    with ctx.launch(previous=True) as client:
        client.context("chrome")
        _, wait, _, _ = controls(client)
        wait("workspace-startup", """window.wrappedJSObject.workspacesFuncs &&
            window.wrappedJSObject.gBrowser.selectedTab.getAttribute('floorpWorkspaceId')""")
        first_id = client.script("return window.wrappedJSObject.workspacesFuncs.getSelectedWorkspaceID();")
        for title, url in (("First", ctx.pages.first), ("Other", ctx.pages.other)):
            if title == "Other":
                client.script("window.wrappedJSObject.workspacesFuncs.createNoNameWorkspace();")
            _seed_workspace(client, title, url)
        client.script("window.wrappedJSObject.workspacesFuncs.changeWorkspace(arguments[0]);", first_id)
        wait("return-to-first", "window.wrappedJSObject.gBrowser.selectedBrowser.contentTitle === 'First'")
        return _workspace_pair(client, ctx.pages)[0]


def _settings(client):
    browser._bind_start_tab(client)
    _, wait, _, open_page = controls(client)
    open_page("backup")
    wait("missing-backup", """location.hash === '#/features/backup' &&
        Array.from(document.querySelectorAll('button')).some(b =>
          b.innerText.trim() === 'Back up now' && !b.disabled)""")


def _save_upgrade(ctx, client, ids):
    _, wait, click, _ = controls(client)
    wait("restore-first", """window.wrappedJSObject.gBrowser.selectedBrowser.contentTitle === 'First'
        && window.wrappedJSObject.gBrowser.tabs.length === 2 &&
        window.wrappedJSObject.workspacesFuncs""")
    restored_ids, initial = _workspace_pair(client, ctx.pages)
    _require(restored_ids == ids, "changed-workspaces")
    _single_entry(client, ctx.pages.first, "workspace-upgrade-history")
    ctx.capture("initial")
    browser._bind_start_tab(client)
    first = client.command("WebDriver:GetWindowHandle")["value"]
    hub = client.command("WebDriver:NewWindow", {"type": "tab"})["handle"]

    def focus(handle):
        client.command("WebDriver:SwitchToWindow", {"handle": handle, "focus": True})

    focus(hub)
    client.context("chrome")
    _settings(client)
    _require(client.script(f"return {MANUAL}.length;") == 0, "unexpected-manual-record")
    focus(first)
    wait("first-link", "document.visibilityState === 'visible' && document.querySelector('a')")
    start = time.monotonic()
    click("follow-link", '//a[normalize-space(.)="Open next page"]')
    wait("last-page", """document.title === 'Last' && document.visibilityState === 'visible' &&
        document.readyState === 'complete'""")
    _require(client.command("WebDriver:GetCurrentURL")["value"] == ctx.pages.last
             and ctx.pages.last in ctx.pages.visits, "missing-last")
    focus(hub)
    click("manual-save", '//button[normalize-space(.)="Back up now"]')
    elapsed = math.ceil((time.monotonic() - start) * 1000)
    if not 0 < elapsed <= backup.CLICK_WINDOW_MS:
        raise ControlUnavailable("backup-click-window-exceeded")
    wait("manual-record", f"{MANUAL}.length === 1")
    record = client.script(f"return {MANUAL}[0].querySelector('p[id^=backup-desc-]').id;")
    return record, elapsed, initial


def _read(ctx, record):
    _require(RECORD.fullmatch(record), "invalid-manual-id")
    if ctx.key == UPGRADE:
        # read_manual accepts only tabs-mode records. Check the workspace
        # envelope separately, with the same exact UI id and file bounds.
        folder = ctx.profile / "workspaces" / "backup"
        _require(not folder.parent.is_symlink() and not folder.is_symlink(), "backup-folder")
        raw = browser._session_bytes(folder / record.removeprefix("backup-desc-"))
        data, digest = browser.session.decode(raw), hashlib.sha256(raw).hexdigest()
        _require(data["mode"] == "workspaces" and data["kind"] == "manual", "workspace-record")
        tabs = [tab for window in data["windows"] for tab in window["tabs"]]
        _require(len(tabs) == 2 and {t["url"] for t in tabs} == {ctx.pages.last, ctx.pages.other}
                 and all(t.get("workspaceId") for t in tabs)
                 and tabs[0]["workspaceId"] != tabs[1]["workspaceId"], "workspace-record-tabs")
    else:
        data, digest = backup.read_manual(ctx.profile, record, browser._session_bytes, browser.session.decode)
    if ctx.key != CONTAINER:
        history = backup.history(data, ctx.pages.first, ctx.pages.last)
        if history == dict(matches=1, url="last", entries=["first"], index=1):
            raise Mismatch("wrong-saved-history-stale-first")
        _require(history == backup.EXPECTED_HISTORY, "wrong-saved-history")
    return digest


def _row(client, record):
    _require(RECORD.fullmatch(record), "invalid-row-id")
    controls(client)[1]("missing-record", f"{MANUAL}.length === 1 && document.getElementById('{record}')")
    stamp = client.script(f"""
        const row = {MANUAL}[0];
        if (row.querySelector('p[id^=backup-desc-]').id !== arguments[0]) return null;
        row.scrollIntoView({{block:'center',behavior:'instant'}});
        return row.querySelector('span')?.innerText.trim();
    """, record)
    _require(stamp and len(stamp) <= 128 and any(c.isdigit() for c in stamp), "missing-record-time")
    return stamp


def _reopen(ctx, client, record, saved, stamp):
    _, wait, click, _ = controls(client)
    _require(_row(client, record) == stamp and _read(ctx, record) == saved, "changed-manual-record")
    wait("missing-reopen-control", f"{backup.MANUAL}.length === 1")
    click("reopen-tabs", f'//button[@aria-describedby="{record}" and normalize-space(.)="Reopen tabs"]')
    wait("missing-reopen-confirmation", """Array.from(document.querySelectorAll(
        '[role="alertdialog"] button')).some(b=>b.innerText.trim()==='Reopen' && !b.disabled)""")
    reopened = _read(ctx, record)
    _require(saved == reopened, "changed-during-confirmation")
    click("confirm-reopen", '//*[@role="alertdialog"]//button[normalize-space(.)="Reopen"]')
    client.context("chrome")
    wait("missing-restored-last", f"""Array.from(window.wrappedJSObject.gBrowser.tabs).some(
        t=>t.linkedBrowser.currentURI.spec === {json.dumps(ctx.pages.last)})""")
    if ctx.key != CONTAINER:
        client.script(GB + """
            gb.selectedTab = Array.from(gb.tabs).find(t=>t.linkedBrowser.currentURI.spec === arguments[0]);
        """, ctx.pages.last)
    return reopened


def _stop(client, expected_url, title):
    # Read the live navigation controls separately from SessionStore.
    _, wait, _, _ = controls(client)
    wait("history-navigation", f"""(() => {{
        const b = window.wrappedJSObject.gBrowser.selectedBrowser;
        return b.currentURI.spec === {json.dumps(expected_url)} && !b.webProgress.isLoadingDocument &&
            (b.currentURI.spec === 'about:blank' || b.contentTitle === {json.dumps(title)});
    }})()""")
    _flush(client)
    return client.script(GB + """
        const t = gb.selectedTab, b = t.linkedBrowser, nav = b.webNavigation;
        const state = JSON.parse(w.SessionStore.getTabState(t));
        const button = id => {
            const e = w.document.getElementById(id + "-button");
            return e?.getClientRects().length ? !e.disabled : null;
        };
        return {panel:t.linkedPanel, urls:state.entries.map(e=>e.url), index:state.index,
            container:Number(t.getAttribute("usercontextid")),
            principalContainer:b.browsingContext.originAttributes.userContextId,
            back:button("back"), forward:button("forward"),
            navBack:nav.canGoBack, navForward:nav.canGoForward};
    """)


def _snapshot(ctx, client, hub, stop, panel, position):
    pages = ctx.pages
    names = {hub: "Settings", pages.first: "First", pages.last: "Last", pages.other: "Other",
             "about:blank": "about:blank"}
    urls = [pages.first, pages.last]
    if ctx.key == CONTAINER:
        urls.insert(0, "about:blank")
    tabs = _tabs(client)
    selected = [t for t in tabs if t["selected"]]
    _require(len(selected) == 1 and selected[0]["url"] == urls[position-1]
             and all(not t["hidden"] for t in tabs), "wrong-restored-selection")
    labels = [names.get(t["url"]) for t in tabs]
    current = names[selected[0]["url"]]
    expected = ["Settings", current] + (["Other"] if ctx.key == UPGRADE else [])
    _require(labels == expected if ctx.key == RECENT else
             len(labels) == len(expected) and set(labels) == set(expected), "wrong-restored-tabs")
    if ctx.key == UPGRADE:
        _require(all(t["label"] == label for t, label in zip(tabs, labels) if label != "Settings"),
                 "unreadable-tab-label")
    if stop["urls"] == urls + ["about:blank"]:
        raise Mismatch("wrong-history-extra-blank")
    _require(stop["panel"] and stop["panel"] == panel and stop["urls"] == urls
             and type(stop["index"]) is int and stop["index"] == position, "wrong-history")
    _require(stop["back"] is stop["navBack"] is (position > 1)
             and stop["forward"] is stop["navForward"] is (position < len(urls)), "history-controls")
    if ctx.key == CONTAINER:
        _require(stop["container"] == stop["principalContainer"] == 1, "container-changed")
    return dict(tabs=labels, selected=current, index=stop["index"], back=stop["back"],
                forward=stop["forward"], behind=[names[u] for u in stop["urls"][:position-1]],
                ahead=[names[u] for u in stop["urls"][position:]], container=stop["container"],
                active=selected[0]["selected"])


def _capture(ctx, client, label, state, returning):
    # Back and Forward share the native history popup. Show the URL as well
    # on the return trip so a revisit is distinguishable in the evidence.
    client.script(GB + """
        if (arguments[1]) w.gURLBar.select();
        const anchor = w.document.getElementById(arguments[0] + "-button");
        w.document.getElementById("backForwardMenu").openPopup(anchor, "after_start", 0, 0, true);
    """, "back" if state["back"] else "forward", returning)
    try:
        wait = controls(client)[1]
        names = {ctx.pages.first: "First", ctx.pages.last: "Last", "about:blank": "about:blank"}
        ordered = state["behind"] + [state["selected"]] + state["ahead"]
        n = len(ordered)
        wait("history-menu", f"""(() => {{
            const popup = document.getElementById('backForwardMenu');
            const items = Array.from(popup.querySelectorAll('menuitem[index]'));
            return popup.state === 'open' && items.length === {n} &&
                items.some(item=>item.getAttribute('checked')==='true' &&
                    Number(item.getAttribute('index')) === {state['index']-1});
        }})()""")
        items = client.script("""
            return Array.from(document.querySelectorAll('#backForwardMenu menuitem[index]'),
                item=>item.getAttribute('uri')).reverse();
        """)
        _require([names.get(url) for url in items] == ordered, "history-menu-order")
        ctx.capture(label)
    finally:
        client.script("window.wrappedJSObject.document.getElementById('backForwardMenu').hidePopup();")
    wait("history-menu-close", "document.getElementById('backForwardMenu').state === 'closed'")


def _walk(ctx, client, hub):
    views = {
        CONTAINER: ("last", "back_first", "blank", "forward_first", "forward_last"),
        UPGRADE: ("reopened", "back", "forward"),
        RECENT: ("contact", "back", "forward"),
    }[ctx.key]
    depth = 3 if ctx.key == CONTAINER else 2
    urls = ["about:blank", ctx.pages.first, ctx.pages.last][-depth:]
    titles = ["about:blank", "First", "Last"][-depth:]
    rows = []
    for i, label in enumerate(views):
        position = abs(i - depth + 1) + 1
        if i:
            direction = "back" if i < depth else "forward"
            controls(client)[2]("click-" + direction, f'//*[@id="{direction}-button"]')
        stop = _stop(client, urls[position-1], titles[position-1])
        if not i:
            panel = stop["panel"]
            if ctx.key != RECENT:
                # Native popups can be separate windows and absent from a
                # Marionette screenshot. Expose the complete URL in contact
                # without selecting text as on the final Forward visit.
                client.script(GB + """
                    w.gURLBar.focus();
                    w.gURLBar.inputField.setSelectionRange(0, 0);
                """)
                try:
                    ctx.capture("contact")
                finally:
                    client.script(GB + "gb.selectedBrowser.focus();")
        row = _snapshot(ctx, client, hub, stop, panel, position)
        _capture(ctx, client, label, row, i >= depth)
        rows.append(row)
    return rows


def _result(ctx, rows, saved, reopened, stamp, elapsed=None, initial=None):
    names = {"Last": ctx.pages.last, "First": ctx.pages.first, "about:blank": "about:blank"}
    sequence = [r["selected"] for r in rows]
    observed = "Manual " + stamp + " | " + " -> ".join(
        f"{names[r['selected']]} (index {r['index']}, Back {r['back']}, Forward {r['forward']})"
        for r in rows)
    if ctx.key == CONTAINER:
        return dict(observed=observed, stages=dict(
            containers=[r["container"] for r in rows], selected=[r["active"] for r in rows],
            sequence=sequence, added_tabs=len(rows[0]["tabs"])-1, positions=[r["index"] for r in rows],
            entries=1 + len(rows[0]["behind"]) + len(rows[0]["ahead"]),
            initial_forward=rows[0]["forward"], blank_back=rows[2]["back"],
            final_forward=rows[-1]["forward"], saved_sha256=saved, reopened_sha256=reopened))
    if ctx.key == RECENT:
        stages = {k: [row[k] for row in rows]
                  for k in ("tabs", "selected", "index", "behind", "ahead", "back", "forward")}
    else:
        stages = dict(**initial, settings_open=all("Settings" in r["tabs"] for r in rows),
                      last_count=rows[0]["tabs"].count("Last"), other_count=rows[0]["tabs"].count("Other"),
                      sequence=sequence)
        observed += " | Other " + ctx.pages.other
    return dict(stages=stages, observed=observed,
                history=dict(click_ms=elapsed, saved_sha256=saved, reopened_sha256=reopened))


def _only_settings(client):
    hub = client.command("WebDriver:GetCurrentURL")["value"]
    client.context("chrome")
    _require(hub.startswith("about:hub") and hub.endswith("#/features/backup")
             and [t["url"] for t in _tabs(client)] == [hub]
             and controls(client)[0]('!Services.prefs.getBoolPref("floorp.workspaces.enabled")'),
             "expected-settings-only")
    client.context("content")
    return hub


def _upgrade(ctx):
    ctx.prefs.update({"floorp.workspaces.enabled": True, "browser.startup.page": 3})
    ids = _prepare(ctx)
    with ctx.launch() as client:
        client.context("chrome")
        record, elapsed, initial = _save_upgrade(ctx, client, ids)
        saved = _read(ctx, record)
        stamp = _row(client, record)
        client.context("chrome")
        client.script("""
            Services.prefs.setIntPref('browser.startup.page', 1);
            Services.prefs.setBoolPref('floorp.workspaces.enabled', false);
        """)
    ctx.prefs.update({"floorp.workspaces.enabled": False, "browser.startup.page": 1})
    with ctx.launch() as client:
        client.context("chrome")
        browser._bind_settings_tab(client)
        tabs = _tabs(client)
        pages = {ctx.pages.first, ctx.pages.last, ctx.pages.other}
        after_reset = [t["url"] for t in tabs if t["url"] in pages]
        _require(len(tabs) == 1 and not after_reset
                 and controls(client)[0]("Services.prefs.getIntPref('browser.startup.page') === 1"),
                 "session-reset")
        ctx.capture("reset")
        _settings(client)
        hub = _only_settings(client)
        reopened = _reopen(ctx, client, record, saved, stamp)
        rows = _walk(ctx, client, hub)
        return _result(ctx, rows, saved, reopened, stamp + " " + record.removeprefix("backup-desc-"), elapsed,
                       dict(**initial, after_reset=after_reset))


def run(ctx):
    _require(ctx.key in (CONTAINER, UPGRADE, RECENT), "unknown-history-case")
    ctx.prefs.update(backup.PREFS)
    if ctx.key == UPGRADE:
        return _upgrade(ctx)
    elapsed = None
    if ctx.key == CONTAINER:
        ctx.prefs.update({"privacy.userContext.enabled": True, "privacy.userContext.ui.enabled": True})
        profile, path, saved = local_pages.container_profile(ctx.pages, profile=ctx.profile)
        _require(profile == ctx.profile and path.parent == profile / "workspaces" / "backup",
                 "wrong-container-fixture")
        record = "backup-desc-" + path.name
    with ctx.launch() as client:
        client.context("chrome")
        if ctx.key == CONTAINER:
            _require(client.script("""
                const {ContextualIdentityService: identities} = ChromeUtils.importESModule(
                    "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs");
                identities.ensureDataReady();
                return identities.getPublicIdentityFromId(1)?.userContextId === 1;
            """) is True, "missing-container")
            _settings(client)
        else:
            browser._bind_settings_tab(client)
            record, elapsed = backup.save(client, ctx.pages, lambda *_: None)
            saved = _read(ctx, record)
            _require(client.script(GB + """
                const source = Array.from(gb.tabs).filter(t=>t.linkedBrowser.currentURI.spec === arguments[0]);
                if (source.length !== 1 || source[0] === gb.selectedTab) return false;
                gb.removeTab(source[0], {animate:false});
                return true;
            """, ctx.pages.last) is True, "close-source")
            client.context("content")
        hub = _only_settings(client)
        stamp = _row(client, record)
        reopened = _reopen(ctx, client, record, saved, stamp)
        rows = _walk(ctx, client, hub)
        return _result(ctx, rows, saved, reopened, stamp + " " + record.removeprefix("backup-desc-"), elapsed)
