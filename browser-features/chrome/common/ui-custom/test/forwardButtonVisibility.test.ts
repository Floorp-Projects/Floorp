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
import { GECKO_152_VAR_ALIASES_CSS } from "../../designs/utils/gecko-152-var-aliases.css.ts";
import { followChromeExtrasCSS } from "../styles/forward-button-visibility.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const LEGACY_FORWARD_PREF = "userChrome.autohide.forward_button";
const vendorForwardCSS =
  `@media -moz-pref("${LEGACY_FORWARD_PREF}") { ${CHROME_EXTRAS_CSS.autohideForwardButton} }`;

async function withLegacyPref(value: boolean, run: () => void | Promise<void>) {
  const prefs = Services.prefs;
  const hadUserValue = prefs.prefHasUserValue(LEGACY_FORWARD_PREF);
  const previous = prefs.getBoolPref(LEGACY_FORWARD_PREF, false);
  try {
    prefs.setBoolPref(LEGACY_FORWARD_PREF, value);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve())
    );
    await run();
  } finally {
    if (hadUserValue) prefs.setBoolPref(LEGACY_FORWARD_PREF, previous);
    else prefs.clearUserPref(LEGACY_FORWARD_PREF);
  }
}

function forwardFixture() {
  const frame = document.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "iframe",
  );
  assert(frame instanceof HTMLIFrameElement, "HTML iframe");
  document.documentElement.append(frame);
  const doc = frame.contentDocument;
  assert(doc?.body && doc.defaultView, "isolated toolbar document");
  const win = doc.defaultView;
  const native = doc.createElement("style");
  native.textContent = `
    ${GECKO_152_VAR_ALIASES_CSS}
    :root { --toolbarbutton-opacity-disabled: .45; --toolbarbutton-padding-outer: 2px; --toolbarbutton-padding-inner: 2px; }
    :root:not([customizing]) #forward-button[disabled="true"] { opacity: var(--toolbarbutton-opacity-disabled); }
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
        hidden
          ? "0"
          : disabled && !doc.documentElement.hasAttribute("customizing")
          ? "0.45"
          : "1",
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
      assertEquals(
        button.disabled,
        disabled,
        "Gecko still owns command availability",
      );
      return { left: computed.marginLeft, right: computed.marginRight };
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
  fixture.vendor.textContent = vendorForwardCSS;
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
    fixture.doc.documentElement.toggleAttribute("customizing", true);
    fixture.check(false);
    fixture.doc.documentElement.toggleAttribute("customizing", false);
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

async function testDivergentLegacyPref() {
  const probeId = "floorp-test-forward-button";
  const retarget = (css: string) =>
    css.replaceAll("#forward-button", "#" + probeId);
  const base = buildChromeExtrasCSS(CHROME_EXTRAS_DEFAULTS, "lepton");
  for (const legacy of [true, false]) {
    await withLegacyPref(legacy, () => {
      // Exercise chrome-only media queries in the browser document. Retarget
      // only the ID so the real toolbar and its own theme do not participate.
      const html = "http://www.w3.org/1999/xhtml";
      const fixture = document.createElementNS(html, "div");
      fixture.dir = "rtl";
      fixture.style.cssText =
        "position:fixed;left:-10000px;top:0;--toolbarbutton-opacity-disabled:.45;--uc-toolbarbutton-hide-size:-24px";
      const vendor = document.createElementNS(html, "style");
      vendor.textContent = retarget(
        "#forward-button { margin-left:13px; margin-right:17px; opacity:var(--toolbarbutton-opacity-disabled); }\n" +
          vendorForwardCSS,
      );
      const style = document.createElementNS(html, "style");
      fixture.append(vendor, style);
      document.documentElement.append(fixture);
      const render = (css: string) => {
        assert(
          css.startsWith(base),
          "existing Lepton chrome extras are preserved",
        );
        // The other controls already have their stylesheet in the browser.
        // Apply only the hosted Forward contribution to this probe.
        style.textContent = retarget(css.slice(base.length));
      };
      const inspect = () => {
        const button = document.createElementNS(html, "button");
        button.id = probeId;
        button.setAttribute("disabled", "true");
        fixture.append(button);
        try {
          const computed = getComputedStyle(button);
          assert(computed, "attached chrome Forward fixture");
          return {
            opacity: computed.opacity,
            left: computed.marginLeft,
            right: computed.marginRight,
          };
        } finally {
          button.remove();
        }
      };
      let publish:
        | ((value: ForwardButtonVisibility | null) => void)
        | undefined;
      let dispose: (() => void) | undefined;
      try {
        assertEquals(
          inspect().opacity,
          legacy ? "0" : "0.45",
          "real chrome media query follows the compatibility pref before hosting",
        );
        dispose = createRoot((dispose) => {
          followChromeExtrasCSS(
            null,
            () => CHROME_EXTRAS_DEFAULTS,
            () => "lepton",
            render,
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
        assert(publish, "hosted window subscribed");
        for (
          const policy of [
            null,
            "user-setting",
            "browser-default",
            null,
          ] as const
        ) {
          publish(policy);
          const result = inspect();
          assertEquals(
            result.opacity,
            "0.45",
            `hosted Forward visible with legacy=${legacy}, policy=${policy}`,
          );
          assertEquals(
            result.left,
            legacy ? "0px" : "13px",
            "physical correction only while the vendor pref is active",
          );
          assertEquals(
            result.right,
            "17px",
            "independent RTL start margin survives",
          );
          assertEquals(
            Services.prefs.getBoolPref(LEGACY_FORWARD_PREF),
            legacy,
            "package keeps the pref",
          );
        }
      } finally {
        dispose?.();
        fixture.remove();
      }
    });
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("forwardButtonVisibility.test.ts", [
    {
      name:
        "hosted Forward visibility follows updates, settings and theme changes",
      fn: () => withLegacyPref(true, testHostedVisibility),
    },
    {
      name: "built-in Forward visibility keeps the user setting",
      fn: testBuiltInVisibility,
    },
    {
      name:
        "hosted Forward visibility honors the setting with a divergent Lepton pref and RTL margins",
      fn: testDivergentLegacyPref,
    },
  ]);
}
