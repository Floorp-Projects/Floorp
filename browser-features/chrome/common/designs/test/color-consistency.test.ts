// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

/**
 * Color-consistency integration test for the Floorp design / theme system.
 *
 * Regression target: on Gecko 152 (Project Nova) the legacy
 * `--toolbar-bgcolor` and the new `--toolbar-background-color` DIVERGE
 * (e.g. default-theme dark: `#171717` vs `rgb(43,42,51)`). If a chrome
 * surface reads the wrong token, the surfaces no longer share one color and
 * the bar visually "floats" off the toolbar. Before the Gecko 152 fix this
 * happened for `lepton × system-auto dark`: the nav-bar rendered
 * `rgb(43,42,51)` (read from `--toolbar-background-color`) while the
 * surrounding toolbars tracked the legacy token — the surfaces split.
 *
 * TWO INVARIANTS are verified across the DESIGN × THEME matrix:
 *
 * 1. "One surface" (PRIMARY — every design, every theme):
 *    `#nav-bar` == `#PersonalToolbar` == `#panel-sidebar-box` ==
 *    `#nora-statusbar` == `#browser`. This is the invariant the Gecko 152
 *    fix restored: all chrome bars must share the SAME background color. It
 *    does NOT require them to match the selected tab — that is a per-design
 *    choice. `#browser` is the strip behind the native sidebar launcher and
 *    around rounded page corners; since Gecko 152 Firefox paints it with
 *    `--toolbar-background-color`. Lepton before v8.7.6 overrode only the
 *    legacy `--toolbar-bgcolor`, so with Lepton-family designs on Windows
 *    `#browser` stayed lighter than the Floorp surfaces (Issue #2531). The
 *    diverging palettes are gated on `-moz-platform: windows` (and a macOS
 *    palette behind `layout.css.osx-font-smoothing.enabled`, unverified),
 *    so on Linux this check passes either way. It is transparent with
 *    vertical tabs and is then skipped like any other absent surface.
 *
 * 2. "Tab tracks toolbar" (SECONDARY — `color_like_toolbar` designs only):
 *    For `lepton`, `photon`, `fluerial` the selected tab is aligned to the
 *    toolbar color (Lepton's `userChrome.tab.color_like_toolbar = true`),
 *    so the selected tab must be CLOSE to the bar color. `protonfix` sets
 *    `color_like_toolbar = false` and `proton` is stock Firefox, so both
 *    legitimately let the tab "float" — they are exempt.
 *
 * The test switches the active design live by rewriting the
 * `floorp.design.configs` pref (observed synchronously by the design
 * system's pref observer, which re-runs the Solid effects that re-register
 * AGENT_SHEETs and re-paint — no restart needed) and toggles light/dark via
 * `ui.systemUsesDarkTheme` (which overrides `prefers-color-scheme`, the very
 * condition that reproduced the bug).
 *
 * NOTE on equality: the colocated harness `assertEquals` uses reference
 * equality, and `getComputedStyle().backgroundColor` returns strings that may
 * differ in form (`rgba(r,g,b,1)` vs `rgb(r,g,b)`), so colors are parsed to
 * RGB tuples and compared numerically with tolerances chosen from measured
 * good-state distributions.
 */

import {
  assert,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";
import { colorsApproxEqual, parseRgbColor } from "./color-helpers.ts";
import type { RgbTuple } from "./types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type DesignName = "fluerial" | "lepton" | "photon" | "protonfix" | "proton";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Designs covered by the color matrix. */
const DESIGNS: readonly DesignName[] = [
  "lepton",
  "photon",
  "protonfix",
  "fluerial",
  "proton",
] as const;

/**
 * Designs where the selected tab is aligned to the toolbar color
 * (Lepton `userChrome.tab.color_like_toolbar = true`). For these, the
 * secondary "tab tracks toolbar" invariant applies. `protonfix` sets it
 * `false` and `proton` is stock Firefox — both are exempt.
 */
const TAB_TRACKS_TOOLBAR_DESIGNS: readonly DesignName[] = [
  "lepton",
  "photon",
  "fluerial",
] as const;

/**
 * Per-channel tolerance for the PRIMARY "one surface" invariant (also the
 * "stopped changing" threshold in `waitForColorStable`). All bar surfaces
 * resolve to the same token, so they match exactly once settled: measured
 * max channel gap 0 in every design × scheme case (Windows 11, Gecko 159).
 * Linux CI has never failed this check at tolerance 2 except on real token
 * splits (e.g. protonfix/dark 43 vs 84). 2 leaves room for rounding when an
 * alpha color is composited over white in `parseRgbColor`.
 */
const SURFACE_TOLERANCE = 2;

/**
 * Per-channel tolerance for the SECONDARY "tab tracks toolbar" invariant.
 * Once transitions have finished, the selected tab of lepton / photon /
 * fluerial matches `#nav-bar` exactly: measured max channel gap 0 in all six
 * cases (Windows 11, Gecko 159), and the same designs read identical tab and
 * nav-bar colors in a Linux run of Floorp 12.21.1 (no theme / Light / Dark /
 * LWT / Alpenglow). The old value 22 covered reads taken mid-transition
 * (gaps of 18-20), which `waitForTransitionsToFinish` now prevents. 3 keeps
 * rounding headroom only.
 *
 * Linux CI once failed photon/light with nav-bar 255 vs tab 232 (gap 23),
 * only on commits that revived a no-theme palette rule setting the legacy
 * `--toolbar-bgcolor` to white. The cause is unconfirmed: it may be that
 * rule splitting the tokens, or a mid-transition read, since tab
 * rgb(232, 232, 233) is 89% of the way from the previous case's
 * rgb(43, 42, 51) to white. The transition wait would catch the second case.
 */
const TAB_TRACKS_TOLERANCE = 3;

/** Elements whose background should share one color (the "one surface"
 * invariant). `[selector, humanLabel]`. */
const SURFACE_ELEMENTS: readonly [string, string][] = [
  ["#nav-bar", "nav-bar"],
  ["#PersonalToolbar", "PersonalToolbar"],
  ["#panel-sidebar-box", "panel-sidebar-box"],
  ["#nora-statusbar", "nora-statusbar"],
  ["#browser", "browser"],
];

/** Selectors that may yield the selected tab's background, tried in order. */
const SELECTED_TAB_SELECTORS: readonly string[] = [
  ".tabbrowser-tab[selected] > .tab-stack > .tab-content",
  ".tabbrowser-tab[visuallyselected] > .tab-stack > .tab-content",
  ".tabbrowser-tab:is([selected],[multiselected]) > .tab-stack > .tab-content",
  ".tabbrowser-tab[selected] > .tab-stack > .tab-background",
  ".tabbrowser-tab[visuallyselected] > .tab-stack > .tab-background",
  ".tabbrowser-tab:is([selected],[multiselected]) > .tab-stack > .tab-background",
  "#tabbrowser-tabs .tab-background[selected]",
];

const SELECTED_TAB_RELATIVE_SELECTORS: readonly string[] = [
  ":scope > .tab-stack > .tab-content",
  ":scope > .tab-stack > .tab-background:is([selected], [multiselected])",
  ":scope > .tab-stack > .tab-background",
];

/** Original dark pref value, captured once so we can restore it. -1 = unset. */
let originalSystemUsesDarkTheme = -1;

// ---------------------------------------------------------------------------
// Color parsing / comparison helpers
// ---------------------------------------------------------------------------

/** Human-readable `rgb(r, g, b)` form for assertion messages. */
function describeColor(color: RgbTuple | null): string {
  return color === null
    ? "(transparent/unparseable)"
    : `rgb(${color[0]}, ${color[1]}, ${color[2]})`;
}

// ---------------------------------------------------------------------------
// DOM access helpers
// ---------------------------------------------------------------------------

/** Read the computed background color of the first element matching
 * `selector`, as an RGB tuple. Returns `null` if the element is absent or
 * the color is transparent/unparseable. */
function readBgColor(selector: string): RgbTuple | null {
  const el = document.querySelector(selector);
  if (!el) return null;
  const style = globalThis.getComputedStyle(el);
  if (!style) return null;
  const raw = style.getPropertyValue("background-color");
  return parseRgbColor(raw);
}

/** Read the selected tab's background color. Tries several selectors. */
function getSelectedTabBgColor(): RgbTuple | null {
  const selectedTab = (globalThis as { gBrowser?: { selectedTab?: Element } })
    .gBrowser?.selectedTab;
  if (selectedTab) {
    for (const selector of SELECTED_TAB_RELATIVE_SELECTORS) {
      const el = selectedTab.querySelector(selector);
      if (!el) continue;
      const style = globalThis.getComputedStyle(el);
      if (!style) continue;
      const color = parseRgbColor(style.getPropertyValue("background-color"));
      if (color) return color;
    }
  }

  for (const selector of SELECTED_TAB_SELECTORS) {
    const color = readBgColor(selector);
    if (color) return color;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Async wait helpers (mirrors cssVariablesUI.test.ts)
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

/**
 * Wait until the color returned by `getColor` stops changing (two consecutive
 * identical reads) or the timeout elapses. Used after a design/theme switch
 * to avoid reading a color mid-transition. Returns the last color read.
 */
async function waitForColorStable(
  getColor: () => RgbTuple | null,
  timeoutMs = 4000,
  intervalMs = 80,
): Promise<RgbTuple | null> {
  let prev = getColor();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    const next = getColor();
    if (
      prev !== null &&
      next !== null &&
      colorsApproxEqual(prev, next, SURFACE_TOLERANCE)
    ) {
      return next;
    }
    prev = next;
  }
  return prev;
}

// ---------------------------------------------------------------------------
// Transition settling
// ---------------------------------------------------------------------------

/**
 * Upper bound for waiting on running transitions before sampling colors.
 * Lepton's `userChrome.decoration.animate` rules give `stack` / `vbox` (so
 * the selected tab's `.tab-stack` / `.tab-background`) a 1s
 * `background-color` transition; the longest Lepton color transition is
 * 2.5s.
 */
const TRANSITION_SETTLE_TIMEOUT_MS = 5000;

/** Every element whose computed background the assertions may read. */
function getColorSampledElements(): Element[] {
  const elements = new Set<Element>();
  for (const [selector] of SURFACE_ELEMENTS) {
    const el = document.querySelector(selector);
    if (el) elements.add(el);
  }
  const selectedTab = (globalThis as { gBrowser?: { selectedTab?: Element } })
    .gBrowser?.selectedTab;
  if (selectedTab) {
    for (const selector of SELECTED_TAB_RELATIVE_SELECTORS) {
      const el = selectedTab.querySelector(selector);
      if (el) elements.add(el);
    }
  }
  for (const selector of SELECTED_TAB_SELECTORS) {
    const el = document.querySelector(selector);
    if (el) elements.add(el);
  }
  return [...elements];
}

/** Finite animations/transitions still in progress on `elements`.
 * `getAnimations()` flushes style first, so a transition triggered by a
 * pending style change is included. Infinite animations are ignored because
 * they never finish. */
function getRunningFiniteAnimations(elements: Element[]): Animation[] {
  const running: Animation[] = [];
  for (const el of elements) {
    for (const animation of el.getAnimations()) {
      if (
        animation.playState === "finished" || animation.playState === "idle"
      ) {
        continue;
      }
      const endTime = animation.effect?.getComputedTiming().endTime;
      if (typeof endTime === "number" && Number.isFinite(endTime)) {
        running.push(animation);
      }
    }
  }
  return running;
}

/**
 * Wait until no sampled element has a running transition, so colors are read
 * at their end values rather than mid-transition. A design or color-scheme
 * switch starts the selected tab's 1s background transition while the
 * nav-bar (a `toolbar`, which Lepton does not animate) changes at once, so
 * `waitForColorStable` on the nav-bar alone can return while the tab is
 * still blending. Re-checks after each batch finishes because a cancelled or
 * retargeted transition is replaced by a new one. Returns false on timeout.
 */
async function waitForTransitionsToFinish(
  timeoutMs = TRANSITION_SETTLE_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const running = getRunningFiniteAnimations(getColorSampledElements());
    if (running.length === 0) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await Promise.race([
      Promise.allSettled(running.map((animation) => animation.finished)),
      sleep(remaining),
    ]);
  }
}

// ---------------------------------------------------------------------------
// Design / theme switching
// ---------------------------------------------------------------------------

/** The active design name, read live from the pref. */
function getActiveDesignFromPref(): DesignName | null {
  try {
    const raw = Services.prefs.getStringPref("floorp.design.configs", "");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      globalConfigs?: { userInterface?: unknown };
    };
    const ui = parsed?.globalConfigs?.userInterface;
    if (
      ui === "fluerial" ||
      ui === "lepton" ||
      ui === "photon" ||
      ui === "protonfix" ||
      ui === "proton"
    ) {
      return ui;
    }
  } catch {
    // ignore — fall through
  }
  return null;
}

/**
 * Switch the active design live by rewriting the `floorp.design.configs` pref.
 * The design system observes this pref (`configs.ts: updateConfigFromPref`)
 * and re-runs its Solid createEffects to re-register AGENT_SHEETs and
 * re-paint — so this works without relying on the Solid setter being wired
 * into the test context. Returns false if the switch could not be confirmed.
 *
 * We go through the pref rather than `gFloorp.designs.setInterface()` because
 * the setter updates the Solid signal, whose `createEffect` writes the pref
 * back asynchronously; in the colocated-test context that reactive chain is
 * not reliably flushed. Writing the pref directly is observed synchronously
 * by the pref observer in `configs.ts`, which is the more robust path.
 */
async function setActiveDesign(name: DesignName): Promise<boolean> {
  try {
    const raw = Services.prefs.getStringPref("floorp.design.configs", "");
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object") {
      return false;
    }
    parsed.globalConfigs = parsed.globalConfigs ?? {};
    parsed.globalConfigs.userInterface = name;
    Services.prefs.setStringPref(
      "floorp.design.configs",
      JSON.stringify(parsed),
    );
  } catch (e) {
    console.error("[color-consistency] failed to switch design:", e);
    return false;
  }

  const reflected = await waitForCondition(
    () => getActiveDesignFromPref() === name,
    5000,
    50,
  );
  if (!reflected) return false;

  // Let the AGENT_SHEET re-registration + paint settle on the nav-bar.
  await waitForColorStable(() => readBgColor("#nav-bar"), 4000, 80);
  return true;
}

/**
 * Force light or dark scheme via `ui.systemUsesDarkTheme`. Returns whether the
 * scheme actually responds (detected by `#nav-bar` resolving to a
 * non-transparent computed background color after the flip). When the pref
 * has no observable effect this returns false so callers can skip the
 * corresponding case instead of failing flakily.
 *
 * NOTE: we intentionally read the **computed** background-color of `#nav-bar`
 * rather than the **specified** value of `--toolbar-bgcolor` on `:root`.
 * The Gecko 152 alias sheet sets `--toolbar-bgcolor:
 * var(--toolbar-background-color)` on `:root`; `getComputedStyle` returns the
 * raw specified string `var(--toolbar-background-color)` which is non-empty
 * even when `--toolbar-background-color` itself is undefined (Gecko < 152).
 * Reading the resolved `background-color` on an actual element avoids this
 * false positive.
 */
async function setSystemDark(isDark: boolean): Promise<boolean> {
  try {
    Services.prefs.setIntPref("ui.systemUsesDarkTheme", isDark ? 1 : 0);
  } catch {
    return false;
  }

  // Give the media-query-driven compat layer time to re-resolve, then
  // check that the nav-bar actually painted a non-transparent background.
  const stable = await waitForColorStable(
    () => readBgColor("#nav-bar"),
    4000,
    80,
  );
  return stable !== null;
}

// ---------------------------------------------------------------------------
// Surface snapshot
// ---------------------------------------------------------------------------

interface SurfaceReadings {
  surfaces: { label: string; color: RgbTuple | null }[];
  selectedTab: RgbTuple | null;
}

function readAllSurfaces(): SurfaceReadings {
  const surfaces = SURFACE_ELEMENTS.map(([selector, label]) => ({
    label,
    color: readBgColor(selector),
  }));
  return { surfaces, selectedTab: getSelectedTabBgColor() };
}

// ---------------------------------------------------------------------------
// Invariant assertions
// ---------------------------------------------------------------------------

/**
 * PRIMARY invariant: every present chrome surface reads the SAME color.
 * This is what the Gecko 152 fix restored — nav-bar, PersonalToolbar,
 * panel-sidebar, status bar and #browser must all share one background. Missing
 * elements are skipped; if too few surfaces are present to compare, the
 * case is skipped rather than failed.
 */
function assertOneSurface(label: string, reading: SurfaceReadings): void {
  const present = reading.surfaces.filter((s) => s.color !== null);
  assert(
    present.length >= 2,
    `${label}: need at least 2 surfaces to compare, found ${present.length} — invariant not testable`,
  );

  const reference = present[0]!.color!;
  for (const surface of present) {
    assert(
      colorsApproxEqual(surface.color!, reference, SURFACE_TOLERANCE),
      `${label}: ${surface.label} (${
        describeColor(surface.color)
      }) does not match ${present[0]!.label} (${
        describeColor(reference)
      }) — chrome surfaces diverged (regression: bars no longer share one color)`,
    );
  }
}

/**
 * SECONDARY invariant: for designs with `color_like_toolbar = true`, the
 * selected tab must match the bar surface color within
 * `TAB_TRACKS_TOLERANCE` (Lepton aligns the tab to the toolbar; settled
 * colors are identical). Skipped when no selected-tab color is readable.
 */
function assertTabTracksToolbar(label: string, reading: SurfaceReadings): void {
  if (reading.selectedTab === null) return;
  const navBar = reading.surfaces.find((s) => s.label === "nav-bar")?.color;
  if (!navBar) return;
  assert(
    colorsApproxEqual(navBar, reading.selectedTab, TAB_TRACKS_TOLERANCE),
    `${label}: nav-bar (${
      describeColor(navBar)
    }) is too far from selected tab (${
      describeColor(reading.selectedTab)
    }) — tab should track the toolbar for this design (color_like_toolbar)`,
  );
}

function designTracksTab(design: DesignName): boolean {
  return (TAB_TRACKS_TOOLBAR_DESIGNS as readonly string[]).includes(design);
}

function requiredComputedStyle(element: Element): CSSStyleDeclaration {
  const style = globalThis.getComputedStyle(element);
  if (!style) throw new Error("computed style unavailable");
  return style;
}

function parseCssAlpha(raw: string | undefined): number {
  if (raw === undefined) return 1;
  const value = raw.trim();
  if (value.endsWith("%")) {
    return parseFloat(value.slice(0, -1)) / 100;
  }
  return parseFloat(value);
}

function rgbAlpha(value: string): number {
  const inner = value.slice(value.indexOf("(") + 1, value.lastIndexOf(")"));
  const slashAlpha = inner.match(/\/\s*([^\s)]+)\s*$/);
  if (slashAlpha) return parseCssAlpha(slashAlpha[1]);
  const commaParts = inner.split(",");
  if (commaParts.length === 4) return parseCssAlpha(commaParts[3]);
  return 1;
}

function isOpaqueColor(raw: string): boolean {
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "transparent" || value === "rgba(0, 0, 0, 0)") {
    return false;
  }
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/.test(value)) return true;
  if (/^rgba?\(/.test(value)) return rgbAlpha(value) >= 1;
  const srgb = value.match(
    /^color\(\s*srgb\s+[^/)]+(?:\/\s*([\d.]+%?))?\s*\)$/,
  );
  return srgb !== null && parseCssAlpha(srgb[1]) >= 1;
}

/**
 * Gecko clips `.browserContainer` itself. Its ancestors must stay transparent
 * so translucent chrome colors are composited once, while the container keeps
 * the opaque content backdrop and the native pendingpaint indicator.
 */
function assertContentAreaLayers(label: string): void {
  for (
    const [selector, elementLabel] of [
      ["#tabbrowser-tabbox", "tabbrowser-tabbox"],
      ["#tabbrowser-tabpanels", "tabbrowser-tabpanels"],
    ] as const
  ) {
    const element = document.querySelector(selector);
    assert(element !== null, `${label}: ${selector} must exist`);
    const raw = requiredComputedStyle(element!).getPropertyValue(
      "background-color",
    );
    assert(
      parseRgbColor(raw) === null,
      `${label}: ${elementLabel} must stay transparent, got ${raw}`,
    );
  }

  const container = document.querySelector(".browserContainer");
  assert(container !== null, `${label}: .browserContainer must exist`);
  const containerColor = requiredComputedStyle(container!).getPropertyValue(
    "background-color",
  );
  assert(
    isOpaqueColor(containerColor),
    `${label}: .browserContainer must keep an opaque content backdrop, got ${containerColor}`,
  );

  const panels = document.querySelector("#tabbrowser-tabpanels");
  assert(panels !== null, `${label}: #tabbrowser-tabpanels must exist`);
  const hadPendingPaint = panels.hasAttribute("pendingpaint");
  panels.setAttribute("pendingpaint", "");
  try {
    const image = requiredComputedStyle(panels!).getPropertyValue(
      "background-image",
    );
    assert(
      image.includes("pendingpaint.png"),
      `${label}: pendingpaint indicator must survive theme overrides, got ${image}`,
    );
  } finally {
    if (!hadPendingPaint) panels.removeAttribute("pendingpaint");
  }
}

// ---------------------------------------------------------------------------
// Per-design per-theme case
// ---------------------------------------------------------------------------

interface CaseOutcome {
  label: string;
  ran: boolean;
  error: string | null;
}

async function runMatrixCase(
  design: DesignName,
  isDark: boolean,
): Promise<CaseOutcome> {
  const schemeLabel = isDark ? "dark" : "light";
  const caseLabel = `${design}/${schemeLabel}`;

  const switched = await setActiveDesign(design);
  if (!switched) {
    return { label: caseLabel, ran: false, error: null };
  }

  const schemeApplied = await setSystemDark(isDark);
  if (!schemeApplied) {
    // The scheme pref had no observable effect in this environment (e.g. a
    // built-in Light/Dark theme is pinned). Skip rather than fail flakily.
    return { label: caseLabel, ran: false, error: null };
  }

  // Re-stabilize after the scheme change, let every running transition on
  // the sampled elements finish, then snapshot.
  await waitForColorStable(() => readBgColor("#nav-bar"), 4000, 80);
  const settled = await waitForTransitionsToFinish();
  const reading = readAllSurfaces();
  const assertLabel = settled
    ? caseLabel
    : `${caseLabel} (transitions still running after ${TRANSITION_SETTLE_TIMEOUT_MS}ms)`;

  try {
    // PRIMARY: every design — bars share one color.
    assertOneSurface(assertLabel, reading);

    // SECONDARY: tab tracks toolbar, only for color_like_toolbar designs.
    if (designTracksTab(design)) {
      assertTabTracksToolbar(assertLabel, reading);
    }

    // Content area ancestors stay transparent in every design; the clipped
    // container owns the content backdrop.
    assertContentAreaLayers(assertLabel);
    return { label: caseLabel, ran: true, error: null };
  } catch (e) {
    return {
      label: caseLabel,
      ran: true,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ---------------------------------------------------------------------------
// Setup / teardown of the dark pref
// ---------------------------------------------------------------------------

function captureOriginalDarkPref(): void {
  try {
    if (Services.prefs.prefHasUserValue("ui.systemUsesDarkTheme")) {
      originalSystemUsesDarkTheme = Services.prefs.getIntPref(
        "ui.systemUsesDarkTheme",
      );
    }
  } catch {
    originalSystemUsesDarkTheme = -1;
  }
}

function restoreOriginalDarkPref(): void {
  try {
    if (originalSystemUsesDarkTheme >= 0) {
      Services.prefs.setIntPref(
        "ui.systemUsesDarkTheme",
        originalSystemUsesDarkTheme,
      );
    } else {
      Services.prefs.clearUserPref("ui.systemUsesDarkTheme");
    }
  } catch (e) {
    console.error("[color-consistency] failed to restore dark pref:", e);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function testSignedSrgbChannels(): void {
  const color = parseRgbColor("color(srgb -0.1 +0.5 1.1)");
  assert(
    color !== null && colorsApproxEqual(color, [0, 128, 255], 0),
    "signed out-of-gamut sRGB channels should be clamped",
  );
}

function testColorAlphaOpacity(): void {
  const cases: Array<[string, boolean]> = [
    ["rgb(0, 0, 0)", true],
    ["rgba(0, 0, 0, 1)", true],
    ["rgb(0 0 0 / 1)", true],
    ["rgb(0 0 0 / 100%)", true],
    ["rgb(0 0 0 / 0)", false],
    ["rgb(0 0 0 / 50%)", false],
    ["rgba(0, 0, 0, 0.5)", false],
    ["rgba(0, 0, 0, 50%)", false],
    ["rgba(0 0 0 / 25%)", false],
    ["color(srgb 0 0 0)", true],
    ["color(srgb 0 0 0 / 1)", true],
    ["color(srgb 0 0 0 / 50%)", false],
  ];
  for (const [input, expected] of cases) {
    assert(
      isOpaqueColor(input) === expected,
      `${input} should ${expected ? "be" : "not be"} treated as opaque`,
    );
  }
}

/** Check exact compositing for translucent text on a dark infobar. */
function testTranslucentColorsUseBackdrop(): void {
  const backdrop: RgbTuple = [66, 65, 77];
  const expected: RgbTuple = [226, 226, 228];
  const rgba = parseRgbColor("rgba(255, 255, 255, 0.847)", backdrop);
  assert(
    rgba !== null && colorsApproxEqual(rgba, expected, 0),
    "translucent rgba text should blend against the supplied backdrop",
  );
  const srgb = parseRgbColor("color(srgb 1 1 1 / 0.847)", backdrop);
  assert(
    srgb !== null && colorsApproxEqual(srgb, expected, 0),
    "translucent sRGB text should blend against the supplied backdrop",
  );
  const defaultBackdrop = parseRgbColor("rgba(0, 0, 0, 0.847)");
  assert(
    defaultBackdrop !== null &&
      colorsApproxEqual(defaultBackdrop, [39, 39, 39], 0),
    "the default backdrop should remain white",
  );
}

async function testDesignMatrix(): Promise<void> {
  captureOriginalDarkPref();

  // Remember the design we started on so we can restore it at the end.
  const startDesign = getActiveDesignFromPref();

  const outcomes: CaseOutcome[] = [];
  let ran = 0;
  let skipped = 0;
  const failures: string[] = [];

  try {
    for (const design of DESIGNS) {
      for (const isDark of [false, true] as const) {
        const outcome = await runMatrixCase(design, isDark);
        outcomes.push(outcome);
        if (!outcome.ran) {
          skipped++;
        } else if (outcome.error) {
          failures.push(outcome.error);
        } else {
          ran++;
        }
      }
    }
  } finally {
    restoreOriginalDarkPref();
    if (startDesign) {
      await setActiveDesign(startDesign);
    }
  }

  // We must actually exercise at least the primary Lepton-family cases —
  // otherwise the test would silently pass when the environment skips them all
  // (e.g. the scheme pref has no effect anywhere). Require that at least the
  // regression-relevant lepton cases ran.
  const leptonRan = outcomes.some(
    (o) => o.label.startsWith("lepton/") && o.ran,
  );
  assert(
    leptonRan,
    `design matrix did not exercise any lepton cases (skipped ${skipped}/${outcomes.length}) — regression coverage lost; env cannot toggle ui.systemUsesDarkTheme`,
  );

  if (failures.length > 0) {
    throw new Error(
      `design × theme matrix failures (ran ${ran}, skipped ${skipped}): ${
        failures.join(" | ")
      }`,
    );
  }
}

/**
 * A fast structural sanity check that doesn't require switching anything —
 * the surfaces present under the currently active design should already share
 * one color. This catches the regression even in environments where the full
 * matrix cannot run (no scheme pref effect), and validates the user's actual
 * current configuration.
 */
async function testCurrentStateSharesOneSurface(): Promise<void> {
  await waitForColorStable(() => readBgColor("#nav-bar"), 4000, 80);
  await waitForTransitionsToFinish();
  const reading = readAllSurfaces();
  const active = getActiveDesignFromPref();

  const present = reading.surfaces.filter((s) => s.color !== null);
  if (present.length < 2) return; // not enough surfaces to compare — skip

  assertOneSurface(`current(${active ?? "?"})`, reading);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    { name: "signed sRGB channels are clamped", fn: testSignedSrgbChannels },
    { name: "color alpha controls opacity", fn: testColorAlphaOpacity },
    {
      name: "translucent colors blend against their backdrop",
      fn: testTranslucentColorsUseBackdrop,
    },
    {
      name: "current state shares one surface color",
      fn: testCurrentStateSharesOneSurface,
    },
    { name: "design × theme matrix is color-consistent", fn: testDesignMatrix },
  ];
  await runTests("color-consistency.test.ts", tests);
}
