# SPDX-License-Identifier: MPL-2.0
"""Read-only Web App address regression. Only for the isolated packaged runner."""
from contextlib import contextmanager
import json
import subprocess
import platform
import time

import browser
from auto_apps import contact, open_menu, prepare_guest, require, reset_store, start_settings, until
from pwa import URL
from settings_ui import ControlUnavailable, Mismatch, controls


ADDRESS_ID = "qa-address-0"


def seed(ctx):
    # Use the existing guest-only store format. Never register a host app.
    url = ctx.pages.first.rsplit("/", 1)[0] + "/address"
    apps = json.loads(reset_store())
    app = apps[URL + ":0"]
    # Windows uses the app ID across profiles. Model an existing app that
    # has already seen the one-time prompt so launching it cannot register
    # the management fixture's shortcut or queue a competing taskbar toast.
    app.update(id=ADDRESS_ID, start_url=url, scope=url)
    if platform.system() == "Windows":
        app["pinPromptShown"] = True
    prepare_guest(ctx)
    ctx.prefs.update({"browser.urlbar.trimURLs": False, "browser.startup.page": 1})
    folder = ctx.profile / "ssb"
    folder.mkdir(mode=0o700)
    with (folder / "ssb.json").open("xb") as f:
        f.write(json.dumps({url + ":0": app}).encode())
    return url


FIELD = """
// Gecko hides chrome-only properties in CSSOM. Read the actual CSS variable
// consumed by the declaration, then require native drag behavior in both regions.
function dragging(node) {
    const style = getComputedStyle(node);
    return style.getPropertyValue("-moz-window-dragging").trim() ||
        style.getPropertyValue("--floorp-pwa-window-dragging").trim();
}
const field = document.getElementById("urlbar-input");
const bar = document.getElementById("nav-bar");
const root = document.documentElement;
const app = window.wrappedJSObject.gBrowser?.selectedBrowser;
const checks = [
    root.hasAttribute("taskbartab"),
    root.getAttribute("floorp-ssb-init-done") === "true",
    !!app?.browsingContext?.currentWindowGlobal?.isCurrentGlobal,
    app?.currentURI?.spec === arguments[0],
    app?.webProgress?.isLoadingDocument === false,
    document.hasFocus(),
    field?.getBoundingClientRect().width > 180,
];
const ready = checks.every(Boolean);
"""


def wait_for_app(client, url, first, visits, before):
    # Report only fixed labels from the final snapshot, never a URL or page text.
    names = ("window", "init", "document", "navigation", "loading", "focus", "width", "address")
    failures = ["unknown"]

    def probe():
        nonlocal failures
        checks = client.script(FIELD + "return [...checks, field?.value === arguments[0]];", url)
        require(isinstance(checks, list) and len(checks) == len(names)
                and all(type(value) is bool for value in checks), "invalid-app-snapshot")
        failures = [name for name, ok in zip(names, checks) if not ok]
        return not failures

    try:
        until("wrong-app", probe)
    except Mismatch as exc:
        if str(exc) != "wrong-app":
            raise
        stage = "initial" if first else "restarted"
        requests = visits[before:].count(url)
        receipt = ("none", "one", "multiple")[min(requests, 2)]
        raise Mismatch("wrong-app-" + stage + "-" + "-".join(failures) + "-requests-" + receipt) from None


def launch_app(ctx, client, url, first, *, source_page="first"):
    start_settings(ctx, client, source_page=source_page)
    if first:
        contact(ctx, client)
    existing = set(client.handles())
    open_menu(client)
    _, wait, click, _ = controls(client)
    click("open-web-apps", '//*[@id="appMenu-ssb-button"]')
    wait("missing-app", f'document.getElementById("ssb-{ADDRESS_ID}")?.getClientRects().length')
    before = len(ctx.pages.visits)
    require(not first or url not in ctx.pages.visits, "premature-web-app-request")
    click("launch-app", f'//*[@id="ssb-{ADDRESS_ID}"]')
    opened = until("missing-web-app", lambda: set(client.handles()) - existing)
    require(len(opened) == 1, "ambiguous-web-app")
    client.command("WebDriver:SwitchToWindow", {"handle": opened.pop(), "focus": True})
    client.context("chrome")
    client.command("WebDriver:SetWindowRect", {"width": 940 if first else 880, "height": 650, "x": 60, "y": 60})
    wait_for_app(client, url, first, ctx.pages.visits, before)


def position(client):
    return client.script("return [window.screenX, window.screenY];")


def pointer(client, url, gesture):
    # Native events exercise the window drag region, which DOM dispatch bypasses.
    # All points are computed inside the focused, loopback-only Web App.
    system = platform.system()
    points = client.script(FIELD + """
        if (!ready) return false;
        const kind = arguments[1];
        const r = field.getBoundingClientRect();
        // Hit inside the previous 105px drag, never at a selection boundary.
        const x = Math.round(r.x + 16 + (kind === "partial-menu" ? 52 : 0));
        const y = Math.round(r.y + r.height / 2);
        // Quartz uses screen points, X11 and Win32 use device pixels.
        const scale = arguments[2] === "Darwin" ? 1 : window.devicePixelRatio;
        const px = v => Math.round((window.mozInnerScreenX + v) * scale);
        const py = v => Math.round((window.mozInnerScreenY + v) * scale);
        if (kind === "toolbar") {
            const b = bar.getBoundingClientRect();
            // On Windows the frame resize border takes priority over CSS drag.
            // Collect only empty toolbar pixels. No speculative clicks.
            const windows = arguments[2] === "Windows";
            const rows = windows ? [y, b.bottom-3, b.top+10] : [b.top+2, b.bottom-2, y];
            const candidates = [];
            for (const cy of rows) {
                for (let cx = Math.ceil(b.left + (windows ? 16 : 8)); cx < b.right-65; cx += 4) {
                    const hit = document.elementFromPoint(cx, cy);
                    if (!hit || !bar.contains(hit) || hit.closest("input,button,toolbarbutton,#urlbar") ||
                        hit.closest("#ssb-container-indicator") || dragging(hit) !== "drag") continue;
                    const point = [px(cx), px(cx + 48), py(cy)];
                    if (!windows) return point;
                    candidates.push(point);
                }
            }
            return windows ? [Services.appinfo.processID, candidates] : false;
        }
        const end = kind === "select" ? x + 105 : x;
        if (document.elementFromPoint(x, y) !== field ||
            document.elementFromPoint(end, y) !== field) return false;
        return [px(x), px(end), py(y)];
    """, url, gesture, system)
    if system == "Windows" and gesture == "toolbar":
        require(points and len(points) == 2, "missing-pointer-target-toolbar")
        points = caption_point(*points)
    require(points and len(points) == 3 and all(type(p) is int and p >= 0 for p in points),
            "missing-pointer-target-" + gesture)
    native_gesture(*points, "menu" if gesture == "partial-menu" else gesture)


def caption_point(pid, candidates):
    """Query the focused guest browser's frame before the single native drag."""
    import ctypes as c
    from ctypes import wintypes as w

    api = c.WinDLL("user32")
    foreground = api.GetForegroundWindow
    foreground.restype = w.HWND
    owner = api.GetWindowThreadProcessId
    owner.argtypes = [w.HWND, c.POINTER(w.DWORD)]
    owner.restype = w.DWORD
    query = api.SendMessageTimeoutW
    query.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM, w.UINT, w.UINT, c.POINTER(c.c_size_t)]
    query.restype = c.c_ssize_t
    hwnd, actual = foreground(), w.DWORD()
    require(hwnd and owner(hwnd, c.byref(actual)) and actual.value == pid, "wrong-foreground-app")

    def hit(x, y):
        result = c.c_size_t()
        # WM_NCHITTEST uses signed screen coordinates. Abort on a hung guest.
        if not query(hwnd, 0x0084, 0, x | (y << 16), 0x0002, 500, c.byref(result)):
            raise ControlUnavailable("toolbar-hit-test")
        return result.value

    point = find_caption(candidates, hit)
    require(foreground() == hwnd, "changed-foreground-app")
    return point


def find_caption(candidates, hit):
    for point in candidates:
        require(len(point) == 3 and all(type(n) is int and 0 <= n <= 32767 for n in point),
                "invalid-toolbar-point")
        x, end, y = point
        if hit(x, y) == 2:  # HTCAPTION, never a resize border, button or client pixel
            return point
    raise Mismatch("missing-draggable-toolbar")


def native_gesture(start, end, y, gesture):
    # GTK's synthesized button events do not hold the X pointer down during
    # warps. Use the guest desktop's own input queue on every platform.
    system = platform.system()
    if system == "Linux":
        button = "3" if gesture == "menu" else "1"

        def send(action, x, count):
            args = ["mousemove", str(x), str(y)] if action in ("move", "drag") else ["mouse" + action, button]
            subprocess.run(["/usr/bin/xdotool", *args], check=True, timeout=3)
    elif system == "Windows":
        import ctypes
        mouse = ctypes.windll.user32
        down, up = (8, 16) if gesture == "menu" else (2, 4)

        def send(action, x, count):
            if action in ("move", "drag"):
                require(mouse.SetCursorPos(x, y), "mouse-position")
            else:
                mouse.mouse_event(down if action == "down" else up, 0, 0, 0, 0)
    elif system == "Darwin":
        send = quartz_pointer(y, gesture == "menu")
    else:
        raise ControlUnavailable("unsupported-pointer")
    perform_gesture(send, start, end, gesture)


def perform_gesture(send, start, end, gesture):
    send("move", start, 0)
    time.sleep(.08)
    for count in range(1, 3 if gesture == "double" else 2):
        last = start
        try:
            # A timed-out driver may already have delivered the press.
            send("down", start, count)
            time.sleep(.04)
            if start != end:
                for i in range(1, 9):
                    last = start + round((end - start) * i / 8)
                    send("drag", last, count)
                    time.sleep(.03)
        finally:
            send("up", last, count)
        time.sleep(.05)


def quartz_pointer(y, right):
    import ctypes as c

    class Point(c.Structure):
        _fields_ = [("x", c.c_double), ("y", c.c_double)]

    cg = c.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
    cf = c.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    cg.CGEventCreateMouseEvent.argtypes = [c.c_void_p, c.c_uint32, Point, c.c_uint32]
    cg.CGEventCreateMouseEvent.restype = c.c_void_p
    cg.CGEventSetIntegerValueField.argtypes = [c.c_void_p, c.c_uint32, c.c_int64]
    cg.CGEventSetIntegerValueField.restype = None
    cg.CGEventPost.argtypes = [c.c_uint32, c.c_void_p]
    cg.CGEventPost.restype = None
    cf.CFRelease.argtypes = [c.c_void_p]
    cf.CFRelease.restype = None
    kinds = dict(move=5, down=3 if right else 1, up=4 if right else 2, drag=6)

    def send(action, x, count):
        event = cg.CGEventCreateMouseEvent(None, kinds[action], Point(x, y), int(right))
        if not event:
            raise ControlUnavailable("quartz-pointer")
        try:
            cg.CGEventSetIntegerValueField(event, 1, count)  # kCGMouseEventClickState
            cg.CGEventPost(0, event)
        finally:
            cf.CFRelease(event)

    return send


def key(client, value):
    actions = [{"type": "keyDown", "value": k} for k in value]
    actions += [{"type": "keyUp", "value": k} for k in reversed(value)]
    client.command("WebDriver:PerformActions", {"actions": [
        {"type": "key", "id": "address-keys", "actions": actions}]})


def selection(client, url, read, gesture):
    read("""
        field.focus();
        field.setSelectionRange(0, 0);
        field.removeAttribute("data-qa-complete");
        const type = arguments[1] === "double" ? "dblclick" : "mouseup";
        field.addEventListener(type, e => {
            if (e.isTrusted && e.button === 0 && e.target === field)
                field.setAttribute("data-qa-complete", type);
        }, {once:true, capture:true});
    """, gesture)
    pointer(client, url, gesture)
    previous = None

    def stable():
        nonlocal previous
        current = read("""
            if (!field.hasAttribute("data-qa-complete")) return null;
            return [field.selectionStart, field.selectionEnd];
        """)
        if current and current == previous and current[1] > current[0]:
            return current
        previous = current
        return None

    return until("incomplete-" + gesture, stable)


def check_address(flags):
    # Report every mismatch, but never include the fixture URL or browser data.
    names = ("readonly", "aria", "pointer", "selection", "drag", "overlay", "url")
    require(isinstance(flags, list) and len(flags) == len(names), "address-not-ready")
    failed = [name for name, ok in zip(names, flags) if ok is not True]
    require(not failed, "address-" + "-".join(failed))


@contextmanager
def driver_step(label):
    # Marionette exceptions can contain the URL, page contents and profile path.
    # Only identify the failed operation and a fixed protocol error category.
    try:
        yield
    except ControlUnavailable:
        raise
    except RuntimeError as exc:
        for code in ("javascript error", "no such window", "invalid argument",
                     "unsupported operation", "unexpected alert open", "script timeout"):
            if str(exc).partition(": ")[2].startswith("{'error': '" + code + "'"):
                label += "-" + code.replace(" ", "-")
                break
        raise ControlUnavailable(label) from None


# The trusted controller preserves the existing five operations in order.
# Never interpret candidate prose as a script or a selector.
RESTART_STEP = (
    "For the restarted copy above, start with a collapsed selection. Verify that the trusted context "
    "menu event expands it to the entire URL before Copy and that the fresh paste matches the full URL."
)


def copy_mode(stage, steps):
    require(stage in ("initial", "restarted"), "unknown-copy-stage")
    if stage == "initial":
        return "initial"
    if RESTART_STEP in steps:
        return "restarted"
    require(len(steps) == 5, "unknown-address-copy-contract")
    return "initial"  # Original case selects the full address on both launches.


def check_partial_menu(client, url, read, selected):
    with driver_step("check-partial-menu"):
        bounds = read("""
            if (field.value !== arguments[0]) return null;
            return [field.selectionStart, field.selectionEnd];
        """)
        require(isinstance(bounds, list) and len(bounds) == 2 and
                all(type(n) is int for n in bounds) and 0 <= bounds[0] < bounds[1] <= len(url)
                and bounds == selected and bounds != [0, len(url)], "lost-drag-selection")
        pointer(client, url, "partial-menu")
        # Inspect before dismissal. Do not restore the selection or run Copy
        # here: the separate full-address test owns the clipboard.
        observed = until("partial-menu", lambda: client.script("""
            const doc = window.wrappedJSObject.document;
            const popup = doc.getElementById("textbox-contextmenu");
            if (popup?.state !== "open") return null;
            const field = doc.getElementById("urlbar-input");
            const item = doc.getElementById("edit-contextmenu-copy");
            const ok = field?.readOnly && field.value === arguments[0] &&
                doc.commandDispatcher.focusedElement === field &&
                item && popup.contains(item) && item.getAttribute("command") === "cmd_copy" &&
                !item.disabled && !item.hidden && !item.collapsed;
            const range = field?.readOnly && field.value === arguments[0]
                ? [field.selectionStart, field.selectionEnd] : null;
            popup.hidePopup();
            return {range, ok: Boolean(ok)};
        """, url))
        require(observed["range"] is not None, "wrong-partial-field")
        require(observed["range"] == bounds, "changed-partial-selection")
        require(observed["ok"] is True, "partial-copy-unavailable")
        wait_menu_closed(client)


def wait_menu_closed(client):
    until("copy-menu-open", lambda: client.script("""
        return window.wrappedJSObject.document.getElementById("textbox-contextmenu")?.state === "closed";
    """))


def activate_copy(client, stage):
    # A native context menu can take focus from the browser. Check its owner
    # and selected field directly, then let the popup perform normal dismissal.
    return client.script("""
        const doc = window.wrappedJSObject.document;
        const popup = doc.getElementById("textbox-contextmenu");
        const item = doc.getElementById("edit-contextmenu-copy");
        const field = doc.getElementById("urlbar-input");
        if (popup?.state !== "open" || !item || !popup.contains(item) ||
            item.getAttribute("command") !== "cmd_copy" || item.disabled ||
            item.hidden || item.collapsed || !field?.readOnly ||
            doc.commandDispatcher.focusedElement !== field ||
            field.selectionStart !== 0 || field.selectionEnd !== field.value.length)
            return false;
        // The product capture handler must have expanded the collapsed range
        // during the trusted contextmenu event, before the popup processed it.
        if (arguments[0] === "restarted" && !field.hasAttribute("data-qa-expanded"))
            return false;
        popup.activateItem(item);
        return true;
    """, stage)


def copy_address(client, url, stage, read):
    # Replace any prior contents before the copy. Do not inspect host clipboard data.
    with driver_step("prepare-address-copy"):
        prepared = read("""
            Components.classes["@mozilla.org/widget/clipboardhelper;1"]
              .getService(Components.interfaces.nsIClipboardHelper)
              .copyString("address-not-copied");
            return true;
        """)
        require(prepared is True, "clipboard-not-prepared")
        if stage == "restarted":
            # Observe configurePwaAddress's capture listener from a later listener.
            # Never select text on behalf of the product on this launch.
            prepared = read("""
                field.setSelectionRange(0, 0);
                field.removeAttribute("data-qa-expanded");
                let collapsedEvent = null;
                document.addEventListener("contextmenu", e => {
                    if (e.isTrusted && e.target === field && field.selectionStart === field.selectionEnd)
                        collapsedEvent = e;
                }, {once: true, capture: true});
                field.addEventListener("contextmenu", e => {
                    if (e === collapsedEvent && field.selectionStart === 0 &&
                        field.selectionEnd === field.value.length && field.value === arguments[0])
                        field.setAttribute("data-qa-expanded", "true");
                }, {once: true});
                return field.selectionStart === 0 && field.selectionEnd === 0;
            """)
        else:
            require(stage == "initial", "unknown-copy-stage")
            prepared = read("""
                field.select();
                return field.selectionStart === 0 && field.selectionEnd === field.value.length;
            """)
    require(prepared is True, "copy-not-prepared")
    with driver_step("open-address-menu"):
        pointer(client, url, "menu")
    with driver_step("activate-address-copy"):
        until("copy-menu", lambda: activate_copy(client, stage))
        wait_menu_closed(client)


def bind_address_content(client, url):
    # Opening the app bound the chrome window. Its content handle can change
    # when the initial app document replaces the startup tab. Resolve the
    # selected browser again without navigating, focusing or replaying Copy.
    require(client.script(FIELD + "return ready && field.value === arguments[0];", url) is True,
            "wrong-address-before-paste")
    browser._bind_start_tab(client)
    require(client.script("return location.href;") == url, "wrong-paste-target")


def exercise(ctx, client, url, stage):
    def read(script, *args):
        return client.script(FIELD + "if (!ready) return null;\n" + script, url, *args)

    flags = read("""
        const css = getComputedStyle(field);
        const overlay = getComputedStyle(document.getElementById("urlbar"), "::after");
        return [field.readOnly, field.getAttribute("aria-readonly") === "true",
                css.pointerEvents === "auto", css.userSelect === "text",
                dragging(field) === "no-drag" && dragging(bar) === "drag",
                overlay.pointerEvents === "none", field.value === arguments[0]];
    """)
    check_address(flags)
    original = position(client)
    start, end = selection(client, url, read, "double")
    double = end - start
    require(0 < double < len(url), "double-click-range")
    time.sleep(.75)
    selected = selection(client, url, read, "select")
    drag = selected[1] - selected[0]
    require(double < drag < len(url), "drag-range")
    ctx.capture(stage + "_selection")
    with driver_step("check-selection-position"):
        stationary = position(client) == original
    check_partial_menu(client, url, read, selected)
    copy_address(client, url, copy_mode(stage, ctx.steps), read)
    with driver_step("bind-address-content"):
        bind_address_content(client, url)
    with driver_step("prepare-address-paste"):
        require(client.script("""
            const target = document.querySelector("textarea");
            if (!target || target.value) return false;
            target.focus();
            target.addEventListener("paste", e => {
                if (e.isTrusted && e.target === target && e.clipboardData.getData("text/plain") === location.href)
                    target.setAttribute("data-qa-pasted", "true");
            }, {once:true});
            return document.activeElement === target;
        """) is True, "paste-not-prepared")
    with driver_step("send-address-paste"):
        key(client, ("\ue03d" if platform.system() == "Darwin" else "\ue009") + "v")
    with driver_step("verify-address-paste"):
        copied = until("wrong-copy", lambda: client.script("""
            return document.querySelector("textarea[data-qa-pasted=true]")?.value === location.href;
        """))
        client.context("chrome")
    with driver_step("capture-address-paste"):
        ctx.capture(stage + "_paste")
    with driver_step("type-readonly-address"):
        read("""
            field.focus();
            field.select();
            field.removeAttribute("data-qa-typed");
            field.addEventListener("keydown", e => {
                if (e.isTrusted && e.key === "x" && e.target === field)
                    field.setAttribute("data-qa-typed", "x");
            }, {once:true, capture:true});
        """)
        key(client, "x")
        unchanged = read("""
            return field.getAttribute("data-qa-typed") === "x" &&
                document.activeElement === field && field.value === arguments[0];
        """)
    require(unchanged is True, "missing-key-or-edited-address")
    require(stationary and position(client) == original, "dragged-address-window")
    with driver_step("move-address-toolbar"):
        pointer(client, url, "toolbar")
        moved = until("toolbar-did-not-move", lambda: abs(position(client)[0] - original[0]) >= 12)
        require(read("return field.value === arguments[0];"), "unexpected-navigation")
    return dict(readonly=all(flags[:2]), styles=all(flags[2:6]), double_click=double > 0,
                selection=drag > double, copied=copied, unchanged=unchanged, stationary=stationary, moved=moved)


@contextmanager
def preserve_windows_cursor():
    # A real drag moves the guest pointer. Leave later cases the same hover
    # position they had before this scenario, including after an early failure.
    if platform.system() != "Windows":
        yield
        return
    import ctypes
    from ctypes import wintypes
    point = wintypes.POINT()
    mouse = ctypes.windll.user32
    if not mouse.GetCursorPos(ctypes.byref(point)):
        raise ControlUnavailable("guest-cursor-unavailable")
    try:
        yield
    finally:
        restored = mouse.SetCursorPos(point.x, point.y)
    if not restored:
        raise ControlUnavailable("guest-cursor-not-restored")


@contextmanager
def window_manager():
    # Only the isolated Linux guest has a bare Xvfb display.
    if platform.system() != "Linux":
        yield
        return
    with subprocess.Popen(["/usr/bin/openbox", "--sm-disable"]) as wm:
        try:
            time.sleep(2)
            require(wm.poll() is None, "window-manager-unavailable")
            yield
        finally:
            if wm.poll() is None:
                wm.terminate()
                try:
                    wm.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    wm.kill()


def run(ctx):
    if ctx.key != "pwa.readonly-address" or getattr(ctx, "isolated_guest", False) is not True:
        raise ControlUnavailable("disposable-offline-guest-required")
    url = seed(ctx)
    stages = {}
    with window_manager(), preserve_windows_cursor():
        for stage in ("initial", "restarted"):
            with ctx.launch() as client:
                launch_app(ctx, client, url, stage == "initial")
                measurements = exercise(ctx, client, url, stage)
                stages.update({stage + "_" + k: v for k, v in measurements.items()})
    return dict(stages=stages)
