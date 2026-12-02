// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot, createSignal } from "solid-js";
import type { ForwardButtonVisibility } from "../../../../modules/modules/feature-host/ForwardButtonVisibility.sys.mts";
import {
  buildChromeExtrasCSS,
  CHROME_EXTRAS_CSS,
  CHROME_EXTRAS_DEFAULTS,
  CHROME_EXTRAS_STYLE_ID,
} from "../../designs/chrome-extras.ts";
import { followChromeExtrasCSS } from "../styles/forward-button-visibility.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

function forwardFixture() {
  const frame = document.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "iframe",
  );
  assert(frame instanceof HTMLIFrameElement, "HTML iframe");
  document.documentElement.appendChild(frame);
  const doc = frame.contentDocument;
  assert(doc?.body && doc.defaultView, "isolated toolbar document");
  const win = doc.defaultView;
  const native = doc.createElement("style");
  native.textContent = `
    :root { --toolbarbutton-opacity-disabled: .45; --toolbarbutton-padding-outer: 2px; --toolbarbutton-padding-inner: 2px; }
    #forward-button[disabled="true"] { opacity: var(--toolbarbutton-opacity-disabled); }
  `;
  const vendor = doc.createElement("style");
  const extras = doc.createElement("style");
  extras.id = CHROME_EXTRAS_STYLE_ID;
  doc.head.append(native, vendor, extras);
  const render = (css: string) => {
    extras.textContent = css;
  };
  const check = (
    hidden: boolean,
    disabled = true,
    removedFromLayout = false,
  ) => {
    const button = doc.createElement("button");
    button.id = "forward-button";
    if (disabled) button.setAttribute("disabled", "true");
    doc.body.appendChild(button);
    try {
      const computed = win.getComputedStyle(button);
      assert(computed, "attached Forward button has computed style");
      assertEquals(
        computed.display === "none",
        removedFromLayout,
        "independent toolbar visibility",
      );
      assertEquals(
        computed.opacity,
        hidden ? "0" : disabled ? "0.45" : "1",
        "Forward opacity",
      );
      assertEquals(
        computed.pointerEvents,
        hidden ? "none" : "auto",
        "Forward pointer events",
      );
      assertEquals(
        parseFloat(computed.marginLeft) < 0,
        hidden,
        "Forward occupies toolbar space",
      );
      assertEquals(
        doc.querySelectorAll(`#${CHROME_EXTRAS_STYLE_ID}`).length,
        1,
        "one chrome-extras sheet",
      );
    } finally {
      button.remove();
    }
  };
  return { frame, doc, vendor, extras, native, render, check };
}

function testHostedVisibility() {
  const fixture = forwardFixture();
  const [enabled, setEnabled] = createSignal(true);
  const [design, setDesign] = createSignal("lepton");
  const settings = () => ({
    ...CHROME_EXTRAS_DEFAULTS,
    autohideForwardButton: enabled(),
    autohideBackButton: true,
  });
  // This is the Forward rule also present in Lepton's pref-gated vendor sheet.
  fixture.vendor.textContent = CHROME_EXTRAS_CSS.autohideForwardButton;
  let publish: ((policy: ForwardButtonVisibility | null) => void) | undefined;
  const dispose = createRoot((dispose) => {
    followChromeExtrasCSS(
      null,
      settings,
      design,
      fixture.render,
      (listener) => {
        publish = listener;
        listener(null);
        return () => {
          publish = undefined;
        };
      },
    );
    return dispose;
  });
  try {
    assert(publish, "normal window subscribed");
    fixture.check(false);
    publish("user-setting");
    fixture.check(true);
    fixture.check(false, false);
    fixture.doc.documentElement.setAttribute("customizing", "true");
    fixture.check(false);
    fixture.doc.documentElement.removeAttribute("customizing");
    publish("browser-default");
    for (const family of ["lepton", "photon", "protonfix"]) {
      setDesign(family);
      fixture.check(false);
      assert(
        fixture.extras.textContent?.includes(
          CHROME_EXTRAS_CSS.autohideBackButton,
        ),
        "Back rule retained",
      );
    }
    assert(enabled(), "update preserves the design setting");
    fixture.native.sheet?.insertRule(
      "#forward-button, #back-button { display: none; }",
    );
    fixture.check(false, true, true);
    fixture.native.sheet?.deleteRule(0);
    // Outside the Lepton family, the normal chrome-extras sheet is sufficient.
    fixture.vendor.textContent = "";
    setDesign("proton");
    fixture.check(false);
    assertEquals(
      fixture.extras.textContent,
      buildChromeExtrasCSS(
        { ...settings(), autohideForwardButton: false },
        "proton",
      ),
      "all other chrome extras preserved",
    );
    publish("user-setting");
    fixture.check(true);
    setEnabled(false);
    fixture.check(false);
    setEnabled(true);
    publish(null);
    fixture.check(false);
    publish("user-setting");
    fixture.check(true);
  } finally {
    dispose();
    fixture.frame.remove();
  }
  assert(!publish, "disposed window unsubscribed");
}

function testBuiltInVisibility() {
  const fixture = forwardFixture();
  const [enabled, setEnabled] = createSignal(false);
  const settings = () => ({
    ...CHROME_EXTRAS_DEFAULTS,
    autohideForwardButton: enabled(),
  });
  const dispose = createRoot((dispose) => {
    followChromeExtrasCSS(null, settings, () => "fluerial", fixture.render);
    return dispose;
  });
  try {
    fixture.check(false);
    setEnabled(true);
    fixture.check(true);
    assertEquals(
      fixture.extras.textContent,
      buildChromeExtrasCSS(settings(), "fluerial"),
      "built-in output matches current chrome extras",
    );
    setEnabled(false);
    fixture.check(false);
  } finally {
    dispose();
    fixture.frame.remove();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("forwardButtonVisibility.test.ts", [
    {
      name:
        "hosted Forward visibility follows updates, settings and theme changes",
      fn: testHostedVisibility,
    },
    {
      name: "built-in Forward visibility keeps the user setting",
      fn: testBuiltInVisibility,
    },
  ]);
}
