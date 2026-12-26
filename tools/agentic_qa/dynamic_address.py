# SPDX-License-Identifier: MPL-2.0
"""Terminal address operations for the isolated, packaged QA guest."""
import platform

import auto_address as address
from auto_apps import require, until
from dynamic_schema import ADDRESS_OPS
from settings_ui import ControlUnavailable


def guard(ctx):
    if getattr(ctx, "isolated_guest", False) is not True or not (
            ctx.key.startswith("generated.") or ctx.key == "explore.follow-up"):
        raise ControlUnavailable("disposable-offline-guest-required")


def prepare(ctx, guest):
    guard(ctx)
    url = address.seed(ctx)
    # Preserve the generated runner's normal session restore across restart.
    ctx.prefs["browser.startup.page"] = 3
    guest.enter_context(address.window_manager())
    guest.enter_context(address.preserve_windows_cursor())
    return url


def measure(ctx, client, url, op, source_page):
    guard(ctx)
    require(op in ADDRESS_OPS, "unknown-address-operation")
    partial = op == "pwa_copy_selection"
    # Use the narrow app window without the management case's extra popup capture.
    require(source_page in ("first", "last", "blank"), "unexpected-address-source")
    address.launch_app(ctx, client, url, False, source_page=source_page)

    def read(script, *args):
        return client.script(address.FIELD + "if (!ready) return null;\n" + script, url, *args)

    readonly = read("""
        return field.readOnly && field.getAttribute("aria-readonly") === "true" &&
            field.value === arguments[0];
    """)
    require(readonly is True, "editable-address")
    if partial:
        selected_range = address.selection(client, url, read, "select")
    bounds = read("""
        if (!arguments[1]) {
            field.focus();
            field.setSelectionRange(0, 0);
        }
        Components.classes["@mozilla.org/widget/clipboardhelper;1"]
          .getService(Components.interfaces.nsIClipboardHelper).copyString("address-not-copied");
        const partial = arguments[1], start = field.selectionStart, end = field.selectionEnd;
        field.removeAttribute("data-qa-range");
        let before = null;
        document.addEventListener("contextmenu", event => {
            if (event.isTrusted && event.target === field &&
                (partial ? field.selectionStart === start && field.selectionEnd === end
                         : field.selectionStart === field.selectionEnd))
                before = event;
        }, {capture:true, once:true});
        field.addEventListener("contextmenu", event => {
            if (before === event && field.selectionStart === start &&
                field.selectionEnd === (partial ? end : field.value.length))
                field.setAttribute("data-qa-range", "true");
        }, {once:true});
        return [start, end];
    """, partial)
    require(type(bounds) is list and len(bounds) == 2 and all(type(n) is int for n in bounds)
            and (bounds == selected_range and 0 <= bounds[0] < bounds[1] <= len(url) and bounds != [0, len(url)]
                 if partial else bounds == [0, 0]), "invalid-address-range")
    start, end = bounds if partial else (0, len(url))
    address.pointer(client, url, "partial-menu" if partial else "menu")
    selected = until("address-copy-menu", lambda: client.script("""
        const doc = window.wrappedJSObject.document;
        const popup = doc.getElementById("textbox-contextmenu");
        const item = doc.getElementById("edit-contextmenu-copy");
        const field = doc.getElementById("urlbar-input");
        if (popup?.state !== "open" || !item || !popup.contains(item) ||
            item.getAttribute("command") !== "cmd_copy" || item.disabled ||
            item.hidden || item.collapsed || !field?.readOnly ||
            doc.commandDispatcher.focusedElement !== field ||
            !field.hasAttribute("data-qa-range") || field.value !== arguments[0] ||
            field.selectionStart !== arguments[1] || field.selectionEnd !== arguments[2])
            return false;
        popup.activateItem(item);
        return true;
    """, url, start, end))
    require(selected is True, "wrong-address-selection")
    until("address-menu-still-open", lambda: client.script("""
        return window.wrappedJSObject.document.getElementById("textbox-contextmenu")?.state === "closed";
    """))
    address.bind_address_content(client, url)
    require(client.script("""
        const target = document.querySelector("textarea");
        if (!target || target.value) return false;
        const expected = location.href.slice(arguments[0], arguments[1]);
        target.focus();
        target.addEventListener("paste", e => {
            if (e.isTrusted && e.target === target && e.clipboardData.getData("text/plain") === expected)
                target.setAttribute("data-qa-pasted", "true");
        }, {once:true});
        return document.activeElement === target;
    """, start, end) is True, "paste-not-prepared")
    address.key(client, ("\ue03d" if platform.system() == "Darwin" else "\ue009") + "v")
    pasted = until("wrong-address-copy", lambda: client.script("""
        return document.querySelector("textarea[data-qa-pasted=true]")?.value ===
            location.href.slice(arguments[0], arguments[1]);
    """, start, end))
    require(pasted is True, "invalid-address-paste")
    client.context("chrome")
    if partial:
        return dict(readonly=readonly, preserved=selected, pastedSelection=pasted)
    return dict(readonly=readonly, expanded=selected, pastedFull=pasted)
