// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot, createSignal } from "solid-js";
import type { MultirowNewtabPlacement } from "../../../../modules/modules/feature-host/MultirowNewtabPlacement.sys.mts";
import { followMultirowNewtabSetting } from "../styles/multirow-newtab-placement.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const INSIDE = "floorp-newtabbuttoninmultirowtabbbar";
const END = "floorp-newtabbuttonatendofmultirowtabbar";

function checkStyles(doc: Document, selected: string | null) {
  const styles = Array.from(
    doc.querySelectorAll(`style#${INSIDE},style#${END}`),
  );
  assertEquals(styles.length, selected ? 1 : 0, "number of placement sheets");
  if (!selected) return;
  const style = styles[0];
  assertEquals(style.id, selected, "placement sheet");
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(style.textContent ?? "");
  const rules = Array.from(sheet.cssRules) as CSSStyleRule[];
  for (
    const [selector, display] of [
      ["#new-tab-button", selected === END ? "flex" : "none"],
      ["#tabs-newtab-button", selected === INSIDE ? "inherit" : "none"],
    ]
  ) {
    const rule = rules.find((rule) => rule.selectorText === selector);
    assert(rule, `placement rule for ${selector}`);
    assertEquals(rule.style.display, display, "one button is displayed");
    assertEquals(
      rule.style.getPropertyPriority("display"),
      "important",
      "toolbar override",
    );
  }
}

function testHostedPlacement() {
  const doc = document.implementation.createHTMLDocument();
  const [inside, setInside] = createSignal(true);
  const [multirow, setMultirow] = createSignal(true);
  let publish: ((value: MultirowNewtabPlacement | null) => void) | undefined;
  const dispose = createRoot((dispose) => {
    followMultirowNewtabSetting(doc, multirow, inside, (listener) => {
      publish = listener;
      listener(null);
      return () => {
        publish = undefined;
      };
    });
    return dispose;
  });
  try {
    assert(publish, "placement observer attached");
    checkStyles(doc, null);
    publish("user-setting");
    checkStyles(doc, INSIDE);
    setInside(false);
    checkStyles(doc, END);
    setInside(true);
    publish("strip-end");
    checkStyles(doc, END);
    assert(inside(), "package keeps the user's preference");
    setMultirow(false);
    checkStyles(doc, null);
    setMultirow(true);
    checkStyles(doc, END);
    publish("user-setting");
    checkStyles(doc, INSIDE);
    publish(null);
    checkStyles(doc, null);
    publish("user-setting");
  } finally {
    dispose();
  }
  checkStyles(doc, null);
  assert(!publish, "window disposal removes the package observer");
}

function testBuiltInPlacement() {
  const doc = document.implementation.createHTMLDocument();
  const [multirow, setMultirow] = createSignal(false);
  const [inside, setInside] = createSignal(false);
  const dispose = createRoot((dispose) => {
    followMultirowNewtabSetting(doc, multirow, inside);
    return dispose;
  });
  try {
    checkStyles(doc, null);
    setMultirow(true);
    checkStyles(doc, END);
    setInside(true);
    checkStyles(doc, INSIDE);
    setMultirow(false);
    checkStyles(doc, null);
  } finally {
    dispose();
  }
}

function testFailedSubscription() {
  const doc = document.implementation.createHTMLDocument();
  const [inside, setInside] = createSignal(true);
  let stale: ((value: MultirowNewtabPlacement | null) => void) | undefined;
  const dispose = createRoot((dispose) => {
    followMultirowNewtabSetting(doc, () => true, inside, (listener) => {
      stale = listener;
      listener(null);
      throw new Error("injected multirow subscription failure");
    });
    return dispose;
  });
  try {
    assert(stale, "attempted hosted subscription");
    checkStyles(doc, null);
    setInside(false);
    stale("strip-end");
    checkStyles(doc, null);
  } finally {
    dispose();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("multirowNewtabPlacement.test.ts", [
    {
      name: "hosted placement follows update, rollback, disable and tab layout",
      fn: testHostedPlacement,
    },
    {
      name: "failed multirow subscription leaves both placements inactive",
      fn: testFailedSubscription,
    },
    {
      name:
        "built-in placement tracks the multirow layout and the user's setting",
      fn: testBuiltInPlacement,
    },
  ]);
}
