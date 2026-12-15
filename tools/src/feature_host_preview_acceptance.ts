// SPDX-License-Identifier: MPL-2.0
// KAN-151, UV-20. Bundled Linux test assembly. Keyboard events use
// Gecko's test input processor. No clipboard writes or external readers.
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

const script = String.raw`
  const service = Components.classes["@mozilla.org/accessibilityService;1"]
    .getService(Components.interfaces.nsIAccessibilityService);
  const tip = Components.classes["@mozilla.org/text-input-processor;1"]
    .createInstance(Components.interfaces.nsITextInputProcessor);
  first.focus();
  await until(() => Services.focus.activeWindow === first, "active window");
  check(tip.beginInputTransactionForTests(first), "test input processor");
  function key(key, code, keyCode) {
    const event = new first.KeyboardEvent("keydown", {key,code,keyCode});
    tip.keydown(event);
    tip.keyup(event);
  }
  const doc = first.document;
  const get = suffix => doc.getElementById("floorp-feature-recovery" + suffix);
  await until(() => get(""), "Core recovery menu");
  first.resizeTo(params.width, params.height);
  await until(() => first.innerWidth <= params.width + 40 && first.innerHeight <= params.height + 40, "compact window");
  if (params.scaled) {
    check(first.devicePixelRatio === 2, "double chrome scale");
    check(first.matchMedia("(prefers-contrast: more)").matches, "high contrast requested in chrome");
  }
  const focus = first.gURLBar.inputField;
  first.gURLBar.focus();
  await until(() => doc.activeElement === focus, "return target");
  get("").querySelector("menupopup").dispatchEvent(new first.Event("popupshowing", {bubbles:true}));
  get("-diagnostics").doCommand();
  const dialog = get("-preview"), report = get("-report"), history = get("-history");
  const summary = history.querySelector("summary"), close = get("-close"), copy = get("-copy");
  check(dialog.open && doc.activeElement === report, "review precedes any export");
  for (const [node, text] of [[dialog, get("-preview-title").textContent], [summary, summary.textContent],
      [copy, copy.textContent], [close, close.textContent]]) {
    await until(() => service.getAccessibleFor(node), "accessible node " + node.localName);
    check(text.trim().length && service.getAccessibleFor(node).name === text, "accessible name " + node.localName);
  }
  function visible(node) {
    const box = node.getBoundingClientRect();
    return box.height > 0 && box.width > 0 && box.x >= 0 && box.y >= 0 &&
      box.right <= first.innerWidth && box.bottom <= first.innerHeight;
  }
  check(visible(dialog) && dialog.scrollWidth <= dialog.clientWidth, "compact preview fits");
  key("Tab","Tab",9);
  await until(() => doc.activeElement === summary, "tab to history");
  key("Enter","Enter",13);
  await until(() => history.open && get("-history-list").textContent, "expand with keyboard");
  check(dialog.scrollWidth <= dialog.clientWidth, "history stays within preview width");
  for (const target of [copy, close]) {
    for (let i=0; i<20 && doc.activeElement !== target; i++) {
      key("Tab","Tab",9);
      await new Promise(resolve => first.setTimeout(resolve, 30));
      check(dialog.contains(doc.activeElement), "focus remains in preview");
    }
    check(doc.activeElement === target && visible(target), "visible focused " + target.id);
  }
  key("Escape","Escape",27);
  await until(() => !get("-preview"), "Escape dismisses preview");
  check(!report.textContent && doc.activeElement === focus, "report cleared and focus restored");
  return {checks, width:first.innerWidth, height:first.innerHeight};
`;
if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  if (!assembly || args.length) throw Error("Expected --bundled-test");
  await runNativeQA(
    "feature-preview",
    script,
    () =>
      [[720, 560, 1], [520, 460, 1], [560, 440, 2]].map((
        [width, height, scale],
      ) => ({
        boot: "keyboard-" + width,
        params: { width, height, scaled: scale === 2 },
        prefs: {
          "browser.startup.page": 0,
          ...(scale === 2
            ? {
              "layout.css.devPixelsPerPx": "2.0",
              "ui.useAccessibilityTheme": 1,
            }
            : {}),
          "noraneko.features.enabled": JSON.stringify({
            common: [],
            static: [],
          }),
        },
      })),
    assembly,
  );
}
