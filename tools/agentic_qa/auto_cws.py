# SPDX-License-Identifier: MPL-2.0
"""Local synthetic-DOM Chrome Web Store header placement scenario."""
from auto_apps import until
from contract import CHECKPOINTS
from settings_ui import ControlUnavailable, Mismatch


KEY = "chrome-web-store.header-control"
EXTENSION_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab"

COMMON = r"""
const EXTENSION_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab";
const FIXTURE_ID = "floorp-cws-qa-fixture";
const XHTML = "http://www.w3.org/1999/xhtml";

function qaVisible(element) {
  if (!element || !element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const style = document.defaultView.getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
}

function qaCreateHeader(version) {
  const section = document.createElementNS(XHTML, "section");
  section.setAttribute("data-qa-extension-header", "");
  section.setAttribute("data-qa-header-version", version);
  section.setAttribute("style", "display:block;padding:8px;border:1px solid #808084;");
  const h1 = document.createElementNS(XHTML, "h1");
  h1.textContent = "QA synthetic extension";
  h1.setAttribute("style", "display:block;margin:0 0 8px;font-size:22px;");
  section.appendChild(h1);
  return section;
}

function qaPlace(root) {
  const {placeFloorpControlInExtensionHeader} = ChromeUtils.importESModule(
    "resource://noraneko/modules/chrome-web-store/DOMUtils.sys.mjs");
  return placeFloorpControlInExtensionHeader(root, EXTENSION_ID, qaVisible, () => {
    const control = document.createElementNS(XHTML, "button");
    control.textContent = "Floorp QA control";
    control.setAttribute("style", "display:inline-block;min-width:96px;min-height:32px;");
    return control;
  });
}
"""

SETUP = COMMON + r"""
document.getElementById(FIXTURE_ID)?.remove();
const fixture = document.createElementNS(XHTML, "div");
fixture.id = FIXTURE_ID;
fixture.setAttribute("style", "position:fixed;left:24px;top:24px;z-index:2147483647;" +
  "display:block;min-width:480px;min-height:140px;padding:16px;background:white;" +
  "color:#202124;border:2px solid #b3261e;font:14px sans-serif;");
const main = document.createElementNS(XHTML, "main");
main.setAttribute("style", "display:block;padding:8px;");
const section = qaCreateHeader("initial");
main.appendChild(section);
fixture.appendChild(main);
const marker = document.createElementNS(XHTML, "output");
marker.setAttribute("data-qa-stage", "");
marker.textContent = "unmarked";
marker.setAttribute("style", "display:block;margin-top:8px;padding:4px;background:#202124;color:white;");
fixture.appendChild(marker);
document.documentElement.appendChild(fixture);
qaPlace(fixture);
return {fixture: qaVisible(fixture), header: qaVisible(section)};
"""

REDRAW = COMMON + r"""
const root = document.getElementById(FIXTURE_ID);
if (!root) return {fixture: false, header: false, removed: false};
const headings = [...root.querySelectorAll("main h1")].filter(qaVisible);
const header = headings.length === 1 ? headings[0].closest("section") : null;
if (!header) return {fixture: qaVisible(root), header: false, removed: false};
const replacement = qaCreateHeader("redraw");
header.replaceWith(replacement);
const removed = root.querySelector("#floorp-add-extension-btn") === null;
qaPlace(root);
return {fixture: qaVisible(root), header: qaVisible(replacement), removed};
"""

MEASURE = COMMON + r"""
const root = document.getElementById(FIXTURE_ID);
if (!root) return null;
const headings = [...root.querySelectorAll("main h1")].filter(qaVisible);
if (headings.length !== 1) return null;
const header = headings[0].closest("section");
if (!header || !header.closest("main") || !qaVisible(header)) return null;
const controls = [...root.querySelectorAll("#floorp-add-extension-btn")];
return {
  total: controls.length,
  direct: controls.filter(control => qaVisible(control) && control.parentElement === header).length,
  outside: controls.filter(control => !header.contains(control)).length,
  wrong: controls.filter(control =>
    control.getAttribute("data-floorp-cws-extension-id") !== EXTENSION_ID).length,
  version: header.getAttribute("data-qa-header-version") || "",
};
"""

MARK = r"""
const done = arguments[arguments.length - 1];
const marker = document.querySelector("#floorp-cws-qa-fixture [data-qa-stage]");
if (!marker) {
  done(false);
  return;
}
marker.textContent = "QA capture: " + arguments[0];
window.requestAnimationFrame(() => window.requestAnimationFrame(() => done(true)));
"""

CLEANUP = r"""
document.getElementById("floorp-cws-qa-fixture")?.remove();
return true;
"""


def fixture_row(row, required, label):
    if not isinstance(row, dict) or set(row) != set(required):
        raise Mismatch("invalid-cws-fixture")
    if any(row[name] is not True for name in required):
        raise ControlUnavailable(label)


def measured_stage(row):
    """Return only typed browser measurements, or None until the fixture is measurable."""
    if row is None:
        return None
    fields = {"total", "direct", "outside", "wrong", "version"}
    counts_valid = isinstance(row, dict) and all(
        type(row.get(name)) is int and row[name] >= 0
        for name in ("total", "direct", "outside", "wrong"))
    if not isinstance(row, dict) or set(row) != fields or not counts_valid or not isinstance(row["version"], str):
        raise Mismatch("invalid-cws-measurement")
    return [row["total"], row["direct"], row["outside"], row["wrong"], row["version"]]


def wait_stage(client, label):
    expected = CHECKPOINTS[KEY][label]

    def probe():
        value = measured_stage(client.script(MEASURE))
        return value if value == expected else None

    return until("wrong-cws-" + label, probe)


def _mark(client, label):
    result = client.command("WebDriver:ExecuteAsyncScript", {"script": MARK, "args": [label]})
    if result.get("value") is not True:
        raise ControlUnavailable("missing-cws-capture-marker")


def observe(ctx, client, label):
    value = wait_stage(client, label)
    _mark(client, label)
    ctx.capture(label)
    return value


def run(ctx):
    if ctx.key != KEY:
        raise Mismatch("unknown-cws-case")
    stages = {}
    with ctx.launch() as client:
        try:
            ctx.capture("contact")
            fixture_row(client.script(SETUP), ("fixture", "header"), "cws-fixture")
            stages["initial"] = observe(ctx, client, "initial")
            fixture_row(client.script(REDRAW), ("fixture", "header", "removed"), "cws-redraw-fixture")
            stages["redraw"] = observe(ctx, client, "redraw")
        finally:
            try:
                client.script(CLEANUP)
            except (RuntimeError, TimeoutError, OSError, ValueError):
                pass
    return dict(stages=stages)
