// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import movePageInsideSearchbarCSS from "../styles/css/options/move_page_inside_searchbar.css?inline";
import { createRoot, createSignal } from "solid-js";
import type { FindbarPlacementListener } from "../../../../modules/modules/feature-host/FindbarPlacement.sys.mts";
import { followMultirowNewtabSetting } from "../styles/multirow-newtab-placement.ts";
import {
  acquireTopFindbarPlacement,
  followFindbarPlacementSetting,
} from "../styles/findbar-placement.ts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

function getBrowserContainerRule(): CSSStyleRule {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(movePageInsideSearchbarCSS);

  const rule = Array.from(sheet.cssRules).find((candidate) =>
    candidate instanceof CSSStyleRule &&
    candidate.selectorText === ".browserContainer"
  );

  assert(rule instanceof CSSStyleRule, "browser container rule should parse");
  return rule;
}

function getGridAreaRows(rule: CSSStyleRule): string[][] {
  const value = rule.style.getPropertyValue("grid-template-areas");
  const rows = Array.from(
    value.matchAll(/"([^"]+)"/g),
    (match) => match[1].trim().split(/\s+/),
  );

  assert(rows.length > 0, "grid-template-areas should contain named rows");
  return rows;
}

function testFindbarPrecedesBrowserContent(): void {
  const rows = getGridAreaRows(getBrowserContainerRule());

  assertEquals(
    rows.map((row) => row[2]).join(","),
    [
      "findbar",
      "notificationbox",
      "rdm-toolbar",
      "browserstack",
      "devtools-bottom-splitter",
      "devtools-bottom",
    ].join(","),
    "the central grid column should put the findbar above browser content",
  );
}

function testDevToolsAreasRemainIntact(): void {
  const rows = getGridAreaRows(getBrowserContainerRule());

  assert(
    rows.slice(0, 4).every((row) =>
      row.length === 5 &&
      row[0] === "devtools-side-start" &&
      row[1] === "devtools-side-start-splitter" &&
      row[3] === "devtools-side-end-splitter" &&
      row[4] === "devtools-side-end"
    ),
    "side-docked DevTools should continue to span every content row",
  );
  assert(
    rows[4].every((area) => area === "devtools-bottom-splitter"),
    "the bottom DevTools splitter should still span the full grid width",
  );
  assert(
    rows[5].every((area) => area === "devtools-bottom"),
    "bottom-docked DevTools should still span the full grid width",
  );
}

function testRdmAndContentRowSizingRemainIntact(): void {
  const value = getBrowserContainerRule().style.getPropertyValue(
    "grid-template-rows",
  );

  assert(
    value.includes("var(--rdm-toolbar-height, 0)"),
    "Responsive Design Mode should retain its collapsible toolbar row",
  );
  assert(
    value.includes("minmax(var(--content-area-min-size), 1fr)"),
    "the browser stack should retain the flexible content row",
  );
}

function testPlacementEnableDisableAndHandoff(): void {
  const doc = document.implementation.createHTMLDocument();
  const selector = "#floorp-searchbartop";
  const releaseFirst = acquireTopFindbarPlacement(doc);
  const style = doc.querySelector(selector);
  assert(style && style.parentNode === doc.head, "the style is in this head");
  assertEquals(style.textContent, movePageInsideSearchbarCSS, "findbar rules");

  const releaseSecond = acquireTopFindbarPlacement(doc);
  assertEquals(doc.querySelectorAll(selector).length, 1, "one shared style");
  releaseFirst();
  releaseFirst();
  assert(
    doc.querySelector(selector) === style,
    "the new owner keeps its style",
  );
  releaseSecond();
  assert(!doc.querySelector(selector), "the last release restores the layout");

  const releaseThird = acquireTopFindbarPlacement(doc);
  const replacement = doc.querySelector(selector);
  assert(
    replacement && replacement !== style,
    "re-enable installs a new style",
  );
  releaseSecond();
  assert(doc.querySelector(selector) === replacement, "stale release is inert");
  releaseThird();
  assert(!doc.querySelector(selector), "re-enabled placement cleans up");
}

function testReactivePlacementSetting(): void {
  const doc = document.implementation.createHTMLDocument();
  const [enabled, setEnabled] = createSignal(false);
  const dispose = createRoot((dispose) => {
    followFindbarPlacementSetting(doc, enabled);
    return dispose;
  });
  const style = () => doc.getElementById("floorp-searchbartop");
  try {
    assert(!style(), "initially disabled");
    setEnabled(true);
    assert(style(), "setting enables placement");
    setEnabled(false);
    assert(!style(), "setting disables placement");
    setEnabled(true);
    assert(style(), "setting re-enables placement");
  } finally {
    dispose();
  }
  assert(!style(), "disposing the setting observer releases its style");
}

function testDisposeDuringSubscription(): void {
  const doc = document.implementation.createHTMLDocument();
  const callbacks: FindbarPlacementListener[] = [];
  let releases = 0;
  const dispose = createRoot((stop) => {
    followFindbarPlacementSetting(doc, () => true, (notify) => {
      callbacks.push(notify);
      notify("top");
      stop();
      return () => {
        releases++;
        notify("top");
      };
    });
    return stop;
  });
  try {
    assertEquals(
      releases,
      1,
      "late subscription handle is released immediately",
    );
    callbacks[0]("top");
    assert(!doc.getElementById("floorp-searchbartop"), "no retired placement");
  } finally {
    dispose();
  }
  assertEquals(releases, 1, "a second stop cannot release the same handle");
}

function testHostedPlacementAndUserSetting(): void {
  const doc = document.implementation.createHTMLDocument();
  const [enabled, setEnabled] = createSignal(true);
  const subscribers = new Set<FindbarPlacementListener>();
  const dispose = createRoot((dispose) => {
    followFindbarPlacementSetting(doc, enabled, (listen) => {
      subscribers.add(listen);
      listen(null);
      return () => {
        subscribers.delete(listen);
      };
    });
    return dispose;
  });
  const style = () => doc.getElementById("floorp-searchbartop");
  const publish: FindbarPlacementListener = (value) => {
    for (const listener of subscribers) listener(value);
  };
  try {
    assert(!style(), "hosted mode reserves the window before installation");
    publish("top");
    assert(style(), "top is applied when requested by the user");
    setEnabled(false);
    assert(!style(), "top respects the existing user setting");
    setEnabled(true);
    assert(style(), "changing the setting takes effect without an update");
    publish("browser-default");
    assert(!style(), "the package can select the browser's layout");
    publish("top");
    assert(style(), "restoring the package restores the top layout");
    publish(null);
    assert(!style(), "disabling the host feature restores the browser layout");
    assert(enabled(), "the user setting survives the full lifecycle");
  } finally {
    dispose();
  }
  assertEquals(subscribers.size, 0, "disposing the window unsubscribes once");
}

function testObserverFailurePreservesLaterStyles(): void {
  const doc = document.implementation.createHTMLDocument();
  const [inside, setInside] = createSignal(true);
  let stale: FindbarPlacementListener | undefined;
  const dispose = createRoot((dispose) => {
    followFindbarPlacementSetting(doc, () => true, (listener) => {
      stale = listener;
      listener("top");
      throw new Error("injected findbar subscription failure");
    });
    // The next placement starts in the same Solid root as in StyleManager.
    followMultirowNewtabSetting(doc, () => true, inside);
    return dispose;
  });
  try {
    assert(stale, "attempted hosted subscription");
    assert(!doc.getElementById("floorp-searchbartop"), "no partial policy");
    assert(
      doc.getElementById("floorp-newtabbuttoninmultirowtabbbar"),
      "later style installed",
    );
    stale(null);
    stale("top");
    setInside(false);
    assert(
      !doc.getElementById("floorp-searchbartop"),
      "failed listener fenced",
    );
    assert(
      doc.getElementById("floorp-newtabbuttonatendofmultirowtabbar"),
      "later style reactive",
    );
  } finally {
    dispose();
  }
  assert(!doc.head.querySelector("style"), "later style released");
}

function testObserverDiscoveryFailure(): void {
  const doc = document.implementation.createHTMLDocument();
  // Fail the first access in default observer discovery without replacing
  // ChromeUtils or disturbing any live browser window.
  let attempted = false;
  Object.defineProperty(doc, "defaultView", {
    get() {
      attempted = true;
      throw new Error("injected observer lookup failure");
    },
  });
  const dispose = createRoot((dispose) => {
    followFindbarPlacementSetting(doc, () => true);
    return dispose;
  });
  try {
    assert(attempted, "default observer lookup attempted");
    assert(
      !doc.getElementById("floorp-searchbartop"),
      "a failed lookup cannot activate legacy placement",
    );
  } finally {
    dispose();
  }
}

function testPlacementPreservesForeignNodes(): void {
  const doc = document.implementation.createHTMLDocument();
  const release = acquireTopFindbarPlacement(doc);
  const style = doc.getElementById("floorp-searchbartop");
  assert(style, "initial owner installed its style");
  const foreign = doc.createElement("style");
  foreign.id = style.id;
  foreign.textContent = "body { color: red; }";
  style.replaceWith(foreign);
  release();

  const releaseWithConflict = acquireTopFindbarPlacement(doc);
  assertEquals(
    doc.querySelectorAll("#floorp-searchbartop").length,
    1,
    "unique ID",
  );
  releaseWithConflict();
  assert(doc.getElementById(foreign.id) === foreign, "foreign style survives");
  assertEquals(
    foreign.textContent,
    "body { color: red; }",
    "foreign rules survive",
  );
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "findbar precedes browser content in the Firefox 156 grid",
      fn: testFindbarPrecedesBrowserContent,
    },
    {
      name: "DevTools grid areas remain intact",
      fn: testDevToolsAreasRemainIntact,
    },
    {
      name: "RDM and browser content retain their row sizing",
      fn: testRdmAndContentRowSizingRemainIntact,
    },
    {
      name: "changing the window setting applies and releases placement",
      fn: testReactivePlacementSetting,
    },
    {
      name: "hosted placement honors package updates and the user setting",
      fn: testHostedPlacementAndUserSetting,
    },
    {
      name: "disposal during subscribe cannot leave a hosted findbar placement",
      fn: testDisposeDuringSubscription,
    },
    {
      name: "failed findbar subscription keeps later styles reactive",
      fn: testObserverFailurePreservesLaterStyles,
    },
    {
      name: "unavailable observer lookup keeps findbar placement inactive",
      fn: testObserverDiscoveryFailure,
    },
    {
      name: "top findbar enable, disable and ownership handoff",
      fn: testPlacementEnableDisableAndHandoff,
    },
    {
      name: "top findbar releases only the style it installed",
      fn: testPlacementPreservesForeignNodes,
    },
  ];

  await runTests("movePageInsideSearchbar.test.ts", tests);
}
