# SPDX-License-Identifier: MPL-2.0
"""Capture the separate native panel widget only on disposable offline guests."""
import os
import platform

from contract import png
from settings_ui import Mismatch

# The WebDriver chrome screenshot omits popup widgets. Wait for the
# requested subview to finish transitioning, then read screen coordinates.
BOUNDS = """
const [stage, done] = arguments;
const w = window.wrappedJSObject, d = w.document;
const panel = d.getElementById("appMenu-popup");
function bounds() {
    const view = d.getElementById(stage === "menu" ? "panelMenu_installedSsbMenu" : "appMenu-mainView");
    if (!d.hasFocus() || panel?.state !== "open" || !view?.getClientRects().length ||
        !view.checkVisibility({opacityProperty:true, visibilityProperty:true}) ||
        panel.querySelector("panelmultiview[transitioning]")) return null;
    // Widget shadows can extend past the screen edge. Require the complete
    // visible panel view inside the native widget and capture only that view.
    const widget = panel.getOuterScreenRect();
    const r = view.closest("panelview")?.getBoundingClientRect();
    if (!r) return null;
    const left = Math.ceil(w.mozInnerScreenX + r.left), top = Math.ceil(w.mozInnerScreenY + r.top);
    const right = Math.floor(w.mozInnerScreenX + r.right), bottom = Math.floor(w.mozInnerScreenY + r.bottom);
    if (left < widget.left || top < widget.top || right > widget.right || bottom > widget.bottom) return null;
    return [w.screen.width, w.screen.height, left, top, right, bottom];
}
let previous = null, count = 0;
function sample() {
    const now = bounds();
    if (now && previous && now.every((v,i) => v === previous[i])) return done(now);
    if (++count >= 90) return done(null);
    previous = now;
    w.requestAnimationFrame(sample);
}
w.requestAnimationFrame(sample);
"""


def region(bounds, monitor):
    if (not isinstance(bounds, list) or len(bounds) != 6 or any(type(n) is not int for n in bounds)
            or monitor["left"] != 0 or monitor["top"] != 0):
        raise Mismatch("missing-popup-geometry")
    width, height, left, top, right, bottom = bounds
    if not (640 <= width <= 8192 and 480 <= height <= 8192 and
            0 <= left < right <= width and 0 <= top < bottom <= height and
            128 <= right-left <= 640 and 64 <= bottom-top <= 1200):
        raise Mismatch("popup-outside-guest")
    x, y = monitor["width"]/width, monitor["height"]/height
    if not (0.99 <= x <= 3 and abs(x-y) < 0.01):
        raise Mismatch("unexpected-popup-scale")
    return dict(left=round(left*x), top=round(top*y),
                width=round(right*x)-round(left*x), height=round(bottom*y)-round(top*y))


def snapshot(client, stage):
    if (stage not in ("menu", "contact") or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or os.environ.get("QA_OFFLINE") != platform.system()):
        raise ValueError("No native capture outside an offline Actions guest")
    import mss
    import mss.tools

    def measure():
        return client.command("WebDriver:ExecuteAsyncScript", {"args": [stage], "script": BOUNDS})["value"]

    before = measure()
    with mss.mss() as display:
        rect = region(before, display.monitors[1])
        frame = display.grab(rect)
        if measure() != before:
            raise Mismatch("popup-moved")
        if frame.rgb == frame.rgb[:3] * (frame.width * frame.height):
            raise Mismatch("empty-popup")
        data = mss.tools.to_png(frame.rgb, frame.size)
        png(data)
        return data
