# SPDX-License-Identifier: MPL-2.0
"""Packaged Workspaces exercises. Selectors and commands are trusted constants."""
import json
import platform
import time
from urllib.parse import urljoin

import backup
import browser
from contract import check_stages
from settings_ui import Mismatch, controls


def _require(condition, label):
    if not condition:
        raise Mismatch(label)


def _prefs(key):
    prefs = dict(backup.PREFS)
    if key == "workspaces.reopen-layout":
        return prefs
    # Set up two named, empty workspace fixtures in the disposable profile.
    ids = [f"00000000-1111-4000-8000-{i:012d}" for i in (1, 2)]
    data = [[i, dict(name=name, userContextId=0, icon=None)] for i, name in zip(ids, "AB")]
    vertical = key == "workspaces.restored-sidebar-workspaces"
    prefs.update({
        "floorp.workspaces.enabled": True,
        "floorp.workspaces.v4.store": json.dumps(dict(order=ids, defaultID=ids[0], data=data)),
        "floorp.workspaces.v4.config": json.dumps(dict(manageOnBms=vertical, closePopupAfterClick=True,
                                                     showWorkspaceNameOnToolbar=True, exitOnLastTabClose=False)),
        "floorp.panelSidebar.enabled": True, "sidebar.verticalTabs": vertical,
        "privacy.userContext.enabled": True, "privacy.userContext.ui.enabled": True,
    })
    if key == "workspaces.archive-history" and platform.system() == "Windows":
        # The workspace service opens the homepage in both empty workspaces.
        # Use a real built-in document without visiting the measured origin.
        prefs.update({"browser.startup.page": 1, "browser.startup.homepage": "about:robots",
                      "startup.homepage_welcome_url": "", "startup.homepage_welcome_url.additional": ""})
    if vertical:
        prefs["browser.startup.page"] = 3
    return prefs


_CHROME = """
const w=window.wrappedJSObject, d=w.document, g=w.gBrowser, tabs=[...g.tabs], active=g.selectedTab,
      id=n=>d.getElementById(n), all=q=>[...d.querySelectorAll(q)],
      visible=e=>!!e?.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
         e.getBoundingClientRect().width>0 && e.getBoundingClientRect().height>0,
      show=q=>all(q).find(visible), strip=tabs.filter(t=>!t.hidden && visible(t)),
      // macOS native context menus have no DOM box. activateItem checks
      // membership and visibility against the actual open NSMenu.
      mac=Services.appinfo.OS==="Darwin",
      selectable=(popup,item)=>popup?.state==="open" && !!item && popup.contains(item) &&
        !item.disabled && !item.hidden && !item.collapsed && (visible(item) || mac),
      archivePopup=id("workspaces-toolbar-item-context-menu"),
      archiveItem=q=>archivePopup && [...archivePopup.querySelectorAll(q)].find(item=>selectable(archivePopup,item)),
      saved=t=>JSON.parse(w.SessionStore.getTabState(t)),
      url=t=>{if(t.linkedPanel) return t.linkedBrowser.currentURI.spec;
              const s=saved(t);return s.entries?.[(s.index??s.entries.length)-1]?.url},
      names=arguments[0], name=t=>names[url(t)] ?? (url(t)?.startsWith("about:hub")?"Settings":null),
      current=()=>w.workspacesFuncs.getSelectedWorkspaceID(),
      button=n=>all('.workspaceButton').find(b=>b.label===n),
      vertical=()=>g.tabContainer.verticalMode && id("vertical-tabs")?.contains(g.tabContainer) &&
        visible(g.tabContainer) && visible(id("panel-sidebar-select-box")) &&
        !!show('[data-panel-id="default-panel-bookmarks"]'),
      ready=t=>!!t.linkedPanel && !t.hasAttribute("busy") && !t.linkedBrowser.webProgress.isLoadingDocument;
"""


_INITIAL_WORKSPACE = "w.workspacesFuncs && button('A')?.id==='workspace-'+current()"
_SIDEBAR_READY = """vertical() && strip.includes(active) && ready(active) &&
    !!current() && active.getAttribute('floorpWorkspaceId')?.replace(/[{}]/g,'')===current()"""

# An empty tab can appear in the strip before workspace attribution or
# document activation. Check both together before adding a real page.
_EMPTY = "strip.length===1 && !name(active) && url(active).startsWith('about:')"
_ARCHIVE_EMPTY = _EMPTY + """ && strip[0]===active && ready(active) && !active.hasAttribute("pending") &&
    !!current() && active.getAttribute("floorpWorkspaceId")?.replace(/[{}]/g,"")===current() &&
    active.linkedBrowser.isConnected && active.linkedBrowser.browsingContext?.isActive &&
    active.linkedBrowser.browsingContext.currentWindowGlobal?.isCurrentGlobal"""


_ADD_FAILURE = """
    if (!active?.linkedPanel) return "unlinked";
    if (active.hasAttribute("busy")) return "busy";
    if (active.linkedBrowser.webProgress.isLoadingDocument) return "loading";
    if (!active.linkedBrowser.browsingContext?.currentWindowGlobal?.isCurrentGlobal) return "no-current-document";
    if (name(active)!==arguments[1]) {
        return tabs.some(t=>t!==active && t.linkedPanel && name(t)===arguments[1])
            ? "target-in-background" : "wrong-url";
    }
    return active.label!==arguments[1] ? "wrong-label" : "ready-after-timeout";
"""


class UI:
    def __init__(self, ctx, client):
        self.ctx, self.client = ctx, client
        self.urls = {n: urljoin(ctx.pages.first, n.lower()) for n in
                     ("First", "Last", "Other", "Closed", "Left", "Right", "One", "Two")}
        self.names = {v: k for k, v in self.urls.items()}
        self.wait("workspaces-startup", "w.gBrowserInit.delayedStartupFinished && ready(active)")
        if ctx.key == "workspaces.restored-sidebar-workspaces":
            # The workspace button alone does not establish that the selected
            # tab has been attributed and moved to the rendered vertical strip.
            self.wait("initial-workspace-rail", _INITIAL_WORKSPACE + " && " + _SIDEBAR_READY)
        elif ctx.key != "workspaces.reopen-layout":
            self.wait("initial-workspace", _INITIAL_WORKSPACE)

    def js(self, code, *args):
        return self.client.script(_CHROME + code, self.names, *args)

    def wait(self, label, expression, *args):
        end = time.monotonic() + 15
        while time.monotonic() < end:
            result = self.js("return (" + expression + ");", *args)
            if result:
                return result
            time.sleep(.12)
        raise Mismatch(label)

    def click(self, selector):
        self.wait("missing-layout-control", "!!show(arguments[1])", selector)
        self.js("show(arguments[1]).click()", selector)

    def snap(self, label):
        self.ctx.capture(label)

    def selected(self, title, stage=None):
        # Do not sample the title again after readiness. Require all properties
        # on the same selected tab, including a live, fully loaded document.
        label = "selected-page-" + title + ("-" + stage if stage else "")
        return self.wait(label, """
            ready(active) && active.linkedBrowser.browsingContext?.currentWindowGlobal?.isCurrentGlobal &&
            name(active)===arguments[1] && active.label===arguments[1] && name(active)
        """, title)

    def add(self, title, container=0):
        self.js("""
            const t=g.addTab(arguments[1],{userContextId:arguments[2],index:tabs.length,
              triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
            g.selectedTab=t;
        """, self.urls[title], container)
        try:
            self.selected(title, "added")
        except Mismatch as error:
            if str(error) != "selected-page-" + title + "-added":
                raise
            # One read-only sample after timeout. Never retry or export page text.
            try:
                state = self.js(_ADD_FAILURE, title)
            except Exception:
                state = None
            if state not in ("unlinked", "busy", "loading", "no-current-document", "target-in-background",
                             "wrong-url", "wrong-label", "ready-after-timeout"):
                state = "unknown"
            if state == "busy":
                try:
                    detail = self.js("""
                        if (name(active)!==arguments[1]) return "different";
                        return active.linkedBrowser.browsingContext?.currentWindowGlobal?.isCurrentGlobal
                            ? "current" : "pending";
                    """, title)
                    if detail in ("different", "current", "pending"):
                        hit = self.urls[title] in self.ctx.pages.visits
                        state += "-" + detail + ("-visited" if hit else "-unvisited")
                except Exception:
                    pass
            raise Mismatch("add-selected-page-" + title + "-" + state) from None

    def replace_start(self, title):
        # Both workspace scenarios insert a tab beside the starter. A visible
        # strip alone does not establish an active document in this workspace.
        self.wait("expected-empty-workspace", _ARCHIVE_EMPTY)
        self.add(title)
        self.js("g.removeTab(strip[0],{animate:false});")
        self.wait("initial-tab-closed", "strip.length===1 && strip[0]===active")

    def _tab_point(self, index, title):
        # A group can expose its members while they are still expanding.
        # A single rect at that point can target a neighbour by pointerDown.
        end = time.monotonic() + 15
        prior = None
        while time.monotonic() < end:
            rect = self.js("""
                const tab=strip[arguments[1]];
                if (!visible(tab) || name(tab)!==arguments[2]) return null;
                const r=tab.getBoundingClientRect();
                const x=Math.round(r.left+r.width/2), y=Math.round(r.top+r.height/2);
                const hit=d.elementFromPoint(x,y);
                if (!hit || !tab.contains(hit) || hit.closest('.tab-close-button')) return null;
                return [x,y,r.left,r.top,r.width,r.height];
            """, index, title)
            if rect and rect == prior:
                return rect[:2]
            prior = rect
            time.sleep(.12)
        raise Mismatch("unstable-tab-target")

    def select(self, index, title):
        x, y = self._tab_point(index, title)
        self.client.command("WebDriver:PerformActions", {"actions": [{
            "type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"}, "actions": [
                {"type": "pointerMove", "duration": 0, "origin": "viewport", "x": x, "y": y},
                {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]}]})
        self.wait("tab-not-selected", "strip[arguments[1]]===active", index)
        if title == "Settings":
            self.wait("settings-not-selected", "ready(active) && name(active)==='Settings'")
            return self.js("return name(active)")
        return self.selected(title)

    def switch(self, letter):
        self.wait("missing-workspace-button", "!!button(arguments[1])", letter)
        if self.ctx.key == "workspaces.restored-sidebar-workspaces":
            self.wait("workspace-rail", """all('.workspace-panel').some(e=>
                e.id===button(arguments[1]).id && visible(e))""", letter)
            self.js("all('.workspace-panel').find(e=>e.id===button(arguments[1]).id && visible(e)).click()", letter)
        else:
            self.popup()
            self.js("button(arguments[1]).click()", letter)
        self.wait("workspace-switch", "button(arguments[1]).id==='workspace-'+current()", letter)
        self.close_popup()

    def popup(self):
        if not self.js("return visible(id('workspacesPopupContent'))"):
            self.click("#workspaces-toolbar-button")
        self.wait("workspace-popup", "visible(id('workspacesPopupContent'))")

    def close_popup(self):
        self.js("if(visible(id('workspacesPopupContent')))id('workspacesPopupContent').closest('panel').hidePopup()")
        self.wait("workspace-popup-close", "!visible(id('workspacesPopupContent'))")

    def rail(self):
        self.wait("workspace-rails", "vertical() && strip.every(t=>t.label===name(t)) && strip.includes(active)")
        return self.js("return {tabs:strip.map(name),selected:name(active),vertical:vertical()}")

    def bookmarks(self, label):
        prior = self.rail()
        panel = 'sidebar-panel-default-panel-bookmarks'
        self.wait("bookmarks-initially-closed", "!visible(id(arguments[1]))", panel)
        observed = []
        for opened in (True, False):
            self.click('[data-panel-id="default-panel-bookmarks"]')
            self.wait("bookmarks-toggle", """visible(id(arguments[1]))===arguments[2] &&
                  show('[data-panel-id="default-panel-bookmarks"]').hasAttribute('data-checked')===arguments[2]""",
                      panel, opened)
            after = self.rail()
            _require(prior == after, "bookmarks-changed-tabs")
            observed.append(after["selected"])
            if opened:
                self.snap(label)
        return observed

    def reveal_url(self, title):
        # Show the complete URL on a return visit, distinct from the first
        # view of the same page with the origin-trimmed location bar.
        self.js("w.gURLBar.select()")
        self.wait("selected-location", "w.gURLBar.focused && w.gURLBar.untrimmedValue===arguments[1]",
                  self.urls[title])

    def closed(self):
        return self.js("""return w.SessionStore.getClosedTabDataForWindow(w).filter(row=>{
            const s=row.state;return names[s.entries[(s.index??s.entries.length)-1].url]==='Closed'
        }).length""")


def _check_sidebar_session(ctx):
    # The next launch consumes this file before Marionette can report a boot.
    # Inspect only the clean exit data, without flushing or rewriting the profile.
    data = browser._session_bytes(ctx.profile / "sessionstore.jsonlz4")
    try:
        windows = browser.session.decode(data)["windows"]
        _require(isinstance(windows, list) and len(windows) == 1, "sidebar-saved-window")
        window = windows[0]
        tabs, selected = window["tabs"], window["selected"]
        _require(isinstance(tabs, list) and len(tabs) == 3, "sidebar-saved-tab-count")
        urls = []
        for tab in tabs:
            entries = tab["entries"]
            index = tab.get("index", len(entries))
            _require(isinstance(entries, list) and type(index) is int and 1 <= index <= len(entries),
                     "sidebar-saved-history")
            urls.append(entries[index - 1]["url"])
    except (ValueError, KeyError, TypeError):
        raise Mismatch("sidebar-invalid-session") from None
    # B can be interleaved with A. Its placement is not part of the visible order.
    pages = ctx.pages
    _require(urls.count(pages.other) == 1 and
             [url for url in urls if url != pages.other] == [pages.first, pages.last],
             "sidebar-saved-pages")
    _require(type(selected) is int and 1 <= selected <= len(urls) and urls[selected - 1] == pages.last,
             "sidebar-saved-selection")


def _sidebar(ctx, prefs):
    with ctx.launch() as client:
        ui = UI(ctx, client)
        ui.replace_start("First")
        ui.add("Last")
        ui.add("Closed")
        ui.js("w.BrowserCommands.closeTabOrWindow()")
        ui.selected("Last")
        ui.switch("B")
        ui.replace_start("Other")
        ui.switch("A")
        ui.selected("Last")
        _require(ui.rail()["tabs"] == ["First", "Last"], "source-strip")
    _check_sidebar_session(ctx)
    for key in prefs:
        ctx.prefs.pop(key, None)
    with ctx.launch() as client:
        ui = UI(ctx, client)
        ui.selected("Last")
        _require(ui.js("return Services.prefs.getIntPref('browser.startup.page')===3 && "
                       "tabs.length===3 && tabs.filter(t=>t.hidden).map(name).join(',')==='Other'"),
                 "incorrect-restored-tab-set")
        initial = ui.rail()
        ui.snap("initial")
        switches = []
        _require(ui.closed() == 1, "missing-recently-closed-after-restart")
        for i, title in enumerate(("First", "Last")):
            switches.append(ui.select(i, title))
            _require(ui.rail()["tabs"] == initial["tabs"], "selection-changed-order")
            if title == "Last":
                ui.reveal_url(title)
            ui.snap(title.lower())
        ui.switch("B")
        switches.append(ui.selected("Other"))
        b_tabs = ui.rail()["tabs"]
        b_bookmarks = ui.bookmarks("other")
        ui.switch("A")
        switches.append(ui.selected("Last"))
        _require(ui.rail() == initial, "changed-workspace-after-return")
        a_bookmarks = ui.bookmarks("returned")
        before = ui.closed()
        _require(before == 1 and ui.js("return !tabs.some(t=>name(t)==='Closed')"), "closed-tab-not-unique")
        for selector in ("#PanelUI-menu-button", "#appMenu-history-button", "#appMenuRecentlyClosedTabs"):
            ui.click(selector)
            time.sleep(.5)  # Native subview transitions overlap while sliding.
        ui.wait("recently-closed-entry", """all('#appMenu-library-recentlyClosedTabs toolbarbutton')
            .filter(t=>visible(t)&&t.label==='Closed').length===1""")
        ui.click('#appMenu-library-recentlyClosedTabs toolbarbutton[label="Closed"]')
        ui.selected("Closed")
        ui.rail()
        count = ui.js("return tabs.filter(t=>name(t)==='Closed').length")
        ui.snap("contact")
        return dict(initial=initial["tabs"], selected=initial["selected"], switches=switches, b_tabs=b_tabs,
                    b_bookmarks=b_bookmarks, a_bookmarks=a_bookmarks, vertical_and_sidebar_visible=initial["vertical"],
                    closed_before=before, closed_after=ui.closed(), restored_count=count)


def run(ctx):
    _require(ctx.key in {"workspaces.reopen-layout", "workspaces.archive-history",
                         "workspaces.restored-sidebar-workspaces"}, "unknown-layout-case")
    prefs = _prefs(ctx.key)
    ctx.prefs.update(prefs)
    if ctx.key == "workspaces.restored-sidebar-workspaces":
        stages = _sidebar(ctx, prefs)
    else:
        with ctx.launch() as client:
            ui = UI(ctx, client)
            stages = _layout(ui) if ctx.key == "workspaces.reopen-layout" else _archive(ui)
    try:
        return dict(stages=check_stages(ctx.key, tuple(stages.items())))
    except ValueError:
        raise Mismatch("incorrect-workspace-observations") from None


def _flush(ui):
    ok = ui.client.command("WebDriver:ExecuteAsyncScript", {"script": """
        const done=arguments[0], w=window.wrappedJSObject;
        const {TabStateFlusher}=ChromeUtils.importESModule(
            "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
        const gb=w.gBrowser, tab=gb.selectedTab, browser=gb.selectedBrowser;
        const loader=browser?.frameLoader;
        if (!loader || !tab?.linkedPanel || tab.linkedBrowser!==browser) {
            done(false);
            return;
        }
        let switched=false;
        const changed=()=>{switched=true;};
        gb.tabContainer.addEventListener("TabSelect", changed);
        (async () => {
            try {
                const ok=await TabStateFlusher.flush(browser);
                return ok!==false && !switched && gb.selectedTab===tab &&
                    gb.selectedBrowser===browser && browser.frameLoader===loader;
            } finally {
                gb.tabContainer.removeEventListener("TabSelect", changed);
            }
        })().then(done,()=>done(false));
    """, "args":[]})["value"]
    _require(ok is True, "container-flush")


def _history(ui, expected, stage):
    ui.wait("history-not-persisted-" + stage, """strip.length===arguments[1] && strip.every((t,i)=>{
        const s=saved(t);
        const indicator=t.querySelector('.tab-context-line');
        return visible(indicator) && w.getComputedStyle(indicator).backgroundColor!=='rgba(0, 0, 0, 0)' &&
            s.entries?.length===2 && s.entries[0].url===arguments[2] && s.entries[1].url===arguments[3]
            && s.index===2 && s.userContextId===i+1 && Number(t.getAttribute('usercontextid'))===i+1 &&
            t.label==='Last' && name(t)==='Last';
    })""", expected, ui.urls["First"], ui.urls["Last"])


def _archives(ui):
    ui.popup()
    ui.click("#workspacesRestoreWorkspaceButton")
    ui.wait("missing-archive-list", """show('.workspaceRestoreItemName') ||
        show('.workspaceRestoreStatus')?.textContent.trim()==='No archived workspaces'""")
    return ui.js("return all('.workspaceRestoreItemName').filter(visible).map(e=>e.textContent.trim())")


def _archive_width(ui, *, wide):
    # Before and after a faithful restore the two tabs can look identical.
    # Exercise both toolbar layouts without changing the selected container.
    ui.client.command("WebDriver:SetWindowRect", {"width": 1200 if wide else 960, "height": 840})
    ui.wait("archive-window-width", "(w.innerWidth >= 1100) === arguments[1] && w.innerWidth > 0", wide)
    _require(ui.js("return strip.length===2 && strip[0]===active"), "archive-selection-changed")
    _history(ui, 2, "wide" if wide else "compact")


def _archive(ui):
    client = ui.client
    ui.replace_start("Other")
    ui.switch("B")
    ui.wait("empty-workspace-b", _ARCHIVE_EMPTY)
    _require(ui.js("""
        const {ContextualIdentityService:cis}=ChromeUtils.importESModule(
            'moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs');
        return [1,2].every(i=>cis.getPublicIdentityFromId(i)?.userContextId===i);
    """), "missing-default-containers")
    for container in (1, 2):
        ui.add("First", container)
        if container == 1:
            ui.js("g.removeTab(strip[0],{animate:false})")
        browser._bind_start_tab(client)
        try:
            _, wait, click, _ = controls(client)
            wait("missing-first-link", "document.title==='First' && document.querySelector('a')")
            click("follow-link", '//a[normalize-space(.)="Open next page"]')
        finally:
            client.context("chrome")
        ui.selected("Last")
        _flush(ui)
        _history(ui, container, f"seed-{container}")
    ui.select(0, "Last")
    _history(ui, 2, "selected")
    _require(ui.js("return strip[0]===active"), "first-container-not-selected")
    _archive_width(ui, wide=False)
    ui.snap("before")
    ui.popup()
    ui.wait("workspace-context-source", "visible(button('B')) && button('B').id==='workspace-'+current()")
    ui.js("""
        const b=button('B');
        d.popupNode=b;
        b.dispatchEvent(new w.MouseEvent("contextmenu",{bubbles:true,button:2,view:w}));
    """)
    selector = '[data-floorp-context-menu-key="floorp.workspaces.archive"]'
    ui.wait("missing-archive-command", "!!archiveItem(arguments[1])", selector)
    ui.snap("contact")
    ui.js("""
        const item=archiveItem(arguments[1]);
        if (!item) throw new Error("archive menu item disappeared");
        if (mac) archivePopup.activateItem(item);
        else { item.doCommand(); archivePopup.hidePopup(); }
    """, selector)
    ui.wait("archive-workspace-not-removed", """!button('B') && button('A')?.id==='workspace-'+current() &&
        tabs.length===1 && active===tabs[0] && name(active)==='Other'""")
    ui.close_popup()
    archived = _archives(ui)
    _require(archived == ["B"], "wrong-archived-workspace")
    ui.snap("archived")
    ui.click(".workspaceRestoreItemButton")
    ui.wait("workspace-not-restored", "button('B')?.id==='workspace-'+current() && tabs.length===3")
    ui.close_popup()
    _history(ui, 2, "restored")
    stages = ui.js("""return {restored:all('.workspaceButton').filter(b=>b.label==='B').map(b=>b.label),
        tabs:strip.length,selected:strip.indexOf(active)+1}""")
    _require(stages["selected"] == 1, "wrong-restored-container")
    _archive_width(ui, wide=True)
    stages.update(archived=archived, containers=[], positions=[], sequence=[], back=[], forward=[])
    for i, label in enumerate(("restored", "back", "forward", "activated", "second_back", "second_forward")):
        if i == 3:
            ui.select(1, "Last")
        elif i:
            ui.click("#back-button" if label.endswith("back") else "#forward-button")
        title = "First" if label.endswith("back") else "Last"
        ui.selected(title)
        _flush(ui)
        ui.wait("container-navigation-state", """
            strip.length===2 && strip[arguments[1]]===active && strip.every((t,i)=>
                Number(t.getAttribute("usercontextid"))===i+1 && saved(t).userContextId===i+1) &&
            saved(active).index===arguments[2] && saved(active).entries.length===2 &&
            saved(active).entries.every((e,i)=>e.url===arguments[3+i]) &&
            active.linkedBrowser.webNavigation.canGoBack===!id('back-button').disabled &&
            active.linkedBrowser.webNavigation.canGoForward===!id('forward-button').disabled
        """, i // 3, 1 if title == "First" else 2, ui.urls["First"], ui.urls["Last"])
        row = ui.js("""return {containers:Number(active.getAttribute('usercontextid')),
            positions:saved(active).index,sequence:name(active),back:!id('back-button').disabled,
            forward:!id('forward-button').disabled}""")
        for key, value in row.items():
            stages[key].append(value)
        if label.endswith("forward"):
            ui.reveal_url(title)
        ui.snap(label)
    stages["remaining"] = _archives(ui)
    _require(stages["remaining"] == [], "archive-not-empty")
    ui.snap("removed")
    # Close the archive list via its toolbar toggle, never an item action.
    ui.click("#workspacesRestoreWorkspaceButton")
    ui.switch("A")
    ui.selected("Other", "return-to-a")
    stages["other"] = ui.js("return strip.map(name)")
    ui.snap("other")
    return stages


def _group_or_split(ui, index, title, command):
    ui.select(index, title)
    ui.js("""
        const a=strip[arguments[1]],b=strip[arguments[1]+1];
        g.clearMultiSelectedTabs();
        g.addToMultiSelectedTabs(a);
        g.addToMultiSelectedTabs(b);
        d.popupNode=a;
        a.dispatchEvent(new w.MouseEvent("contextmenu",{bubbles:true,button:2,view:w}));
    """, index)
    ui.wait("unavailable-layout-command", """selectable(id('tabContextMenu'),id(arguments[1])) &&
        g.selectedTabs.length===2 &&
        g.selectedTabs.every((t,i)=>t===strip[i+arguments[2]])""", command, index)
    ui.js("id('tabContextMenu').activateItem(id(arguments[1]))", command)
    ui.wait("tab-context-not-dismissed", "id('tabContextMenu').state==='closed'")


def _members(ui):
    ui.wait("missing-tab-layout", """tabs.length===5 && g.tabGroups.length===1 &&
        tabs[1].group===g.tabGroups[0] && tabs[2].group===tabs[1].group &&
        !tabs[1].splitview && !tabs[2].splitview && !tabs[3].group && !tabs[4].group &&
        tabs[3].splitview && tabs[3].splitview===tabs[4].splitview &&
        tabs.slice(1).every(t=>name(t) && t.label===name(t))""")
    return ui.js("""return {labels:g.tabGroups.map(e=>e.label),members:g.tabGroups[0].tabs.map(name),
        split:tabs[3].splitview.tabs.map(name),urls:tabs.slice(1).map(name),strip:strip.map(name)}""")


def _inspect_panes(ui):
    ui.select(3, "Left")
    # The initial split may already show Left and Right. Also show the full
    # address of the selected restored pane so its source is visible.
    ui.reveal_url("Left")
    ui.wait("split-panes-not-visible", """tabs.length===5 && name(tabs[0])==='Settings' &&
        active===tabs[3] && name(active)==='Left' && w.gURLBar.focused &&
        w.gURLBar.untrimmedValue===url(active) &&
        tabs.slice(3).every(t=>visible(t.linkedBrowser)&&ready(t)&&t.linkedBrowser.contentTitle===name(t)) &&
        tabs[3].linkedBrowser.getBoundingClientRect().right <= tabs[4].linkedBrowser.getBoundingClientRect().left""")
    panes = ui.js("""return tabs.slice(3).filter(t=>visible(t.linkedBrowser))
        .sort((a,b)=>a.linkedBrowser.getBoundingClientRect().left-b.linkedBrowser.getBoundingClientRect().left)
        .map(t=>t.linkedBrowser.contentTitle)""")
    ui.snap("panes")
    return panes


def _layout(ui):
    ctx, client = ui.ctx, ui.client
    _, wait, click, open_page = controls(client)
    _require(ui.js("return !Services.prefs.getBoolPref('floorp.workspaces.enabled')"), "workspaces-enabled")
    browser._bind_start_tab(client)
    try:
        open_page("backup")
        wait("backup-not-ready", "location.hash==='#/features/backup' && " + backup.MANUAL + ".length===0")
    finally:
        client.context("chrome")
    for title in ("One", "Two", "Left", "Right"):
        ui.add(title)
    _group_or_split(ui, 1, "One", "context_moveTabToNewGroup")
    ui.wait("missing-group-editor", "visible(id('tab-group-name'))")
    ui.js("""
        const field=id('tab-group-name');
        field.value='QA Pair';
        field.dispatchEvent(new w.Event('input',{bubbles:true}));
    """)
    ui.click("#tab-group-editor-button-create")
    ui.wait("group-label-not-applied", "!visible(id('tab-group-name')) && tabs[1].group?.label==='QA Pair'")
    _group_or_split(ui, 3, "Left", "context_moveTabToSplitView")
    initial = _members(ui)
    _require(initial["strip"] == ["Settings", "One", "Two", "Left", "Right"], "wrong-initial-strip")
    ui.snap("initial")
    ui.select(0, "Settings")
    browser._bind_start_tab(client)
    try:
        click("backup-now", '//button[normalize-space(.)="Back up now"]')
        wait("missing-manual-backup", backup.MANUAL + ".length===1")
        record = client.script(f"return {backup.MANUAL}[0].querySelector('p[id^=backup-desc-]').id")
        data, checksum = backup.read_manual(ctx.profile, record, browser._session_bytes, browser.session.decode)
        _require(type(data["capturedAt"]) is int and data["capturedAt"] > 0, "missing-backup-time")
    finally:
        client.context("chrome")
    ui.js("for (const t of tabs.slice(1).reverse()) if (t.isConnected) g.removeTab(t,{animate:false});")
    ui.wait("not-cleared", "tabs.length===1 && name(active)==='Settings' && visible(active)")
    cleared = ui.js("return strip.map(name)")
    ui.snap("cleared")
    browser._bind_start_tab(client)
    try:
        _require(client.script(f"""return {backup.MANUAL}.length===1 &&
            {backup.MANUAL}[0].querySelector('p[id^=backup-desc-]').id===arguments[0]""", record),
            "manual-record-changed")
        click("reopen-tabs", '//li[.//p[starts-with(@id,"backup-desc-")]]//button[normalize-space(.)="Reopen tabs"]')
        wait("reopen-confirmation", """Array.from(document.querySelectorAll('button')).some(
            b=>b.innerText.trim()==='Reopen' && !b.disabled && b.getClientRects().length)""")
        current, digest = backup.read_manual(ctx.profile, record, browser._session_bytes, browser.session.decode)
        _require(checksum == digest and current["capturedAt"] == data["capturedAt"], "backup-changed")
        client.context("chrome")
        ui.snap("contact")
        client.context("content")
        click("confirm-reopen", '//button[normalize-space(.)="Reopen"]')
    finally:
        client.context("chrome")
    restored = _members(ui)
    _require(restored["strip"] == initial["strip"], "reopened-strip-order")
    ui.snap("reopened")
    ui.click("tab-group .tab-group-label")
    ui.wait("group-not-collapsed", "g.tabGroups[0].collapsed && strip.length===3")
    collapsed = ui.js("return strip.map(name)")
    hidden = ui.js("return tabs.filter(t=>!visible(t)).map(name)")
    ui.snap("collapsed")
    ui.click("tab-group .tab-group-label")
    ui.wait("group-not-expanded", "!g.tabGroups[0].collapsed && strip.length===5")
    expanded = _members(ui)
    ui.js("w.gURLBar.select()")
    ui.wait("expanded-settings-url", "w.gURLBar.focused && name(active)==='Settings' && "
            "w.gURLBar.untrimmedValue===url(active)")
    ui.snap("expanded")
    panes = _inspect_panes(ui)
    return dict(group=initial["members"], split=initial["split"], source_label=initial["labels"][0],
                restored_labels=restored["labels"], restored_members=restored["members"],
                restored_split=restored["split"], restored_urls=restored["urls"], cleared=cleared,
                collapsed=collapsed, hidden=hidden, expanded_count=len(expanded["strip"]),
                expanded_label=expanded["labels"][0], expanded_members=expanded["members"],
                expanded_tabs=expanded["strip"], selected=ui.js("return name(active)"),
                visible_panes=panes, panes_outside_group=ui.js("return tabs.slice(3).every(t=>!t.group)"))
