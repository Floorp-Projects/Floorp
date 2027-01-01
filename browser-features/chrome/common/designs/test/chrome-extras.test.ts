// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
//
// Chrome extras — the 31 UI toggles, most of which used to be Lepton-specific.
//
// They used to be stored as `userChrome.*` bool prefs and implemented inside the
// vendored Lepton stylesheet, so they only existed for the Lepton-family
// designs. They now live in `uiCustomization.chromeExtras` and are injected as a
// design-agnostic stylesheet. See `designs/chrome-extras.ts`.
//
// These tests pin the two invariants that make that move safe:
//   1. the CSS carries no Lepton pref gate and every `--uc-*` token it
//      references is defined by the scaffold;
//   2. the migration from the old prefs fills in every key, so an upgrading
//      profile keeps the user's choices.

import {
  buildChromeExtrasCSS,
  CHROME_EXTRAS_CSS,
  CHROME_EXTRAS_DEFAULTS,
  CHROME_EXTRAS_KEYS,
  CHROME_EXTRAS_SCAFFOLD_CSS,
  CHROME_EXTRAS_SIDEBAR_VARIANTS,
  CHROME_EXTRAS_STYLE_ID,
} from "../chrome-extras.ts";
import {
  config,
  deepMerge,
  getChromeExtrasSettings,
  setConfig,
  updateChromeExtrasSetting,
} from "../configs.ts";
import {
  getOldChromeExtrasConfig,
  LEGACY_ALIASES,
  LEGACY_CHROME_EXTRAS_PREFS,
  syncLegacyChromeExtrasPrefs,
} from "../utils/old-config-migrator.ts";
import { GECKO_152_RENAMED_VARS } from "../utils/gecko-152-var-aliases.css.ts";
import { StyleManager } from "#features-chrome/common/ui-custom/styles/style-manager.ts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";
import { zFloorpDesignConfigs } from "../type.ts";
import { isRight } from "fp-ts/Either";
import { createRoot } from "solid-js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toggles(patch: Partial<Record<string, boolean>>) {
  return { ...CHROME_EXTRAS_DEFAULTS, ...patch };
}

function cssFor(
  patch: Partial<Record<string, boolean>>,
  design = "lepton",
): string {
  return buildChromeExtrasCSS(toggles(patch), design);
}

/** Drop `/* ... *\/` comments so assertions look at rules, not at the
 *  provenance notes every generated file carries. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Use Gecko's style engine without changing the live tab strip or its styles. */
function withTabIndicatorFixture(
  fn: (tabs: HTMLElement, style: HTMLElement) => void,
): void {
  const host = document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  host.style.cssText = "position: fixed; inset: -10000px auto auto -10000px";
  const shadow = host.attachShadow({ mode: "closed" });
  const tabs = document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  tabs.id = "tabbrowser-tabs";
  tabs.style.fontWeight = "400";
  const mainWindow = document.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "div",
  );
  mainWindow.id = "main-window";
  mainWindow.appendChild(tabs);
  const baseStyle = document.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "style",
  );
  // Lepton's !important audio rule is more specific than a plain class rule.
  // Keep it here to exercise the cascade that the hiding sheet must override.
  baseStyle.textContent = `
    .tab-audio-button:not([sharing], [crashed]):is([soundplaying], [muted], [activemedia-blocked]) {
      display: flex !important;
    }
  `;
  const style = document.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "style",
  );
  shadow.append(baseStyle, style, mainWindow);
  document.documentElement.appendChild(host);
  try {
    fn(tabs, style);
  } finally {
    host.remove();
  }
}

function tabIndicator(
  tabs: HTMLElement,
  className: string,
  attributes: readonly string[] = [],
): HTMLSpanElement {
  const indicator = document.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "span",
  );
  indicator.className = className;
  indicator.style.display = "block";
  for (const attribute of attributes) indicator.setAttribute(attribute, "true");
  tabs.appendChild(indicator);
  return indicator;
}

function indicatorStyle(indicator: HTMLElement): CSSStyleDeclaration {
  const style = getComputedStyle(indicator);
  assert(style !== null, "attached tab indicator must have computed styles");
  return style;
}

function testHiddenAudioPreservesCrashedAndOtherBadges(): void {
  withTabIndicatorFixture((tabs, style) => {
    const audioStates = ["soundplaying", "muted", "activemedia-blocked"];
    const audio = audioStates.flatMap((state) => [
      tabIndicator(tabs, "tab-audio-button", [state]),
      tabIndicator(tabs, "tab-icon-overlay", [state]),
    ]);
    const preserved = [
      tabIndicator(tabs, "tab-audio-button", ["pinned", "crashed", "selected"]),
      tabIndicator(tabs, "tab-icon-overlay", ["pinned", "crashed", "selected"]),
      ...audioStates.flatMap((state) => [
        tabIndicator(tabs, "tab-audio-button", ["crashed", state]),
        tabIndicator(tabs, "tab-icon-overlay", ["crashed", state]),
      ]),
      tabIndicator(tabs, "tab-icon-overlay", ["pinned"]),
      tabIndicator(tabs, "tab-icon-overlay", ["sharing"]),
      tabIndicator(tabs, "tab-sharing-icon-overlay", ["sharing"]),
      tabIndicator(tabs, "tab-icon-overlay", ["pictureinpicture"]),
      tabIndicator(tabs, "tab-note-icon"),
    ];
    const all = [...audio, ...preserved];
    const before = all.map((indicator) => indicatorStyle(indicator).display);
    assert(
      before.every((display) => display !== "none"),
      "fixtures start visible",
    );

    style.textContent = cssFor({ hiddenTabAudioIndicator: true });
    for (const indicator of audio) {
      assertEquals(
        indicatorStyle(indicator).display,
        "none",
        `${indicator.outerHTML} hides even against Lepton's audio rule`,
      );
    }
    for (const indicator of preserved) {
      assertEquals(
        indicatorStyle(indicator).display,
        before[all.indexOf(indicator)],
        `${indicator.outerHTML} survives hiding audio indicators`,
      );
    }
    style.textContent = cssFor({ hiddenTabAudioIndicator: false });
    all.forEach((indicator, index) => {
      assertEquals(
        indicatorStyle(indicator).display,
        before[index],
        "turning off hidden audio restores the original display",
      );
    });
  });
}

function testTabBadgeTogglesAreIndependentAndReversible(): void {
  withTabIndicatorFixture((tabs, style) => {
    const cases = [
      ["hiddenTabCloseButton", "tab-close-button"],
      ["hiddenTabSharingIndicator", "tab-sharing-icon-overlay"],
      ["hiddenTabNoteIcon", "tab-note-icon"],
      ["hiddenTabNoteIcon", "tab-note-icon-overlay"],
    ] as const;
    const indicators = cases.map(([, className]) =>
      tabIndicator(tabs, className)
    );
    const audio = tabIndicator(tabs, "tab-audio-button", ["soundplaying"]);
    for (const [key] of cases) {
      style.textContent = cssFor({ [key]: true });
      cases.forEach(([indicatorKey], index) => {
        assertEquals(
          indicatorStyle(indicators[index]).display,
          indicatorKey === key ? "none" : "block",
          `${key} only hides its own tab badge or button`,
        );
      });
      assertEquals(
        indicatorStyle(audio).display,
        "flex",
        "audio is preserved",
      );
      style.textContent = cssFor({});
      for (const indicator of indicators) {
        assertEquals(
          indicatorStyle(indicator).display,
          "block",
          `${key} restores its badge or button when disabled`,
        );
      }
    }
  });
}

function testTabAttentionToggleIsReversible(): void {
  withTabIndicatorFixture((tabs, style) => {
    const attention = tabIndicator(tabs, "tab-content", ["attention"]);
    const titleChanged = tabIndicator(tabs, "tab-content", ["titlechanged"]);
    const ordinary = tabIndicator(tabs, "tab-content");
    const contents = [attention, titleChanged, ordinary];
    for (const content of contents) {
      content.style.backgroundImage = "linear-gradient(red, blue)";
    }
    const label = tabIndicator(tabs, "tab-label", ["attention"]);
    const ordinaryLabel = tabIndicator(tabs, "tab-label");
    label.style.fontWeight = ordinaryLabel.style.fontWeight = "700";
    const background = indicatorStyle(ordinary).backgroundImage;
    assert(
      background !== "none",
      "fixture starts with an attention background",
    );

    style.textContent = cssFor({ hiddenTabAttentionIndicator: true });
    for (const content of [attention, titleChanged]) {
      assertEquals(
        indicatorStyle(content).backgroundImage,
        "none",
        "attention dot hides",
      );
    }
    assertEquals(
      indicatorStyle(label).fontWeight,
      "400",
      "attention title loses bold weight",
    );
    assertEquals(
      indicatorStyle(ordinary).backgroundImage,
      background,
      "ordinary background survives",
    );
    assertEquals(
      indicatorStyle(ordinaryLabel).fontWeight,
      "700",
      "ordinary title weight survives",
    );

    style.textContent = cssFor({});
    for (const content of contents) {
      assertEquals(
        indicatorStyle(content).backgroundImage,
        background,
        "attention background returns",
      );
    }
    assertEquals(
      indicatorStyle(label).fontWeight,
      "700",
      "attention title weight returns",
    );
  });
}

function testHiddenCloseButtonOverridesLeptonClippedTabs(): void {
  withTabIndicatorFixture((tabs, style) => {
    tabs.setAttribute("closebuttons", "activetab");
    const vendorStyle = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "style",
    );
    // Exact two-ID display selectors from Lepton's close_button_at_hover rule.
    // They beat a one-ID hide rule on background tabs and show it on hover.
    vendorStyle.textContent = `
      #tabbrowser-tabs[closebuttons="activetab"]
        > #pinned-tabs-container
        > .tabbrowser-tab:not([pinned])
        > .tab-stack
        > .tab-content
        > .tab-close-button:not([selected]),
      #tabbrowser-tabs[closebuttons="activetab"]
        > #tabbrowser-arrowscrollbox
        > .tabbrowser-tab:not([pinned])
        > .tab-stack
        > .tab-content
        > .tab-close-button:not([selected]) {
        display: inline-flex !important;
        display: -moz-inline-box !important;
      }
    `;
    tabs.before(vendorStyle);
    const buttons = ["tabbrowser-arrowscrollbox", "pinned-tabs-container"].map(
      (id) => {
        const container = document.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "div",
        );
        container.id = id;
        tabs.appendChild(container);
        const tab = tabIndicator(container, "tabbrowser-tab");
        const stack = tabIndicator(tab, "tab-stack");
        const content = tabIndicator(stack, "tab-content");
        return tabIndicator(content, "tab-close-button");
      },
    );
    const before = buttons.map((button) => indicatorStyle(button).display);
    assert(
      before.every((display) => display !== "none"),
      "Lepton shows background close buttons",
    );
    style.textContent = cssFor({
      clippedTabCloseButtonOnHover: true,
      hiddenTabCloseButton: true,
    });
    for (const button of buttons) {
      assertEquals(
        indicatorStyle(button).display,
        "none",
        "close button hiding wins over Lepton's two-ID rule",
      );
    }
    style.textContent = cssFor({});
    buttons.forEach((button, index) => {
      assertEquals(
        indicatorStyle(button).display,
        before[index],
        "disabling the setting restores Lepton's close button display",
      );
    });
  });
}

function testClippedCloseButtonAppearsOnHover(): void {
  withTabIndicatorFixture((tabs, style) => {
    const toolbar = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "div",
    );
    toolbar.id = "TabsToolbar";
    const mainWindow = tabs.parentElement;
    assert(mainWindow !== null, "fixture must wrap tabs in main-window");
    mainWindow.insertBefore(toolbar, tabs);
    toolbar.appendChild(tabs);
    tabs.setAttribute("closebuttons", "activetab");

    const nativeStyle = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "style",
    );
    nativeStyle.textContent = `
      #tabbrowser-tabs[closebuttons="activetab"]
        .tabbrowser-tab:not([visuallyselected])
        .tab-close-button {
        display: none !important;
      }
    `;
    toolbar.insertBefore(nativeStyle, tabs);

    const scrollbox = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "div",
    );
    scrollbox.id = "tabbrowser-arrowscrollbox";
    tabs.appendChild(scrollbox);
    const tab = tabIndicator(scrollbox, "tabbrowser-tab");
    const stack = tabIndicator(tab, "tab-stack");
    const content = tabIndicator(stack, "tab-content");
    const closeButton = tabIndicator(content, "tab-close-button");
    const pinnedTab = tabIndicator(scrollbox, "tabbrowser-tab", ["pinned"]);
    const pinnedStack = tabIndicator(pinnedTab, "tab-stack");
    const pinnedContent = tabIndicator(pinnedStack, "tab-content");
    const pinnedCloseButton = tabIndicator(pinnedContent, "tab-close-button");

    assertEquals(
      indicatorStyle(closeButton).display,
      "none",
      "the native clipped-tab rule hides background close buttons",
    );

    style.textContent = cssFor({ clippedTabCloseButtonOnHover: true });
    const restoredDisplay = indicatorStyle(closeButton).display;
    assert(
      restoredDisplay !== "none",
      "the toggle restores the close button box without immediately showing it",
    );
    assertEquals(
      indicatorStyle(closeButton).visibility,
      "collapse",
      "background close buttons stay collapsed before hover",
    );

    InspectorUtils.addPseudoClassLock(tab, ":hover");
    try {
      assertEquals(
        indicatorStyle(closeButton).visibility,
        "visible",
        "hover reveals the background close button",
      );
      assertEquals(
        indicatorStyle(closeButton).opacity,
        "1",
        "hover restores full opacity",
      );
    } finally {
      InspectorUtils.removePseudoClassLock(tab, ":hover");
    }
    assertEquals(
      indicatorStyle(closeButton).visibility,
      "collapse",
      "leaving hover collapses the button again",
    );

    tabs.setAttribute("tablist-has-focus", "");
    tab.classList.add("tablist-keyboard-focus");
    assertEquals(
      indicatorStyle(closeButton).visibility,
      "visible",
      "tab-strip keyboard focus reveals the background close button",
    );
    tabs.removeAttribute("tablist-has-focus");
    assertEquals(
      indicatorStyle(closeButton).visibility,
      "collapse",
      "the keyboard-focus class alone does not reveal the button after focus leaves",
    );
    tabs.setAttribute("tablist-has-focus", "");
    tab.classList.remove("tablist-keyboard-focus");
    assertEquals(
      indicatorStyle(closeButton).visibility,
      "collapse",
      "tab-strip focus alone does not reveal unrelated background buttons",
    );
    tabs.removeAttribute("tablist-has-focus");

    assertEquals(
      indicatorStyle(pinnedCloseButton).display,
      "none",
      "pinned tabs stay excluded",
    );

    tabs.setAttribute("orient", "vertical");
    assertEquals(
      indicatorStyle(closeButton).display,
      "none",
      "vertical tabs are excluded",
    );
    tabs.removeAttribute("orient");

    toolbar.setAttribute("multibar", "true");
    assertEquals(
      indicatorStyle(closeButton).display,
      "none",
      "multirow tabs are excluded",
    );
    toolbar.removeAttribute("multibar");

    tabs.setAttribute("movingtab", "");
    assertEquals(
      indicatorStyle(closeButton).display,
      "none",
      "dragged tabs are excluded",
    );
    tabs.removeAttribute("movingtab");
    assertEquals(
      indicatorStyle(closeButton).display,
      restoredDisplay,
      "horizontal clipped tabs restore the close button box again",
    );
  });
}

// ---------------------------------------------------------------------------
// Tests — the key set
// ---------------------------------------------------------------------------

function testKeySetIsCompleteAndUnique(): void {
  assertEquals(
    CHROME_EXTRAS_KEYS.length,
    31,
    "there are exactly 31 chrome-extras toggles",
  );
  const unique = new Set<string>(CHROME_EXTRAS_KEYS);
  assertEquals(
    unique.size,
    CHROME_EXTRAS_KEYS.length,
    "CHROME_EXTRAS_KEYS must not contain duplicates",
  );
}

/** Every key has CSS, and the CSS record has no key that is not a real toggle. */
function testEveryKeyHasCss(): void {
  for (const key of CHROME_EXTRAS_KEYS) {
    assert(
      typeof CHROME_EXTRAS_CSS[key] === "string" &&
        CHROME_EXTRAS_CSS[key].trim().length > 0,
      `${key} must have non-empty CSS`,
    );
  }
  for (const key of Object.keys(CHROME_EXTRAS_CSS)) {
    assert(
      (CHROME_EXTRAS_KEYS as readonly string[]).includes(key),
      `CHROME_EXTRAS_CSS has an unknown key: ${key}`,
    );
  }
  for (const [key, css] of Object.entries(CHROME_EXTRAS_SIDEBAR_VARIANTS)) {
    assert(css.trim().length > 0, `${key} sidebar variant must have CSS`);
  }
}

function testDefaultsAreAllOff(): void {
  for (const key of CHROME_EXTRAS_KEYS) {
    assertEquals(
      CHROME_EXTRAS_DEFAULTS[key],
      false,
      `${key} must default to false`,
    );
  }
}

function testStyleIdIsStable(): void {
  assertEquals(
    CHROME_EXTRAS_STYLE_ID,
    "floorp-chrome-extras",
    "the style element id is part of the manual debugging contract",
  );
}

// ---------------------------------------------------------------------------
// Tests — the CSS no longer depends on Lepton
// ---------------------------------------------------------------------------

/** No sheet may gate on a `userChrome.` pref — that is the Lepton dependency.
 *  Gecko's own prefs (e.g. `widget.*.native-context-menus` in
 *  hidden-disabled-menu.css) are fine and are kept as `-moz-pref()`, since
 *  Gecko no longer matches `-moz-bool-pref`. */
function testNoLeptonPrefGate(): void {
  for (
    const [key, css] of Object.entries({
      scaffold: CHROME_EXTRAS_SCAFFOLD_CSS,
      ...CHROME_EXTRAS_CSS,
      ...CHROME_EXTRAS_SIDEBAR_VARIANTS,
    })
  ) {
    const rules = stripComments(css);
    assert(
      !rules.includes('-moz-bool-pref: "userChrome.'),
      `${key} must not gate on a userChrome.* pref with -moz-bool-pref`,
    );
    assert(
      !rules.includes('-moz-pref("userChrome.'),
      `${key} must not gate on a userChrome.* pref with -moz-pref`,
    );
    assert(
      !rules.includes("-moz-bool-pref"),
      `${key} must use -moz-pref(); -moz-bool-pref never matches`,
    );
  }
}

/**
 * Every `--uc-*` token a toggle sheet relies on must be defined by chrome-extras
 * itself, or be referenced with a fallback. A dangling reference with no
 * fallback is how the autohide back/forward buttons silently broke before the
 * Gecko 152 toolbarbutton padding aliases were added.
 */
function testEveryUsedUcTokenIsDefinedOrHasFallback(): void {
  const declare = /^\s*(--[a-z0-9-]+)\s*:/gm;
  const defined = new Set<string>();
  for (const match of CHROME_EXTRAS_SCAFFOLD_CSS.matchAll(declare)) {
    defined.add(match[1]);
  }
  const sheets = new Map<string, string>([
    ["scaffold", CHROME_EXTRAS_SCAFFOLD_CSS],
    ...Object.entries(CHROME_EXTRAS_CSS),
    ...Object.entries(CHROME_EXTRAS_SIDEBAR_VARIANTS),
  ]);
  for (const css of sheets.values()) {
    for (const match of css.matchAll(declare)) {
      defined.add(match[1]);
    }
  }

  for (const [key, css] of sheets) {
    for (const match of css.matchAll(/var\((--uc-[a-z0-9-]+)(,)?/g)) {
      const token = match[1];
      if (defined.has(token) || match[2] === ",") {
        continue;
      }
      assert(
        false,
        `${key} uses ${token} with no definition and no fallback`,
      );
    }
  }
}

/**
 * The Gecko tokens the ported rules depend on, which chrome-extras must NOT try
 * to define. The legacy pre-152 alias names are checked separately below.
 */
function testExternalFirefoxTokensAreNotDefinedLocally(): void {
  const external = [
    "--animation-easing-function",
    "--toolbarbutton-padding-outer",
    "--urlbar-icon-padding",
    "--tab-min-height",
    "--tab-border-radius",
    "--urlbar-container-height",
    "--sidebar-background-color",
    "--sidebar-text-color",
  ];
  // `--toolbarbutton-padding-inner` excluded: see the assertion below.
  const declared = new Set<string>();
  for (
    const css of [
      CHROME_EXTRAS_SCAFFOLD_CSS,
      ...Object.values(CHROME_EXTRAS_CSS),
      ...Object.values(CHROME_EXTRAS_SIDEBAR_VARIANTS),
    ]
  ) {
    for (const match of css.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)) {
      declared.add(match[1]);
    }
  }
  for (const token of external) {
    // `--toolbarbutton-padding-inner` is the one deliberate exception: Lepton's
    // one-liner nav bar overrides it (6px vs Gecko's 8px) and that override is
    // ported as-is. Everything else must never be shadowed.
    assert(
      !declared.has(token),
      `${token} is a Gecko token — chrome-extras must alias it elsewhere, ` +
        "not shadow it",
    );
  }
  assert(
    CHROME_EXTRAS_CSS.tabbarOneLiner.includes("--toolbarbutton-padding-inner:"),
    "the one-liner override of --toolbarbutton-padding-inner is intentional",
  );
  // The legacy names are aliases computed once on `:root`
  // (gecko-152-var-aliases.css.ts). Declaring one on any other element changes
  // nothing Gecko reads, e.g. the one-liner's 6px button padding never applied
  // while it set `--toolbarbutton-inner-padding` on `#nav-bar`.
  for (const [legacy, renamed] of GECKO_152_RENAMED_VARS) {
    assert(
      !declared.has(legacy),
      `${legacy} is a :root alias of ${renamed}; declare ${renamed} instead`,
    );
  }
  // and the one that actually matters must still resolve to something
  const scaffoldDefinesHideSize = /--uc-toolbarbutton-hide-size:/
    .test(CHROME_EXTRAS_SCAFFOLD_CSS);
  assert(
    scaffoldDefinesHideSize,
    "the scaffold must derive --uc-toolbarbutton-hide-size from the aliased " +
      "padding tokens",
  );
}

/** The scaffold must carry the tokens the ported sidebar rules rely on. */
function testScaffoldDefinesSidebarAndToolbarbuttonTokens(): void {
  for (
    const token of [
      "--uc-sidebar-width",
      "--uc-sidebar-activate-width",
      "--uc-toolbarbutton-hide-size",
      "--uc-tabbar-height",
      "--uc-window-control-space",
    ]
  ) {
    assert(
      CHROME_EXTRAS_SCAFFOLD_CSS.includes(`${token}:`),
      `scaffold must define ${token}`,
    );
  }
}

/**
 * The three Floorp-native implementations must not lean on Lepton's layout
 * variables. They may use `--uc-*` tokens, but only ones the scaffold or the
 * sheet itself defines — that is what makes them work unchanged on every design.
 */
function testNativeImplementationsAvoidLeptonLayoutTokens(): void {
  const defined = (css: string): Set<string> => {
    const out = new Set<string>();
    for (const match of css.matchAll(/^\s*(--uc-[a-z0-9-]+)\s*:/gm)) {
      out.add(match[1]);
    }
    return out;
  };
  const scaffoldTokens = defined(CHROME_EXTRAS_SCAFFOLD_CSS);

  for (
    const key of [
      "autohideNavbar",
      "tabbarAsTitlebar",
      "tabbarOneLiner",
    ] as const
  ) {
    const css = CHROME_EXTRAS_CSS[key];
    const own = defined(css);
    for (const match of css.matchAll(/var\((--uc-[a-z0-9-]+)(,)?/g)) {
      const token = match[1];
      if (scaffoldTokens.has(token) || own.has(token) || match[2] === ",") {
        continue;
      }
      assert(
        false,
        `${key} depends on Lepton's layout variable ${token}`,
      );
    }
    // Lepton's sidebar layout tokens must not leak into the native sheets.
    assert(
      !/--uc-sidebar-[a-z-]+/.test(stripComments(css)),
      `${key} must not use Lepton's --uc-sidebar-* layout tokens`,
    );
  }
}

function testTabbarOneLinerUsesBoundedAdaptiveWidth(): void {
  const css = stripComments(CHROME_EXTRAS_CSS.tabbarOneLiner);
  assert(
    css.includes("flex-shrink: 1 !important"),
    "the one-liner urlbar must be allowed to shrink",
  );
  assert(
    css.includes("min-width: var(--urlbar-container-min-width, 275px)"),
    "the one-liner urlbar must keep Gecko's adaptive minimum width",
  );
  assert(
    css.includes("--uc-oneliner-toolbar-reserve:"),
    "the one-liner navbar must reserve space for non-overflowing controls",
  );
  assert(
    css.includes(":root[customizing]") &&
      css.includes("var(--urlbar-container-min-width, 275px) - 30px"),
    "customize mode must keep Gecko's reduced urlbar width usable",
  );
  assert(
    /max\([\s\S]*var\(--uc-navbar-width-origin\)[\s\S]*var\(--urlbar-container-min-width, 275px\)/
      .test(css),
    "the one-liner navbar width must be the larger of 40vw and its practical minimum",
  );
  assert(
    css.includes(":root:not([customizing]) #TabsToolbar") &&
      css.includes(":root:not([customizing]) #nav-bar"),
    "customize mode must release the one-liner margins because overflow is disabled",
  );
}

// ---------------------------------------------------------------------------
// Tests — assembling the stylesheet
// ---------------------------------------------------------------------------

function testBuildEmitsScaffoldEvenWithNothingEnabled(): void {
  const css = cssFor({});
  assert(
    css.includes(CHROME_EXTRAS_SCAFFOLD_CSS.trim()),
    "the scaffold is always present (it is inert until a consumer is enabled)",
  );
}

function testBuildIncludesOnlyEnabledToggles(): void {
  const css = cssFor({ hiddenTabbar: true });
  assert(
    css.includes("#TabsToolbar"),
    "an enabled toggle's rules must be present",
  );
  assert(
    !css.includes("var(--uc-sidebar-width)"),
    "a disabled toggle's rules must be absent",
  );
}

/** Lepton has three distinct sidebar layouts; merging their rules breaks
 * auto-hide because the overlap-only width overrides the collapsed width. */
function testSidebarLayoutVariants(): void {
  const expectVariant = (
    css: string,
    variant: keyof typeof CHROME_EXTRAS_SIDEBAR_VARIANTS,
    expected: boolean,
  ) => {
    assertEquals(
      css.includes(CHROME_EXTRAS_SIDEBAR_VARIANTS[variant]),
      expected,
      `${variant} should ${expected ? "be present" : "be absent"}`,
    );
  };

  const overlap = cssFor({ sidebarOverlap: true });
  expectVariant(overlap, "overlapOnly", true);
  expectVariant(overlap, "autohideOnly", false);
  expectVariant(overlap, "combined", false);

  const autohide = cssFor({ autohideSidebar: true });
  expectVariant(autohide, "autohideOnly", true);
  expectVariant(autohide, "overlapOnly", false);
  expectVariant(autohide, "combined", false);

  const combined = cssFor({ autohideSidebar: true, sidebarOverlap: true });
  assert(
    combined.includes(CHROME_EXTRAS_CSS.autohideSidebar),
    "combined layout includes the auto-hide base rules",
  );
  assert(
    combined.includes(CHROME_EXTRAS_CSS.sidebarOverlap),
    "combined layout includes the overlap base rules",
  );
  assert(
    CHROME_EXTRAS_CSS.autohideSidebar.includes(
      "min-width: var(--uc-sidebar-width)",
    ),
    "standalone auto-hide keeps the legacy collapsed sidebar width",
  );
  assert(
    !CHROME_EXTRAS_CSS.sidebarOverlap.includes(
      "min-width: var(--uc-sidebar-activate-width)",
    ),
    "overlap base rules must not force the expanded width in combined mode",
  );
  expectVariant(combined, "combined", true);
  expectVariant(combined, "overlapOnly", false);
  expectVariant(combined, "autohideOnly", false);
}

/** Gecko 152 renamed the right-sidebar marker. Each sidebar rule that checks
 * its position must accept the current marker and the older Lepton marker. */
function testRightSidebarMarkerCompatibility(): void {
  for (
    const [key, css] of Object.entries({
      overlap: CHROME_EXTRAS_CSS.sidebarOverlap,
      autohideOnly: CHROME_EXTRAS_SIDEBAR_VARIANTS.autohideOnly,
      iconBase: CHROME_EXTRAS_CSS.iconDisabled,
    })
  ) {
    assert(
      css.includes("[sidebar-positionend]"),
      `${key} must recognize Gecko's current right-sidebar marker`,
    );
    assert(
      !css.includes("#sidebar-box[positionend]"),
      `${key} must not depend on the old marker alone`,
    );
  }
}

function testCombinedSidebarPreservesPanelWidth(): void {
  const style = document.createElement("style");
  style.textContent = cssFor({
    autohideSidebar: true,
    sidebarOverlap: true,
    iconDisabled: true,
  });
  const sidebarBox = document.createXULElement("box");
  sidebarBox.id = "sidebar-box";
  sidebarBox.setAttribute("style", "width: 350px");
  const sidebar = document.createXULElement("box");
  sidebar.id = "sidebar";
  sidebarBox.appendChild(sidebar);
  const root = document.documentElement;
  const wasOverlay = root.hasAttribute("floorp-firefox-sidebar-overlay");
  const wasHover = root.hasAttribute("floorp-firefox-sidebar-hover");
  root.setAttribute("floorp-firefox-sidebar-overlay", "");
  root.setAttribute("floorp-firefox-sidebar-hover", "");
  document.head.appendChild(style);
  document.documentElement.appendChild(sidebarBox);
  try {
    const boxStyle = getComputedStyle(sidebarBox);
    const sidebarStyle = getComputedStyle(sidebar);
    assert(boxStyle !== null, "sidebar box must have computed styles");
    assert(sidebarStyle !== null, "sidebar content must have computed styles");
    const width = sidebarBox.getBoundingClientRect().width;
    assertEquals(
      boxStyle.visibility,
      "hidden",
      "hover collapse hides the panel",
    );
    assert(width > 40, "hover collapse must keep the native panel's width");
    sidebarBox.setAttribute("data-floorp-sidebar-expanded", "");
    assertEquals(
      getComputedStyle(sidebarBox)?.visibility,
      "visible",
      "hover reveals the panel",
    );
    assertEquals(
      sidebarBox.getBoundingClientRect().width,
      width,
      "hover reveal must preserve panel layout",
    );
    assert(
      sidebarStyle.minWidth !== "40px",
      "hover must not clamp the embedded document's width",
    );
  } finally {
    sidebarBox.remove();
    style.remove();
    root.toggleAttribute("floorp-firefox-sidebar-overlay", wasOverlay);
    root.toggleAttribute("floorp-firefox-sidebar-hover", wasHover);
  }
}

/** `iconMenu` only means anything while the icon rules are active. */
function testIconMenuIsSkippedWhenIconsDisabled(): void {
  const withIcons = cssFor({ iconMenu: true });
  assert(
    withIcons.includes("#usercssloader-menu"),
    "iconMenu rules apply while icons are enabled",
  );

  const withoutIcons = cssFor({ iconMenu: true, iconDisabled: true });
  assert(
    !withoutIcons.includes("#usercssloader-menu"),
    "iconMenu rules must be dropped when iconDisabled is on",
  );
}

/** The `iconDisabled` sheet was extracted from a negated Lepton pref gate. */
function testBaseIconRulesFollowIconDisabledPolarity(): void {
  const enabled = cssFor({});
  assert(
    enabled.includes(CHROME_EXTRAS_CSS.iconDisabled),
    "base icon rules must be present while iconDisabled is off",
  );

  const disabled = cssFor({ iconDisabled: true });
  assert(
    !disabled.includes(CHROME_EXTRAS_CSS.iconDisabled),
    "base icon rules must be absent while iconDisabled is on",
  );
}

function testNonLeptonIconsRequireOptIn(): void {
  for (const design of ["proton", "fluerial"]) {
    assert(
      !cssFor({}, design).includes(CHROME_EXTRAS_CSS.iconDisabled),
      `${design} must keep its original icon appearance by default`,
    );
    assert(
      cssFor({ iconMenu: true }, design).includes(
        CHROME_EXTRAS_CSS.iconDisabled,
      ),
      `${design} can opt into the ported icons`,
    );
    assert(
      !cssFor({ iconMenu: true, iconDisabled: true }, design).includes(
        CHROME_EXTRAS_CSS.iconDisabled,
      ),
      `${design} respects iconDisabled after opting in`,
    );
  }
}

/**
 * `urlViewGoButtonWhenTyping` addressed the two urlbar nodes by ID, which is how
 * Lepton (pre-152) built them. `UrlbarInput.mjs` now emits them as plain `<div>`s
 * with only a class, so the verbatim port matched nothing at all and the toggle
 * silently did nothing. Pinned here because the failure mode is invisible: the
 * sheet still parses, the toggle still flips, nothing changes on screen.
 */
function testGoButtonSelectorIsClassBased(): void {
  const css = stripComments(CHROME_EXTRAS_CSS.urlViewGoButtonWhenTyping);
  assert(
    css.includes('.urlbar-input-container[pageproxystate="invalid"]') &&
      css.includes(".urlbar-go-button"),
    "the go-button rule must target the nodes by class",
  );
  assert(
    !/#urlbar-(input-container|go-button)/.test(css),
    "Gecko 152 removed the ids from these two nodes — an id selector is a no-op",
  );
}

// ---------------------------------------------------------------------------
// Tests — config store
// ---------------------------------------------------------------------------

function testChromeExtrasDecode(): void {
  const result = zFloorpDesignConfigs.decode({
    globalConfigs: {
      faviconColor: false,
      userInterface: "fluerial",
      appliedUserJs: "",
    },
    tabbar: {
      tabbarStyle: "horizontal",
      tabbarPosition: "default",
      multiRowTabBar: { maxRowEnabled: false, maxRow: 3 },
    },
    tab: {
      tabScroll: { enabled: false, reverse: false, wrap: false },
      tabMinHeight: 30,
      tabMinWidth: 76,
      tabPinTitle: false,
      tabDoubleClickToClose: false,
      tabOpenPosition: -1,
    },
    uiCustomization: {
      navbar: { position: "top", searchBarTop: false },
      display: {
        disableFullscreenNotification: false,
        deleteBrowserBorder: false,
      },
      special: {
        optimizeForTreeStyleTab: false,
        hideForwardBackwardButton: false,
        stgLikeWorkspaces: false,
      },
      multirowTab: { newtabInsideEnabled: false },
      bookmarkBar: { focusExpand: false, position: "top" },
      qrCode: { disableButton: false },
      chromeExtras: { autohideTab: true },
    },
  });
  assert(
    isRight(result),
    "a config carrying uiCustomization.chromeExtras must decode",
  );
}

/** `deepMerge` is what fills the new category on an upgrading profile. */
function testDeepMergeFillsMissingChromeExtras(): void {
  const merged = deepMerge(
    {
      uiCustomization: {
        navbar: { position: "top" },
        chromeExtras: { ...CHROME_EXTRAS_DEFAULTS },
      },
    } as unknown as Record<string, unknown>,
    {
      uiCustomization: { chromeExtras: { hiddenTabbar: true } },
    } as unknown,
  ) as {
    uiCustomization: { chromeExtras: Record<string, boolean> };
  };
  for (const key of CHROME_EXTRAS_KEYS) {
    assert(
      typeof merged.uiCustomization.chromeExtras[key] === "boolean",
      `deepMerge must leave a boolean for ${key}`,
    );
  }
  assertEquals(
    merged.uiCustomization.chromeExtras.hiddenTabbar,
    true,
    "the stored value must win over the seeded default",
  );
}

/** Every migrated toggle has a boolean value, including the icon default. */
function testLegacyMigrationYieldsBooleans(): void {
  const migrated = getOldChromeExtrasConfig();
  for (const key of CHROME_EXTRAS_KEYS) {
    assert(
      typeof migrated[key] === "boolean",
      `migrated ${key} must be a boolean`,
    );
  }
}

function testIconMenuMigrationKeepsEffectiveDefault(): void {
  const pref = LEGACY_CHROME_EXTRAS_PREFS.iconMenu!;
  const hadUserValue = Services.prefs.prefHasUserValue(pref);
  const previousValue = Services.prefs.getBoolPref(pref, false);
  try {
    if (hadUserValue) Services.prefs.clearUserPref(pref);
    for (const design of ["lepton", "photon", "protonfix"]) {
      assertEquals(
        getOldChromeExtrasConfig(design).iconMenu,
        true,
        `${design} keeps Lepton's menu icon default before user.js is applied`,
      );
    }
    for (const design of ["proton", "fluerial"]) {
      assertEquals(
        getOldChromeExtrasConfig(design).iconMenu,
        false,
        `${design} does not inherit Lepton's menu icon default`,
      );
    }
    Services.prefs.setBoolPref(pref, false);
    assertEquals(
      getOldChromeExtrasConfig("lepton").iconMenu,
      false,
      "an explicit off choice overrides Lepton's default",
    );
  } finally {
    if (hadUserValue) {
      Services.prefs.setBoolPref(pref, previousValue);
    } else {
      Services.prefs.clearUserPref(pref);
    }
  }
}

function testClippedCloseMigrationIsDesignAware(): void {
  const pref = LEGACY_CHROME_EXTRAS_PREFS.clippedTabCloseButtonOnHover!;
  const hadUserValue = Services.prefs.prefHasUserValue(pref);
  const previousValue = Services.prefs.getBoolPref(pref, false);
  try {
    if (hadUserValue) Services.prefs.clearUserPref(pref);
    for (const design of ["lepton", "photon", "protonfix"]) {
      assertEquals(
        getOldChromeExtrasConfig(design).clippedTabCloseButtonOnHover,
        true,
        `${design} keeps Lepton's clipped-tab close-button default`,
      );
    }
    for (const design of ["proton", "fluerial"]) {
      assertEquals(
        getOldChromeExtrasConfig(design).clippedTabCloseButtonOnHover,
        false,
        `${design} does not inherit Lepton's clipped-tab default`,
      );
    }

    Services.prefs.setBoolPref(pref, false);
    assertEquals(
      getOldChromeExtrasConfig("lepton").clippedTabCloseButtonOnHover,
      false,
      "an explicit off choice overrides Lepton's clipped-tab default",
    );
    Services.prefs.setBoolPref(pref, true);
    assertEquals(
      getOldChromeExtrasConfig("proton").clippedTabCloseButtonOnHover,
      false,
      "a stale or manual legacy pref does not opt Proton in",
    );
  } finally {
    if (hadUserValue) {
      Services.prefs.setBoolPref(pref, previousValue);
    } else {
      Services.prefs.clearUserPref(pref);
    }
  }
}

/** A disabled new toggle must also disable the pref-gated vendored rule. */
function testLegacyLeptonPrefsFollowNewSettings(): void {
  const prefNames = [
    ...new Set([
      ...Object.values(LEGACY_CHROME_EXTRAS_PREFS) as string[],
      ...Object.values(LEGACY_ALIASES).flat(),
    ]),
  ];
  const previous = prefNames.map((name) => ({
    name,
    hasUserValue: Services.prefs.prefHasUserValue(name),
    value: Services.prefs.getBoolPref(name, false),
  }));

  try {
    syncLegacyChromeExtrasPrefs(toggles({
      iconDisabled: true,
      iconMenu: false,
      hiddenTabbar: true,
      urlViewAlwaysShowPageActions: true,
      clippedTabCloseButtonOnHover: true,
    }));
    assertEquals(
      Services.prefs.getBoolPref("userChrome.icon.disabled"),
      true,
      "disabling native icons must also disable Lepton icons",
    );
    assertEquals(
      Services.prefs.getBoolPref("userChrome.icon.menu"),
      false,
      "disabling native menu icons must also disable Lepton menu icons",
    );
    assertEquals(
      Services.prefs.getBoolPref("userChrome.hidden.tabbar"),
      true,
      "enabling the native hidden tabbar must also enable Lepton's rule",
    );
    assertEquals(
      Services.prefs.getBoolPref("userChrome.urlbar.always_show_page_actions"),
      true,
      "Lepton's alias must follow the new setting",
    );
    assertEquals(
      Services.prefs.getBoolPref("userChrome.tab.close_button_at_hover"),
      true,
      "the clipped-tab close-button pref must follow the new setting",
    );

    syncLegacyChromeExtrasPrefs(toggles({}));
    for (const name of prefNames) {
      assertEquals(
        Services.prefs.getBoolPref(name),
        false,
        `${name} must turn off with the new setting`,
      );
    }
  } finally {
    for (const pref of previous) {
      if (pref.hasUserValue) {
        Services.prefs.setBoolPref(pref.name, pref.value);
      } else {
        Services.prefs.clearUserPref(pref.name);
      }
    }
  }
}

/** Exercise the mounted design effect, not just the compatibility helper. */
async function testLiveLeptonToggleTurnsOffOldRule(): Promise<void> {
  const before = config();
  try {
    setConfig((prev) => ({
      ...prev,
      globalConfigs: { ...prev.globalConfigs, userInterface: "lepton" },
      uiCustomization: {
        ...prev.uiCustomization,
        chromeExtras: {
          ...getChromeExtrasSettings(),
          iconMenu: true,
          iconDisabled: false,
        },
      },
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(
      Services.prefs.getBoolPref("userChrome.icon.menu"),
      true,
      "turning on native menu icons must enable Lepton's legacy rule",
    );
    assert(
      (injectedStyle()?.textContent ?? "").includes(
        CHROME_EXTRAS_CSS.iconDisabled,
      ),
      "the mounted style manager must include base icons when enabled",
    );

    updateChromeExtrasSetting("iconMenu", false);
    updateChromeExtrasSetting("iconDisabled", true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(
      Services.prefs.getBoolPref("userChrome.icon.menu"),
      false,
      "turning off native menu icons must disable Lepton's legacy rule",
    );
    assertEquals(
      Services.prefs.getBoolPref("userChrome.icon.disabled"),
      true,
      "disabling icons must also disable the vendored icon sheet",
    );
    assert(
      !(injectedStyle()?.textContent ?? "").includes(
        CHROME_EXTRAS_CSS.iconDisabled,
      ),
      "the mounted style manager must remove base icons when disabled",
    );
  } finally {
    setConfig(before);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** The round trip through the store must survive. */
function testChromeExtrasStoreRoundTrip(): void {
  const before = getChromeExtrasSettings();
  updateChromeExtrasSetting("hiddenTabIcon", true);
  const after = getChromeExtrasSettings();
  try {
    assertEquals(after.hiddenNavbar, before.hiddenNavbar, "unrelated key");
    assertEquals(
      after.hiddenTabIcon,
      true,
      "updateChromeExtrasSetting must take effect",
    );
  } finally {
    updateChromeExtrasSetting("hiddenTabIcon", before.hiddenTabIcon);
  }
}

// ---------------------------------------------------------------------------
// Tests — the stylesheet is injected into the document
// ---------------------------------------------------------------------------

function injectedStyle(): HTMLElement | null {
  return document.getElementById(CHROME_EXTRAS_STYLE_ID);
}

const nextFrame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

async function settleBrowserLayout(ms = 300): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
  await nextFrame();
}

function chromeElement(id: string): Element {
  const result = document.getElementById(id);
  assert(result !== null, `#${id} should exist`);
  return result;
}

function computedChromeStyle(element: Element): CSSStyleDeclaration {
  const style = getComputedStyle(element);
  assert(style !== null, `#${element.id} must have computed styles`);
  return style;
}

function assertOneLinerGeometry(width: number): void {
  const navRect = chromeElement("nav-bar").getBoundingClientRect();
  const tabsRect = chromeElement("TabsToolbar").getBoundingClientRect();
  const target = chromeElement("nav-bar-customization-target");
  const urlbarRect = chromeElement("urlbar-container").getBoundingClientRect();
  assert(
    navRect.right <= tabsRect.left + 1,
    `at ${width}px the navbar must end before the tab strip (nav right: ${navRect.right}, tabs left: ${tabsRect.left})`,
  );

  const controls = [...target.children];
  for (const id of ["nav-bar-overflow-button", "PanelUI-button"]) {
    const control = document.getElementById(id);
    if (control) controls.push(control);
  }
  for (const control of controls) {
    const rect = control.getBoundingClientRect();
    if (rect.width === 0) continue;
    assert(
      rect.right <= tabsRect.left + 1,
      `at ${width}px #${control.id} must not overlap the tab strip (right: ${rect.right}, tabs left: ${tabsRect.left})`,
    );
  }

  const rootStyle = getComputedStyle(document.documentElement);
  assert(
    rootStyle !== null,
    "the browser chrome root must have computed styles",
  );
  const minimum = parseFloat(
    rootStyle.getPropertyValue("--urlbar-container-min-width"),
  );
  assert(
    Number.isFinite(minimum),
    "Gecko's adaptive urlbar minimum width should resolve",
  );
  assert(
    urlbarRect.width >= minimum - 2,
    `at ${width}px the urlbar should keep its adaptive minimum width (actual: ${urlbarRect.width}, minimum: ${minimum})`,
  );
  if (width === 960) {
    assert(
      tabsRect.width < window.innerWidth * 0.5,
      `at ${width}px the tab strip should shrink below half the window (actual: ${tabsRect.width}, window: ${window.innerWidth})`,
    );
  }
}

/**
 * Regression test for Floorp #3387. Enabling the one-liner must itself make
 * the overflowable toolbar re-evaluate; no additional window resize is needed.
 */
async function testTabbarOneLinerOverflowsInsteadOfCoveringTabs(): Promise<
  void
> {
  const before = config();
  const originalOuterWidth = window.outerWidth;
  const originalOuterHeight = window.outerHeight;
  const wasMaximized =
    document.documentElement.getAttribute("sizemode") === "maximized";
  const dummyClass = "chrome-extras-test-overflow-button";
  const cleanupDummies = () => {
    document.querySelectorAll(`.${dummyClass}`).forEach((dummy) =>
      dummy.remove()
    );
  };

  try {
    updateChromeExtrasSetting("tabbarOneLiner", false);
    await settleBrowserLayout(100);

    window.resizeTo(960, originalOuterHeight);
    await settleBrowserLayout();

    const target = chromeElement("nav-bar-customization-target");
    const unifiedExtensionsButton = document.getElementById(
      "unified-extensions-button",
    );
    for (let index = 0; index < 3; index++) {
      const button = document.createXULElement("toolbarbutton");
      button.id = `chrome-extras-test-overflow-button-${index}`;
      button.setAttribute("class", dummyClass);
      button.setAttribute(
        "style",
        "width: 32px; min-width: 32px; height: 32px;",
      );
      target.insertBefore(button, unifiedExtensionsButton);
    }

    updateChromeExtrasSetting("tabbarOneLiner", true);
    await settleBrowserLayout(500);

    assert(
      (injectedStyle()?.textContent ?? "").includes(
        "flex-shrink: 1 !important",
      ),
      "the mounted one-liner stylesheet must allow the urlbar to shrink",
    );
    for (let index = 0; index < 3; index++) {
      const button = document.getElementById(
        `chrome-extras-test-overflow-button-${index}`,
      );
      assert(
        button?.parentElement?.id === "widget-overflow-list",
        "extra toolbar buttons should move to the overflow list without another resize",
      );
    }
    assertOneLinerGeometry(960);

    window.resizeTo(550, originalOuterHeight);
    await settleBrowserLayout();
    assertOneLinerGeometry(550);

    const root = document.documentElement;
    const hadCustomizing = root.hasAttribute("customizing");
    try {
      root.setAttribute("customizing", "true");
      await settleBrowserLayout(50);
      const navStyle = computedChromeStyle(chromeElement("nav-bar"));
      const tabsStyle = computedChromeStyle(chromeElement("TabsToolbar"));
      const urlbarStyle = computedChromeStyle(
        chromeElement("urlbar-container"),
      );
      const rootStyle = computedChromeStyle(root);
      const tabsMargin = parseFloat(
        tabsStyle.getPropertyValue("margin-inline-start"),
      );
      const navMargin = parseFloat(
        navStyle.getPropertyValue("margin-inline-end"),
      );
      assert(
        tabsMargin < 100 && navMargin < 100,
        `customizing must release the one-liner margins (tabs: ${tabsMargin}, nav: ${navMargin})`,
      );
      const navRect = chromeElement("nav-bar").getBoundingClientRect();
      const tabsRect = chromeElement("TabsToolbar").getBoundingClientRect();
      assert(
        navRect.top >= tabsRect.bottom - 1,
        `customizing must separate the toolbar rows (nav top: ${navRect.top}, tabs bottom: ${tabsRect.bottom})`,
      );
      const adaptiveMinimum = parseFloat(
        rootStyle.getPropertyValue("--urlbar-container-min-width"),
      );
      const urlbarMinimum = parseFloat(
        urlbarStyle.getPropertyValue("min-width"),
      );
      assert(
        Math.abs(urlbarMinimum - (adaptiveMinimum - 30)) <= 2,
        `customizing should keep Gecko's reduced urlbar width (actual: ${urlbarMinimum}, expected: ${
          adaptiveMinimum - 30
        })`,
      );
    } finally {
      if (hadCustomizing) {
        root.setAttribute("customizing", "true");
      } else {
        root.removeAttribute("customizing");
      }
      await settleBrowserLayout(50);
    }
  } finally {
    cleanupDummies();
    setConfig(before);
    if (wasMaximized) {
      window.maximize();
    } else {
      window.resizeTo(originalOuterWidth, originalOuterHeight);
    }
    await settleBrowserLayout();
  }
}

function withStyleManager(fn: (manager: StyleManager) => void): void {
  const mountedStyle = injectedStyle();
  createRoot((dispose) => {
    const manager = new StyleManager();
    try {
      manager.setupStyleEffects();
      fn(manager);
    } finally {
      dispose();
      injectedStyle()?.remove();
      if (mountedStyle) document.head.appendChild(mountedStyle);
    }
  });
}

/** With everything off the sheet still exists (the scaffold is always there). */
function testStylesheetIsAlwaysInjected(): void {
  const mountedStyle = injectedStyle();
  withStyleManager(() => {
    const style = injectedStyle();
    assert(style !== null, "the chrome-extras style element must be injected");
    assert(
      style?.tagName.toLowerCase() === "style",
      "it must be a <style> element",
    );
    assert(
      (style?.textContent ?? "").includes("--uc-sidebar-width"),
      "an empty configuration must still carry the scaffold",
    );
  });
  assertEquals(
    document.querySelectorAll(`[id="${CHROME_EXTRAS_STYLE_ID}"]`).length,
    mountedStyle ? 1 : 0,
    "the test manager must not leave a duplicate style element",
  );
}

/** Turning a toggle on must add its rules; turning it off must remove them. */
function testTogglingUpdatesTheStylesheet(): void {
  const before = getChromeExtrasSettings().hiddenTabbar;
  updateChromeExtrasSetting("hiddenTabbar", true);
  try {
    withStyleManager(() => {
      const css = injectedStyle()?.textContent ?? "";
      assert(
        css.includes("#TabsToolbar"),
        "an enabled toggle's rules must reach the document",
      );
      assert(
        !css.includes("var(--uc-sidebar-width) !important"),
        "a disabled toggle's rules must not",
      );
    });
  } finally {
    updateChromeExtrasSetting("hiddenTabbar", before);
  }
}

/** `reappendStyle` must move an existing node to the end of <head> without
 *  dropping it — that is what keeps the sheet winning over the design CSS. */
function testReappendStyleMovesToEndOfHead(): void {
  withStyleManager((manager) => {
    const style = injectedStyle();
    assert(style !== null, "the style element must exist");

    // Something else lands after it, as the design sheets do on a design switch.
    const probe = document.createElement("style");
    probe.id = "floorp-chrome-extras-cascade-probe";
    document.head.appendChild(probe);
    try {
      assert(
        document.head.lastElementChild?.id === probe.id,
        "the probe must be last before re-appending",
      );

      manager.reappendStyle(CHROME_EXTRAS_STYLE_ID);

      assert(
        document.head.lastElementChild?.id === CHROME_EXTRAS_STYLE_ID,
        "reappendStyle must move the sheet to the end of <head>",
      );
      assert(
        injectedStyle() === style,
        "reappendStyle must move the same node, not recreate it",
      );
      const before = style?.textContent ?? "";
      assert(
        before.includes("--uc-sidebar-width"),
        "moving the node must not clear its content",
      );
    } finally {
      probe.remove();
    }
  });
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "key set is complete and unique",
      fn: testKeySetIsCompleteAndUnique,
    },
    { name: "every key has css", fn: testEveryKeyHasCss },
    { name: "defaults are all off", fn: testDefaultsAreAllOff },
    { name: "style id is stable", fn: testStyleIdIsStable },
    {
      name: "hidden audio preserves crashed and unrelated tab badges",
      fn: testHiddenAudioPreservesCrashedAndOtherBadges,
    },
    {
      name: "tab badge toggles are independent and reversible",
      fn: testTabBadgeTogglesAreIndependentAndReversible,
    },
    {
      name: "tab attention toggle is reversible",
      fn: testTabAttentionToggleIsReversible,
    },
    {
      name: "hidden close button overrides Lepton clipped tabs",
      fn: testHiddenCloseButtonOverridesLeptonClippedTabs,
    },
    {
      name: "clipped close button appears on hover",
      fn: testClippedCloseButtonAppearsOnHover,
    },
    { name: "no lepton pref gate", fn: testNoLeptonPrefGate },
    {
      name: "every used uc token is defined or has a fallback",
      fn: testEveryUsedUcTokenIsDefinedOrHasFallback,
    },
    {
      name: "external firefox tokens are not defined locally",
      fn: testExternalFirefoxTokensAreNotDefinedLocally,
    },
    {
      name: "native implementations avoid lepton layout tokens",
      fn: testNativeImplementationsAvoidLeptonLayoutTokens,
    },
    {
      name: "tabbar one-liner uses bounded adaptive width",
      fn: testTabbarOneLinerUsesBoundedAdaptiveWidth,
    },
    {
      name: "scaffold defines sidebar and toolbarbutton tokens",
      fn: testScaffoldDefinesSidebarAndToolbarbuttonTokens,
    },
    {
      name: "build emits scaffold even with nothing enabled",
      fn: testBuildEmitsScaffoldEvenWithNothingEnabled,
    },
    {
      name: "build includes only enabled toggles",
      fn: testBuildIncludesOnlyEnabledToggles,
    },
    {
      name: "sidebar layout combinations remain distinct",
      fn: testSidebarLayoutVariants,
    },
    {
      name: "right-sidebar marker supports Gecko 152",
      fn: testRightSidebarMarkerCompatibility,
    },
    {
      name: "combined sidebar preserves its document width during hover",
      fn: testCombinedSidebarPreservesPanelWidth,
    },
    {
      name: "icon menu is skipped when icons disabled",
      fn: testIconMenuIsSkippedWhenIconsDisabled,
    },
    {
      name: "base icon rules follow iconDisabled polarity",
      fn: testBaseIconRulesFollowIconDisabledPolarity,
    },
    {
      name: "non-Lepton icons require opt-in",
      fn: testNonLeptonIconsRequireOptIn,
    },
    {
      name: "go button selector is class based",
      fn: testGoButtonSelectorIsClassBased,
    },
    { name: "chrome extras decode", fn: testChromeExtrasDecode },
    {
      name: "deep merge fills missing chrome extras",
      fn: testDeepMergeFillsMissingChromeExtras,
    },
    {
      name: "legacy migration yields booleans",
      fn: testLegacyMigrationYieldsBooleans,
    },
    {
      name: "icon menu migration keeps the design default",
      fn: testIconMenuMigrationKeepsEffectiveDefault,
    },
    {
      name: "clipped close migration is design aware",
      fn: testClippedCloseMigrationIsDesignAware,
    },
    {
      name: "legacy Lepton prefs follow new settings",
      fn: testLegacyLeptonPrefsFollowNewSettings,
    },
    {
      name: "live Lepton toggle turns off old rule",
      fn: testLiveLeptonToggleTurnsOffOldRule,
    },
    {
      name: "tabbar one-liner overflows instead of covering tabs",
      fn: testTabbarOneLinerOverflowsInsteadOfCoveringTabs,
    },
    {
      name: "chrome extras store round trip",
      fn: testChromeExtrasStoreRoundTrip,
    },
    {
      name: "stylesheet is always injected",
      fn: testStylesheetIsAlwaysInjected,
    },
    {
      name: "toggling updates the stylesheet",
      fn: testTogglingUpdatesTheStylesheet,
    },
    {
      name: "reappend style moves to end of head",
      fn: testReappendStyleMovesToEndOfHead,
    },
  ];
  await runTests("chrome-extras.test.ts", tests);
}

await runAllTests();
