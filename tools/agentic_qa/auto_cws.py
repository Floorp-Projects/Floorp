# SPDX-License-Identifier: MPL-2.0
"""Synthetic Chrome Web Store header-control scenario for packaged runners."""

from settings_ui import ControlUnavailable, Mismatch


KEY = "chrome-web-store.header-control"
XHTML = "http://www.w3.org/1999/xhtml"
FIXTURE_ID = "qa-cws-header-control"
EXTENSION_ID = "a" * 32

_IMPORT = """
const {placeFloorpControlInExtensionHeader} =
  ChromeUtils.importESModule("resource://noraneko/modules/chrome-web-store/DOMUtils.sys.mjs");
"""

_VISIBLE = """
function visible(node) {
  return !!node && node.isConnected && node.getClientRects().length > 0 &&
    node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0;
}
"""

_BUILDER = f"""
const XHTML = {XHTML!r};
function makeFixture(version) {{
  const main = document.createElementNS(XHTML, "main");
  main.id = {FIXTURE_ID!r};
  main.dataset.version = version;
  main.setAttribute("style", "position:fixed;left:24px;top:24px;width:640px;min-height:120px;z-index:20;background:transparent;");
  const section = document.createElementNS(XHTML, "section");
  section.dataset.qaCwsHeader = version;
  section.setAttribute("style", "display:block;width:640px;min-height:96px;padding:8px;");
  const heading = document.createElementNS(XHTML, "h1");
  heading.textContent = version === "initial" ? "Fixture extension" : "Fixture extension redrawn";
  heading.setAttribute("style", "display:block;width:480px;min-height:28px;margin:0;");
  section.appendChild(heading);
  main.appendChild(section);
  return [main, section];
}}
"""

_CREATE_CONTROL = """
function createControl() {
  const control = document.createElementNS(XHTML, "button");
  control.textContent = "Add to Floorp";
  control.setAttribute("style", "display:block;width:120px;min-height:32px;");
  return control;
}
"""

SETUP = _IMPORT + _VISIBLE + _BUILDER + _CREATE_CONTROL + f"""
const [main, section] = makeFixture("initial");
document.documentElement.appendChild(main);
const placement = placeFloorpControlInExtensionHeader(
  document, {EXTENSION_ID!r}, visible, createControl);
return {{fixture: !!placement, header: placement?.header === section}};
"""

REDRAW = _IMPORT + _VISIBLE + _BUILDER + _CREATE_CONTROL + f"""
const previous = document.getElementById({FIXTURE_ID!r});
const [replacement, section] = makeFixture("redraw");
if (!previous) return {{fixture: false, header: false, removed: false}};
previous.replaceWith(replacement);
const placement = placeFloorpControlInExtensionHeader(
  document, {EXTENSION_ID!r}, visible, createControl);
return {{fixture: !!placement, header: placement?.header === section, removed: !previous.isConnected}};
"""

MEASURE = _IMPORT + _VISIBLE + f"""
const extensionId = {EXTENSION_ID!r};
const fixtures = Array.from(document.querySelectorAll("#" + {FIXTURE_ID!r}));
const fixture = fixtures.length === 1 ? fixtures[0] : null;
const candidateHeader = fixture?.querySelector("section[data-qa-cws-header]") || null;
const header = candidateHeader && visible(candidateHeader) ? candidateHeader : null;
const controls = Array.from(document.querySelectorAll("#floorp-add-extension-btn"));
const version = fixture?.dataset.version || "missing";
return {{
  total: controls.length,
  direct: controls.filter(control => visible(control) && control.parentElement === header).length,
  outside: controls.filter(control => !header || !header.contains(control)).length,
  wrong: controls.filter(control => control.getAttribute("data-floorp-cws-extension-id") !== extensionId).length,
  version,
}};
"""

MARK = """
document.querySelectorAll("[data-qa-cws-marker]").forEach(node => node.remove());
const label = document.createElementNS("http://www.w3.org/1999/xhtml", "div");
label.dataset.qaCwsMarker = arguments[0];
label.textContent = "QA-" + arguments[0];
label.setAttribute("style", "position:fixed;right:16px;top:16px;z-index:2147483647;background:#ffffff;color:#111111;font:16px sans-serif;padding:4px;");
document.documentElement.appendChild(label);
requestAnimationFrame(() => requestAnimationFrame(() => {
  arguments[arguments.length - 1](true);
}));
"""

CLEANUP = f"""
document.getElementById({FIXTURE_ID!r})?.remove();
document.querySelectorAll("[data-qa-cws-marker]").forEach(node => node.remove());
return true;
"""


def fixture_row(row, fields, label):
    if type(row) is not dict or set(row) != set(fields) or any(type(row[field]) is not bool for field in fields):
        raise Mismatch("invalid-cws-fixture")
    if not all(row[field] for field in fields):
        raise ControlUnavailable(label)


def measured_stage(row):
    if row is None:
        return None
    fields = ("total", "direct", "outside", "wrong", "version")
    if (type(row) is not dict or set(row) != set(fields)
            or any(type(row[field]) is not int for field in fields[:4])
            or type(row["version"]) is not str):
        raise Mismatch("invalid-cws-measurement")
    return [row[field] for field in fields]


def _mark(client, stage):
    client.command("WebDriver:ExecuteAsyncScript", {"script": MARK, "args": [stage]})


def run(ctx):
    if ctx.key != KEY:
        raise Mismatch("unknown-cws-case")
    captures = {}
    with ctx.launch() as client:
        fixture_row(client.script(SETUP), ("fixture", "header"), "cws-fixture")
        initial = measured_stage(client.script(MEASURE))
        if initial is None:
            raise Mismatch("missing-cws-control-initial")
        captures["contact"] = ctx.capture("contact")
        _mark(client, "initial")
        captures["initial"] = ctx.capture("initial")
        fixture_row(client.script(REDRAW), ("fixture", "header", "removed"), "cws-redraw")
        redraw = measured_stage(client.script(MEASURE))
        if redraw is None:
            raise Mismatch("missing-cws-control-redraw")
        _mark(client, "redraw")
        captures["redraw"] = ctx.capture("redraw")
        client.script(CLEANUP)
    return {"stages": {"initial": initial, "redraw": redraw}, "captures": captures}
