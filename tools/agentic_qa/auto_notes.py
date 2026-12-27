# SPDX-License-Identifier: MPL-2.0
"""Packaged Notes native editing context-menu regression."""
import platform
import time

from contract import check_stages
from settings_ui import Mismatch


KEY = "panel-sidebar.notes-context-menu"
TEXT = "notes-qa-6024"
SENTINEL = "notes-qa-not-copied"

CHROME = """
const w=window.wrappedJSObject, d=w.document, id=n=>d.getElementById(n),
      panel=id('sidebar-panel-default-panel-notes'),
      content=panel?.contentDocument,
      editor=content?.querySelector('.ProseMirror'),
      popup=id('contentAreaContextMenu'),
      mac=Services.appinfo.OS==='Darwin',
      visible=e=>!!e?.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
        e.getBoundingClientRect().width>0 && e.getBoundingClientRect().height>0,
      selectable=item=>popup?.state==='open' && !!item && popup.contains(item) &&
        !item.disabled && !item.hidden && !item.collapsed && (visible(item) || mac);
function setClipboard(value) {
  Cc['@mozilla.org/widget/clipboardhelper;1']
    .getService(Ci.nsIClipboardHelper).copyString(value);
}
function clearClipboard() {
  Services.clipboard.emptyClipboard(Services.clipboard.kGlobalClipboard);
}
function setHtmlClipboard(html, text) {
  const supports=value=>{
    const str=Cc['@mozilla.org/supports-string;1'].createInstance(Ci.nsISupportsString);
    str.data=value;
    return str;
  };
  const trans=Cc['@mozilla.org/widget/transferable;1'].createInstance(Ci.nsITransferable);
  trans.init(null);
  trans.addDataFlavor('text/html');
  trans.setTransferData('text/html', supports(html));
  trans.addDataFlavor('text/plain');
  trans.setTransferData('text/plain', supports(text));
  Services.clipboard.setData(trans, null, Services.clipboard.kGlobalClipboard);
}
function clipboardText() {
  try {
    const trans=Cc['@mozilla.org/widget/transferable;1'].createInstance(Ci.nsITransferable);
    trans.init(null);
    trans.addDataFlavor('text/plain');
    Services.clipboard.getData(trans, Services.clipboard.kGlobalClipboard);
    const data={};
    trans.getTransferData('text/plain', data);
    return data.value ? data.value.QueryInterface(Ci.nsISupportsString).data : null;
  } catch {
    return null;
  }
}
"""


def require(ok, label):
    if not ok:
        raise Mismatch(label)


def until(label, probe, seconds=15):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = probe()
        if value:
            return value
        time.sleep(.12)
    raise Mismatch(label)


def js(client, code, *args):
    return client.script(CHROME + code, *args)


def wait(client, label, expression, *args):
    return until(label, lambda: js(client, "return (" + expression + ");", *args))


def perform(client, source, actions):
    client.command("WebDriver:PerformActions", {"actions": [{
        "type": source,
        "id": "notes-" + source,
        **({"parameters": {"pointerType": "mouse"}} if source == "pointer" else {}),
        "actions": actions,
    }]})


def pointer(client, x, y, button=0):
    perform(client, "pointer", [
        {"type": "pointerMove", "duration": 0, "origin": "viewport", "x": x, "y": y},
        {"type": "pointerDown", "button": button},
        {"type": "pointerUp", "button": 0 if button == 0 else button},
    ])


def keys(client, values):
    actions = [{"type": "keyDown", "value": value} for value in values]
    actions += [{"type": "keyUp", "value": value} for value in reversed(values)]
    perform(client, "key", actions)


def type_text(client, text):
    perform(client, "key", [action for value in text
                            for action in ({"type": "keyDown", "value": value},
                                           {"type": "keyUp", "value": value})])


def notes_point(client):
    point = js(client, """
        const selection=content?.getSelection?.();
        let selectionRect=null;
        if (selection && !selection.isCollapsed && selection.rangeCount) {
          const rects=Array.from(selection.getRangeAt(0).getClientRects())
            .filter(r=>r.width>0 && r.height>0);
          selectionRect=rects[0] ?? null;
        }
        if (!panel || !editor) return null;
        const outer=panel.getBoundingClientRect(), inner=editor.getBoundingClientRect();
        if (!outer.width || !inner.width) return null;
        if (selectionRect) {
          return [Math.round(outer.left+selectionRect.left+Math.min(12, selectionRect.width/2)),
                  Math.round(outer.top+selectionRect.top+selectionRect.height/2)];
        }
        return [Math.round(outer.left+inner.left+Math.min(48, inner.width/2)),
                Math.round(outer.top+inner.top+Math.min(24, inner.height/2))];
    """)
    require(isinstance(point, list) and len(point) == 2 and all(type(v) is int and v >= 0 for v in point),
            "missing-notes-point")
    return point


def page_point(client):
    point = js(client, """
        const browser=w.gBrowser?.selectedBrowser;
        if (!browser) return null;
        const rect=browser.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        return [Math.round(rect.left+rect.width/2), Math.round(rect.top+rect.height/2)];
    """)
    require(isinstance(point, list) and len(point) == 2 and all(type(v) is int and v >= 0 for v in point),
            "missing-page-point")
    return point


def note_row_point(client):
    def probe():
        point = js(client, """
            const row=Array.from(content?.querySelectorAll('[data-testid="notes-row"]')??[])
              .find(row=>row.textContent.includes(arguments[0]));
            if (!panel || !row) return null;
            const outer=panel.getBoundingClientRect(), rect=row.getBoundingClientRect();
            if (!rect.width || !rect.height) return null;
            return [Math.round(outer.left+rect.left+rect.width/2),
                    Math.round(outer.top+rect.top+rect.height/2)];
        """, TEXT)
        if isinstance(point, list) and len(point) == 2 and all(type(v) is int and v >= 0 for v in point):
            return point
        return None

    return until("missing-note-row-point", probe)


def delete_cancel_point(client):
    point = js(client, """
        const dialog=content?.querySelector('dialog');
        const button=dialog?.querySelector('[data-testid="notes-delete-cancel"]');
        if (!panel || !dialog?.open || !button?.checkVisibility?.()) return null;
        const outer=panel.getBoundingClientRect(), rect=button.getBoundingClientRect();
        return [Math.round(outer.left+rect.left+rect.width/2),
                Math.round(outer.top+rect.top+rect.height/2)];
    """)
    require(isinstance(point, list) and len(point) == 2 and all(type(v) is int and v >= 0 for v in point),
            "missing-delete-cancel-point")
    return point


def wait_menu_closed(client):
    wait(client, "notes-menu-still-open", "popup?.state !== 'open'")


def open_menu(client, point):
    x, y = point
    pointer(client, x, y, 2)
    wait(client, "missing-notes-context-menu", """
        popup?.state==='open' && w.gContextMenu?.browser===panel
    """)
    state = js(client, """
        return {
          copy:selectable(id('context-copy')),
          cut:selectable(id('context-cut')),
          paste:selectable(id('context-paste')),
          pasteNoFormatting:selectable(id('context-paste-no-formatting')),
          delete:selectable(id('context-delete')),
          selectAll:selectable(id('context-selectall')),
        };
    """)
    require(isinstance(state, dict) and
            set(state) == {"copy", "cut", "paste", "pasteNoFormatting", "delete", "selectAll"},
            "invalid-notes-menu-state")
    return state


def activate_menu_item(client, item_id, browser_guard, label):
    activation = js(client, """
        const item=id(arguments[0]);
        if (!selectable(item) || !(""" + browser_guard + """)) return null;
        if (mac) {
          popup.activateItem(item);
          return {synthetic:true};
        }
        const rect=item.getBoundingClientRect();
        if (rect.width>0 && rect.height>0) {
          return {point:[Math.round(rect.left+rect.width/2),Math.round(rect.top+rect.height/2)],synthetic:false};
        }
        return null;
    """, item_id)
    require(isinstance(activation, dict), label)
    point = activation.get("point")
    if point is not None:
        require(isinstance(point, list) and len(point) == 2 and
                all(type(v) is int and v >= 0 for v in point), label)
        pointer(client, point[0], point[1])
    else:
        require(activation.get("synthetic") is True, label)
    wait_menu_closed(client)


def activate_notes_item(client, item_id):
    activate_menu_item(client, item_id, "w.gContextMenu?.browser === panel", "unavailable-" + item_id)


def open_notes(ctx, client):
    wait(client, "missing-notes-rail", """
        !!Array.from(d.querySelectorAll('[data-panel-id="default-panel-notes"]')).find(visible)
    """)
    js(client, """
        if (!visible(panel))
          Array.from(d.querySelectorAll('[data-panel-id="default-panel-notes"]'))
            .find(visible).click();
    """)
    wait(client, "missing-production-notes", """
        panel?.currentURI?.spec==='chrome://noraneko-notes/content/index.html' &&
        visible(panel) && content?.readyState==='complete' && visible(editor)
    """)
    ctx.capture("contact")
    return js(client, """
        return panel.getAttribute('type')==='content' && !panel.isRemoteBrowser &&
          !panel.remoteType && panel.browsingContext?.currentWindowGlobal?.documentPrincipal?.isSystemPrincipal === true &&
          typeof content.defaultView.ChromeUtils === 'object';
    """) is True


def create_note(client):
    wait(client, "missing-new-note-control", """
        !!content?.querySelector('[data-testid="notes-add"]')?.checkVisibility()
    """)
    js(client, "content.querySelector('[data-testid=notes-add]').click();")
    wait(client, "new-note-editor-missing", "visible(editor) && editor.textContent===''")
    x, y = notes_point(client)
    pointer(client, x, y)
    type_text(client, TEXT)
    wait(client, "notes-text-not-entered", "editor.textContent===arguments[0]", TEXT)


def select_all_with_keyboard(client):
    x, y = notes_point(client)
    pointer(client, x, y)
    keys(client, [("\ue03d" if platform.system() == "Darwin" else "\ue009"), "a"])
    wait(client, "notes-text-not-selected", "content.getSelection()?.toString()===arguments[0]", TEXT)


def check_note_list_delete_confirmation(client):
    js(client, "content.getSelection()?.removeAllRanges(); return true;")
    x, y = note_row_point(client)
    pointer(client, x, y, 2)
    wait(client, "notes-list-delete-confirmation-missing", """
        !!content.querySelector('dialog')?.open &&
        !!content.querySelector('[data-testid="notes-delete-confirm"]')?.checkVisibility?.()
    """)
    require(js(client, "return popup?.state !== 'open' && w.gContextMenu?.browser !== panel;") is True,
            "notes-list-opened-native-menu")
    x, y = delete_cancel_point(client)
    pointer(client, x, y)
    wait(client, "notes-list-delete-confirmation-not-cancelled", """
        !content.querySelector('dialog')?.open &&
        editor.textContent===arguments[0] &&
        Array.from(content.querySelectorAll('[data-testid="notes-row"]'))
          .some(row=>row.textContent.includes(arguments[0]))
    """, TEXT)
    return True


def exercise_notes(ctx, client, stages):
    select_all_with_keyboard(client)
    menu = open_menu(client, notes_point(client))
    stages["menu_open"] = True
    stages["copy_enabled"] = menu["copy"] is True
    js(client, "setClipboard(arguments[0]);", SENTINEL)
    activate_notes_item(client, "context-copy")
    wait(client, "notes-copy-not-written", "clipboardText()===arguments[0]", TEXT)
    stages["copied"] = True

    menu = open_menu(client, notes_point(client))
    require(menu["cut"] is True, "cut-unavailable")
    activate_notes_item(client, "context-cut")
    wait(client, "notes-cut-not-applied",
         "editor.textContent==='' && clipboardText()===arguments[0]", TEXT)
    stages["cut"] = True
    ctx.capture("cut")

    x, y = notes_point(client)
    pointer(client, x, y)
    menu = open_menu(client, notes_point(client))
    require(menu["paste"] is True, "paste-unavailable")
    activate_notes_item(client, "context-paste")
    wait(client, "notes-paste-not-applied", "editor.textContent===arguments[0]", TEXT)
    stages["pasted_once"] = True
    ctx.capture("paste")

    menu = open_menu(client, notes_point(client))
    require(menu["selectAll"] is True, "select-all-unavailable")
    activate_notes_item(client, "context-selectall")
    wait(client, "notes-select-all-not-applied", "content.getSelection()?.toString()===arguments[0]", TEXT)
    stages["select_all"] = True

    menu = open_menu(client, notes_point(client))
    require(menu["delete"] is True, "delete-unavailable")
    activate_notes_item(client, "context-delete")
    wait(client, "notes-delete-not-applied",
         "editor.textContent==='' && clipboardText()===arguments[0]", TEXT)
    stages["deleted"] = True

    x, y = notes_point(client)
    pointer(client, x, y)
    menu = open_menu(client, notes_point(client))
    require(menu["pasteNoFormatting"] is True, "paste-no-formatting-unavailable")
    js(client, "setHtmlClipboard(arguments[0], arguments[1]);", "<strong>" + TEXT + "</strong>", TEXT)
    activate_notes_item(client, "context-paste-no-formatting")
    wait(client, "notes-paste-no-formatting-not-applied",
         "editor.textContent===arguments[0] && !editor.querySelector('strong,b,em,i,u,s,span')", TEXT)
    stages["paste_no_formatting"] = True


def select_normal_page_heading(client):
    handle = js(client, """
        const {NavigableManager}=ChromeUtils.importESModule(
          'chrome://remote/content/shared/NavigableManager.sys.mjs');
        return NavigableManager.getIdForBrowser(w.gBrowser?.selectedBrowser);
    """)
    require(isinstance(handle, str) and bool(handle), "missing-normal-page-handle")
    client.context("content")
    try:
        client.switch(handle)
        point = client.script("""
            const heading=document.querySelector('h1');
            if (!heading) return null;
            const range=document.createRange();
            range.selectNodeContents(heading);
            getSelection().removeAllRanges();
            getSelection().addRange(range);
            const rect=heading.getBoundingClientRect();
            if (!rect.width || !rect.height) return null;
            return [Math.round(rect.left+rect.width/2), Math.round(rect.top+rect.height/2)];
        """)
    finally:
        client.context("chrome")
    require(isinstance(point, list) and len(point) == 2 and all(type(v) is int and v >= 0 for v in point),
            "missing-normal-page-selection")
    frame = js(client, """
        const rect=w.gBrowser?.selectedBrowser?.getBoundingClientRect();
        if (!rect?.width || !rect?.height) return null;
        return [Math.round(rect.left), Math.round(rect.top)];
    """)
    require(isinstance(frame, list) and len(frame) == 2 and all(type(v) is int and v >= 0 for v in frame),
            "missing-normal-page-frame")
    return [frame[0] + point[0], frame[1] + point[1]]


def activate_page_item(client, item_id):
    activate_menu_item(client, item_id, "w.gContextMenu?.browser === w.gBrowser.selectedBrowser",
                       "unavailable-page-" + item_id)


def check_normal_page_menu(ctx, client):
    first = ctx.pages.first
    loaded = js(client, """
        const principal=Services.scriptSecurityManager.getSystemPrincipal();
        w.gBrowser.selectedBrowser.fixupAndLoadURIString(arguments[0], {triggeringPrincipal: principal});
        return true;
    """, first)
    require(loaded is True, "normal-page-navigation-unavailable")
    wait(client, "normal-page-not-loaded", """
        w.gBrowser.selectedBrowser?.currentURI?.spec===arguments[0] &&
        !w.gBrowser.selectedBrowser.webProgress.isLoadingDocument
    """, first)
    x, y = page_point(client)
    pointer(client, x, y, 2)
    wait(client, "missing-normal-page-menu", """
        popup?.state==='open' && w.gContextMenu?.browser===w.gBrowser.selectedBrowser
    """)
    ordinary = js(client, """
        return id('context-cut')?.hidden === true &&
          id('context-copy')?.hidden === true &&
          id('context-paste')?.hidden === true;
    """)
    require(ordinary is True, "normal-page-menu-changed")
    keys(client, ["\ue00c"])
    wait_menu_closed(client)

    x, y = select_normal_page_heading(client)
    pointer(client, x, y, 2)
    wait(client, "missing-normal-selection-menu", """
        popup?.state==='open' && w.gContextMenu?.browser===w.gBrowser.selectedBrowser
    """)
    copy_enabled = js(client, "return selectable(id('context-copy'));")
    require(copy_enabled is True, "normal-page-copy-unavailable")
    js(client, "setClipboard(arguments[0]);", SENTINEL)
    activate_page_item(client, "context-copy")
    wait(client, "normal-page-copy-changed", "clipboardText()==='First'")
    return True, True


def run(ctx):
    if ctx.key != KEY:
        raise ValueError("Unsupported Notes case")
    ctx.prefs["floorp.panelSidebar.enabled"] = True
    stages = {}
    with ctx.launch() as client:
        stages["production_browser"] = open_notes(ctx, client)
        create_note(client)
        stages["note_list_delete_confirm"] = check_note_list_delete_confirmation(client)
        exercise_notes(ctx, client, stages)
        stages["normal_page_menu"], stages["normal_page_copy"] = check_normal_page_menu(ctx, client)
        js(client, "clearClipboard(); return true;")
    try:
        return dict(stages=check_stages(KEY, tuple(stages.items())))
    except ValueError:
        raise Mismatch("incorrect-notes-observations") from None
