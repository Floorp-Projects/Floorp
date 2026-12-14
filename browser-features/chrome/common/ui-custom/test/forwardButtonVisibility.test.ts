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
import { followChromeExtrasCSS } from "../styles/navigation-button-visibility.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const LEGACY_FORWARD_PREF = "userChrome.autohide.forward_button";
const vendorForwardCSS =
  `@media -moz-pref("${LEGACY_FORWARD_PREF}") { ${CHROME_EXTRAS_CSS.autohideForwardButton} }`;

async function withLegacyPref(
  value: boolean,
  run: () => void | Promise<void>,
  pref = LEGACY_FORWARD_PREF,
) {
  const prefs = Services.prefs;
  const hadUserValue = prefs.prefHasUserValue(pref);
  const previous = prefs.getBoolPref(pref, false);
  try {
    prefs.setBoolPref(pref, value);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve())
    );
    await run();
  } finally {
    if (hadUserValue) prefs.setBoolPref(pref, previous);
    else prefs.clearUserPref(pref);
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
    :root:not([customizing]) :is(#back-button, #forward-button)[disabled="true"] { opacity: var(--toolbarbutton-opacity-disabled); }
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
    buttonId = "forward-button",
  ) => {
    const button = doc.createElement("button");
    button.id = buttonId;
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
        `${buttonId} opacity`,
      );
      assertEquals(
        computed.pointerEvents,
        hidden ? "none" : "auto",
        `${buttonId} pointer events`,
      );
      assertEquals(
        parseFloat(computed.marginLeft) < 0,
        hidden,
        `${buttonId} occupies toolbar space`,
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

function testIndependentBackVisibility() {
  const fixture = forwardFixture();
  const [hideBack, setHideBack] = createSignal(true);
  type Policy = "user-setting" | "browser-default" | null;
  const listeners = new Map<string, (policy: Policy) => void>();
  const subscribe = (id: string) => (listener: (policy: Policy) => void) => {
    listeners.set(id, listener);
    listener(id === "forward" ? "user-setting" : "browser-default");
    return () => listeners.delete(id);
  };
  const dispose = createRoot((dispose) => {
    followChromeExtrasCSS(
      null,
      () => ({
        ...CHROME_EXTRAS_DEFAULTS,
        autohideForwardButton: true,
        autohideBackButton: hideBack(),
      }),
      () => "proton",
      fixture.render,
      subscribe("forward"),
      subscribe("back"),
    );
    return dispose;
  });
  const checkBack = (hidden: boolean, disabled = true) =>
    fixture.check(hidden, disabled, false, "back-button");
  try {
    checkBack(false);
    fixture.check(true);
    const back = listeners.get("back");
    const forward = listeners.get("forward");
    assert(back && forward, "both policies have a window subscription");
    back("user-setting");
    checkBack(true);
    checkBack(false, false);
    forward("browser-default");
    checkBack(true);
    fixture.check(false);
    back("browser-default");
    checkBack(false);
    fixture.check(false);
    back("user-setting");
    fixture.doc.documentElement.toggleAttribute("customizing", true);
    checkBack(false);
    fixture.doc.documentElement.toggleAttribute("customizing", false);
    setHideBack(false);
    checkBack(false);
    setHideBack(true);
    checkBack(true);
    back(null);
    checkBack(false);
    forward("user-setting");
    fixture.check(true);
    checkBack(false);
  } finally {
    dispose();
    fixture.frame.remove();
  }
  assertEquals(listeners.size, 0, "closing releases both subscriptions");
}

function testFailedSubscription(broken: "forward" | "back") {
  const fixture = forwardFixture();
  const [hidden, setHidden] = createSignal(true);
  const listeners = new Map<
    string,
    (value: ForwardButtonVisibility | null) => void
  >();
  const subscribe =
    (direction: string) =>
    (listener: (value: ForwardButtonVisibility | null) => void) => {
      listeners.set(direction, listener);
      listener("user-setting");
      if (direction === broken) {
        throw new Error("injected navigation subscription failure");
      }
      return () => listeners.delete(direction);
    };
  let dispose: (() => void) | undefined;
  try {
    dispose = createRoot((dispose) => {
      followChromeExtrasCSS(
        null,
        () => ({
          ...CHROME_EXTRAS_DEFAULTS,
          autohideForwardButton: true,
          autohideBackButton: true,
          hiddenSidebarHeader: hidden(),
        }),
        () => "proton",
        fixture.render,
        subscribe("forward"),
        subscribe("back"),
      );
      return dispose;
    });
    const failed = listeners.get(broken);
    const healthy = listeners.get(broken === "forward" ? "back" : "forward");
    assert(failed && healthy, "both subscriptions attempted");
    fixture.check(broken !== "forward");
    fixture.check(broken !== "back", true, false, "back-button");
    assert(
      fixture.extras.textContent?.includes(
        CHROME_EXTRAS_CSS.hiddenSidebarHeader,
      ),
      "sidebar setting retained",
    );
    healthy(null);
    failed(null);
    failed("user-setting");
    setHidden(false);
    fixture.check(false);
    fixture.check(false, true, false, "back-button");
    assert(
      !fixture.extras.textContent?.includes(
        CHROME_EXTRAS_CSS.hiddenSidebarHeader,
      ),
      "sidebar setting remains reactive",
    );
  } finally {
    dispose?.();
    fixture.frame.remove();
  }
  assertEquals(listeners.size, 1, "the healthy observer unsubscribes");
  assert(
    listeners.has(broken),
    "only the failed observer retained its callback",
  );
}

async function testDivergentLegacyPref(direction: "back" | "forward") {
  const preference = `userChrome.autohide.${direction}_button`;
  const button = `#${direction}-button`;
  const probeId = `floorp-test-${direction}-button`;
  const vendorRule = direction === "back"
    ? CHROME_EXTRAS_CSS.autohideBackButton
    : CHROME_EXTRAS_CSS.autohideForwardButton;
  const retarget = (css: string) => css.replaceAll(button, "#" + probeId);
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
        `${button} { margin-left:13px; margin-right:17px; opacity:var(--toolbarbutton-opacity-disabled); }\n` +
          `@media -moz-pref("${preference}") { ${vendorRule} }`,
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
        // Apply only the hosted navigation contribution to this probe.
        style.textContent = retarget(css.slice(base.length));
      };
      const inspect = () => {
        const button = document.createElementNS(html, "button");
        button.id = probeId;
        button.setAttribute("disabled", "true");
        fixture.append(button);
        try {
          const computed = getComputedStyle(button);
          assert(computed, "attached chrome button fixture");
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
          const subscribe = (
            listener: (value: ForwardButtonVisibility | null) => void,
          ) => {
            publish = listener;
            listener(null);
            return () => {
              publish = undefined;
            };
          };
          followChromeExtrasCSS(
            null,
            () => CHROME_EXTRAS_DEFAULTS,
            () => "lepton",
            render,
            direction === "forward" ? subscribe : undefined,
            direction === "back" ? subscribe : undefined,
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
            `hosted ${direction} visible with legacy=${legacy}, policy=${policy}`,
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
            Services.prefs.getBoolPref(preference),
            legacy,
            "package keeps the pref",
          );
        }
      } finally {
        dispose?.();
        fixture.remove();
      }
    }, preference);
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
        "hosted Back visibility follows its own policy and preserves Forward",
      fn: testIndependentBackVisibility,
    },
    {
      name: "failed Forward subscription preserves Back and sidebar settings",
      fn: () => testFailedSubscription("forward"),
    },
    {
      name: "failed Back subscription preserves Forward and sidebar settings",
      fn: () => testFailedSubscription("back"),
    },
    {
      name:
        "hosted Forward visibility honors the setting with a divergent Lepton pref and RTL margins",
      fn: () => testDivergentLegacyPref("forward"),
    },
    {
      name:
        "hosted Back visibility honors the setting with a divergent Lepton pref and RTL margins",
      fn: () => testDivergentLegacyPref("back"),
    },
  ]);
}
