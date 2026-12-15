// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
import {
  assert,
  assertEquals,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";
import {
  button,
  click,
  element,
  executeCases,
  faults,
  input,
  pause,
  prefs,
  runFixture,
  until,
  valueAt,
  writes,
} from "../../../../libs/ui/test/page-fixture.ts";
import i18n from "../../src/lib/i18n/i18n.ts";

const DESIGN = "floorp.design.configs";
const WORKSPACES = "floorp.workspaces.v4.config";
const PANEL = "floorp.panelSidebar.config";
const TEMPORARY_PANEL = "floorp.panelSidebar.temporaryWebPanel";
const PWA = "floorp.browser.ssb.config";
const MEMORY = "floorp.memory.idleReclaim";
async function dismissDialog() {
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  await pause();
}
export async function route(path: string, selector: string) {
  await dismissDialog();
  await click('a[href="/overview/home"]');
  await click(`a[href="/${path}"]`);
  await until(
    () => document.querySelector(selector),
    `Route ${path} did not render`,
  );
  await until(
    () => !document.querySelector("fieldset[disabled]"),
    `Route ${path} is still loading`,
  );
  await pause();
}
export async function toggle(selector: string, key: string, path?: string) {
  const target = element<HTMLInputElement>(selector);
  const expected = !target.checked;
  const before = writes.length;
  await click(selector);
  await until(
    () =>
      writes.length > before &&
      (path ? valueAt(key, path) : prefs.get(key)) === expected,
    `${selector} did not save ${expected}`,
  );
  assertEquals(
    element<HTMLInputElement>(selector).checked,
    expected,
    `${selector} rendered state`,
  );
}
const designToggles = [
  ["favicon-color", "globalConfigs.faviconColor"],
  ["reverse-scroll", "tab.tabScroll.reverse"],
  ["scroll-wrap", "tab.tabScroll.wrap"],
  ["scroll-tab", "tab.tabScroll.enabled"],
  ["pin-title", "tab.tabPinTitle"],
  ["double-click-close", "tab.tabDoubleClickToClose"],
  ["search-bar-top", "uiCustomization.navbar.searchBarTop"],
  [
    "disable-fullscreen-notification",
    "uiCustomization.display.disableFullscreenNotification",
  ],
  ["delete-browser-border", "uiCustomization.display.deleteBrowserBorder"],
  ["disable-qr-code-button", "uiCustomization.qrCode.disableButton"],
  ["disable-floorp-start", "uiCustomization.disableFloorpStart"],
  [
    "optimize-for-tree-style-tab",
    "uiCustomization.special.optimizeForTreeStyleTab",
  ],
  [
    "hide-forward-backward-button",
    "uiCustomization.special.hideForwardBackwardButton",
  ],
  ["stg-like-workspaces", "uiCustomization.special.stgLikeWorkspaces"],
  ["bookmark-bar-focus-expand", "uiCustomization.bookmarkBar.focusExpand"],
] as const;

export async function runPageTests() {
  await until(
    () => document.querySelector('a[href="/features/design"]'),
    "App did not start",
    15000,
  );
  const tests: TestCase[] = [];
  tests.push({
    name: "Panel hover enables overlay and both settings survive reload",
    fn: async () => {
      await route("features/sidebar", "#panel-hover");
      assertEquals(
        element<HTMLInputElement>("#panel-overlay").checked,
        false,
        "Legacy panel configurations default to docked display",
      );
      assertEquals(
        element<HTMLInputElement>("#panel-hover").checked,
        false,
        "Legacy panel configurations default to click operation",
      );
      await click("#panel-hover");
      await until(
        () =>
          valueAt(PANEL, "overlay") === true &&
          valueAt(PANEL, "openOnHover") === true,
        "Panel hover settings did not save",
      );
      await route("features/sidebar", "#panel-hover");
      assert(
        element<HTMLInputElement>("#panel-overlay").checked &&
          element<HTMLInputElement>("#panel-hover").checked,
        "Panel overlay and hover survive reload",
      );
      await click("#panel-overlay");
      await until(
        () =>
          valueAt(PANEL, "overlay") === false &&
          valueAt(PANEL, "openOnHover") === false,
        "Docking did not disable hover",
      );
      assertEquals(
        valueAt(PANEL, "futureKey"),
        "keep",
        "Panel settings preserve unexposed configuration",
      );
    },
  });
  tests.push({
    name: "Temporary web panel settings row edits and validation persist",
    fn: async () => {
      prefs.set(
        "floorp.panelSidebar.data",
        JSON.stringify({
          data: [{
            id: "temporary-row-alignment-panel",
            type: "web",
            width: 400,
            url: "https://example.com/",
            icon: "",
            userContextId: null,
            zoomLevel: null,
            userAgent: null,
            extensionId: null,
          }],
        }),
      );
      await route("features/sidebar", "#temporary-webpanel-enabled");
      assert(
        document.body.textContent?.includes("Temporary web panel"),
        "Temporary web panel row is visible in the panel list",
      );
      const ordinaryEdit = [
        ...document.querySelectorAll<HTMLButtonElement>("button"),
      ].find((button) =>
        button.getAttribute("aria-label") === i18n.t("panelSidebar.editPanel")
      );
      assert(ordinaryEdit, "Ordinary panel edit button should exist");
      const ordinaryEditRect = ordinaryEdit!.getBoundingClientRect();
      const temporaryEditRect = element<HTMLButtonElement>(
        "#temporary-webpanel-edit",
      ).getBoundingClientRect();
      assert(
        Math.abs(ordinaryEditRect.x - temporaryEditRect.x) < 1.5,
        `Temporary panel edit action should align with ordinary panel rows: ordinary x=${ordinaryEditRect.x} width=${ordinaryEditRect.width}, temporary x=${temporaryEditRect.x} width=${temporaryEditRect.width}`,
      );
      assertEquals(
        element<HTMLInputElement>("#temporary-webpanel-enabled").checked,
        false,
        "Temporary web panel defaults to disabled",
      );
      await click("#temporary-webpanel-enabled");
      await until(
        () => valueAt(TEMPORARY_PANEL, "enabled") === true,
        "Temporary web panel toggle did not save",
      );

      await click("#temporary-webpanel-edit");
      await until(
        () => document.querySelector("#temporary-url-template"),
        "Temporary panel edit modal did not open",
      );
      const dialog = element<HTMLElement>('[role="dialog"]');
      const dialogStyle = getComputedStyle(dialog);
      assertEquals(
        dialogStyle.overflowY,
        "auto",
        "Temporary panel edit modal should scroll inside an oversized viewport",
      );
      assert(
        Number.parseFloat(dialogStyle.maxHeight) < globalThis.innerHeight,
        "Temporary panel edit modal should be constrained by the viewport",
      );
      await input("#temporary-query-mode", "engine");
      await until(
        () =>
          document.querySelector(
            "#temporary-engine option[value='test-engine']",
          ),
        "Temporary panel search engines did not load",
      );
      await input("#temporary-engine", "test-engine");
      await button("Save");
      await until(
        () =>
          valueAt(TEMPORARY_PANEL, "query.mode") === "engine" &&
          valueAt(TEMPORARY_PANEL, "query.engineId") === "test-engine",
        "Temporary panel search engine selection did not save",
      );

      await click("#temporary-webpanel-edit");
      await until(
        () => document.querySelector("#temporary-engine"),
        "Temporary panel edit modal did not reopen with engine settings",
      );
      assertEquals(
        element<HTMLSelectElement>("#temporary-engine").value,
        "test-engine",
        "Saved search engine should be selected when the modal reopens",
      );
      await input("#temporary-query-mode", "custom");
      await input(
        "#temporary-query-template",
        "https://example.com/search?q={queryEncoded}",
      );
      await input(
        "#temporary-url-template",
        "https://web.archive.org/web/*/{url}",
      );
      await input("#temporary-width", "500");
      await button("Save");
      await until(
        () =>
          valueAt(TEMPORARY_PANEL, "urlTemplate") ===
            "https://web.archive.org/web/*/{url}" &&
          valueAt(TEMPORARY_PANEL, "width") === 500 &&
          valueAt(TEMPORARY_PANEL, "query.mode") === "custom",
        "Temporary panel edit did not save",
      );

      await click("#temporary-webpanel-edit");
      await until(
        () => document.querySelector("#temporary-url-template"),
        "Temporary panel edit modal did not reopen",
      );
      await input("#temporary-url-template", "https://example.com/no-token");
      await button("Save");
      await pause();
      assert(
        document.querySelector("#temporary-url-template"),
        "Invalid template keeps the edit modal open",
      );
      assertEquals(
        element<HTMLInputElement>("#temporary-url-template").getAttribute(
          "aria-invalid",
        ),
        "true",
        "Invalid template exposes aria-invalid",
      );
      assert(
        document.querySelector("#temporary-url-template-error[role='alert']")
          ?.textContent?.length,
        "Invalid template exposes an alert error message",
      );
      assertEquals(
        valueAt(TEMPORARY_PANEL, "urlTemplate"),
        "https://web.archive.org/web/*/{url}",
        "Invalid template does not overwrite the saved configuration",
      );
      await button("Cancel");

      await click("#temporary-webpanel-edit");
      await until(
        () => document.querySelector("#temporary-width"),
        "Temporary panel edit modal did not reopen for save failure verification",
      );
      await input("#temporary-width", "512");
      faults.write = TEMPORARY_PANEL;
      try {
        await button("Save");
        await until(
          () => document.querySelector('[role="dialog"] [role="alert"]'),
          "Temporary panel edit save failure did not surface an error",
        );
        assertEquals(
          element<HTMLInputElement>("#temporary-width").value,
          "512",
          "Failed temporary panel save should retain the edited width",
        );
        assertEquals(
          valueAt(TEMPORARY_PANEL, "width"),
          500,
          "Failed temporary panel save must not update the stored width",
        );
        await button("Cancel");
      } finally {
        faults.write = "";
      }

      faults.write = TEMPORARY_PANEL;
      try {
        await click("#temporary-webpanel-enabled");
        await until(
          () =>
            !document.querySelector('[role="dialog"]') &&
            document.querySelector('[role="alert"]'),
          "Temporary panel toggle failure did not surface an error",
        );
        assertEquals(
          element<HTMLInputElement>("#temporary-webpanel-enabled").checked,
          true,
          "Failed temporary panel toggle should roll back to enabled",
        );
        assertEquals(
          valueAt(TEMPORARY_PANEL, "enabled"),
          true,
          "Failed temporary panel toggle must not update the stored state",
        );
      } finally {
        faults.write = "";
      }
      await click("#temporary-webpanel-enabled");
      await until(
        () => valueAt(TEMPORARY_PANEL, "enabled") === false,
        "Temporary panel toggle did not save after the injected failure cleared",
      );
    },
  });

  tests.push({
    name: "Firefox hover settings preserve other UI settings and reload",
    fn: async () => {
      const config = JSON.parse(String(prefs.get(DESIGN)));
      config.uiCustomization.chromeExtras = {
        ...config.uiCustomization.chromeExtras,
        autohideTab: true,
        sidebarOverlap: false,
        autohideSidebar: false,
        futureToggle: true,
      };
      prefs.set(DESIGN, JSON.stringify(config));
      await route("features/sidebar", "#firefox-sidebar-hover");
      await click("#firefox-sidebar-hover");
      await until(
        () =>
          valueAt(DESIGN, "uiCustomization.chromeExtras.sidebarOverlap") ===
            true &&
          valueAt(DESIGN, "uiCustomization.chromeExtras.autohideSidebar") ===
            true,
        "Firefox hover and overlay did not save together",
      );
      await route("features/sidebar", "#firefox-sidebar-hover");
      assert(
        element<HTMLInputElement>("#firefox-sidebar-overlay").checked &&
          element<HTMLInputElement>("#firefox-sidebar-hover").checked,
        "Firefox sidebar settings survive reload",
      );
      element<HTMLInputElement>("#firefox-sidebar-overlay").click();
      await pause(0);
      element<HTMLInputElement>("#firefox-sidebar-hover").click();
      await until(
        () =>
          valueAt(DESIGN, "uiCustomization.chromeExtras.sidebarOverlap") ===
            true &&
          valueAt(DESIGN, "uiCustomization.chromeExtras.autohideSidebar") ===
            true,
        "Rapid Firefox changes did not both save",
      );
      await route("features/sidebar", "#firefox-sidebar-hover");
      assert(
        element<HTMLInputElement>("#firefox-sidebar-overlay").checked &&
          element<HTMLInputElement>("#firefox-sidebar-hover").checked,
        "Rapid Firefox sidebar changes survive reload",
      );
      await click("#firefox-sidebar-overlay");
      await until(
        () =>
          valueAt(DESIGN, "uiCustomization.chromeExtras.sidebarOverlap") ===
            false &&
          valueAt(DESIGN, "uiCustomization.chromeExtras.autohideSidebar") ===
            false,
        "Disabling overlay did not disable Firefox hover",
      );
      assertEquals(
        valueAt(DESIGN, "uiCustomization.chromeExtras.autohideTab"),
        true,
        "Editing sidebar settings preserves other UI toggles",
      );
      assertEquals(
        valueAt(DESIGN, "uiCustomization.chromeExtras.futureToggle"),
        true,
        "Editing sidebar settings preserves future UI toggles",
      );
      assertEquals(
        valueAt(DESIGN, "futureKey"),
        "keep",
        "Other design settings survive",
      );
    },
  });
  tests.push({
    name: "Firefox sidebar load errors disable editing without changing config",
    fn: async () => {
      await click('a[href="/overview/home"]');
      const before = prefs.get(DESIGN);
      faults.read = DESIGN;
      try {
        await click('a[href="/features/sidebar"]');
        await until(
          () => document.querySelector('[role="alert"]'),
          "Firefox sidebar load error missing",
        );
        assert(
          element("#firefox-sidebar-overlay").matches(":disabled"),
          "Firefox sidebar settings remain disabled after a failed read",
        );
        assertEquals(
          prefs.get(DESIGN),
          before,
          "Failed read overwrote design config",
        );
      } finally {
        faults.read = "";
      }
      await route("features/sidebar", "#firefox-sidebar-hover");
    },
  });
  tests.push({
    name:
      "Legacy double-click preference loads and saves under the corrected key",
    fn: async () => {
      const original = prefs.get(DESIGN);
      assert(original !== undefined, "Design fixture should be initialized");
      try {
        for (const enabled of [true, false]) {
          const saved = JSON.parse(String(original));
          delete saved.tab.tabDoubleClickToClose;
          saved.tab.tabDubleClickToClose = enabled;
          prefs.set(DESIGN, JSON.stringify(saved));
          await route("features/design", "#double-click-close");
          assertEquals(
            element<HTMLInputElement>("#double-click-close").checked,
            enabled,
            "Legacy value should be displayed",
          );
          await toggle(
            "#double-click-close",
            DESIGN,
            "tab.tabDoubleClickToClose",
          );
          const updated = JSON.parse(String(prefs.get(DESIGN)));
          assert(
            !Object.hasOwn(updated.tab, "tabDubleClickToClose"),
            "Saving must remove the old key",
          );
          assertEquals(
            updated.futureKey,
            "keep",
            "Unrelated settings survive migration",
          );
          await route("features/design", "#double-click-close");
          assertEquals(
            element<HTMLInputElement>("#double-click-close").checked,
            !enabled,
            "Saved value survives reload",
          );
        }
      } finally {
        prefs.set(DESIGN, original);
      }
    },
  });
  tests.push({
    name: "Design initial load does not write settings",
    fn: async () => {
      writes.length = 0;
      await route("features/design", "#favicon-color");
      assert(
        !writes.some((write) => write.method === DESIGN),
        "Opening design rewrote preferences",
      );
    },
  });
  for (const [id, path] of designToggles) {
    tests.push({
      name: `Design ${id} saves and reloads`,
      fn: async () => {
        await route("features/design", `#${id}`);
        await toggle(`#${id}`, DESIGN, path);
        const expected = valueAt(DESIGN, path);
        await route("features/design", `#${id}`);
        assertEquals(
          element<HTMLInputElement>(`#${id}`).checked,
          expected,
          "Saved value reloads",
        );
      },
    });
  }
  tests.push({
    name:
      "Vertical tabs disable the stack switch without changing its saved preference",
    fn: async () => {
      const key = "floorp.tabstacks.enabled";
      const previous = prefs.get(key);
      prefs.set(key, true);
      try {
        await route("features/design", "#enable-tab-stacks");
        await click('input[name="style"][value="vertical"]');
        await until(
          () => element<HTMLInputElement>("#enable-tab-stacks").disabled,
          "Vertical mode must disable the stack switch",
        );
        assertEquals(
          valueAt(DESIGN, "tabbar.tabbarStyle"),
          "vertical",
          "Vertical choice saves",
        );
        // The interaction helper rejects disabled controls before clicking.
        // Use the native method to verify that the disabled input ignores it.
        element<HTMLInputElement>("#enable-tab-stacks").click();
        await pause();
        assertEquals(
          prefs.get(key),
          true,
          "Disabled switch preserves saved preference",
        );
        assert(
          element("#enable-tab-stacks").closest(".space-y-1")?.parentElement
            ?.textContent?.includes("vertical"),
          "The limitation is explained beside the switch",
        );
        await click('input[name="style"][value="horizontal"]');
        await until(
          () => !element<HTMLInputElement>("#enable-tab-stacks").disabled,
          "Horizontal mode enables the stack switch again",
        );
        assertEquals(
          element<HTMLInputElement>("#enable-tab-stacks").checked,
          true,
          "Returning to horizontal keeps the user's enabled setting",
        );
      } finally {
        if (previous === undefined) prefs.delete(key);
        else prefs.set(key, previous);
      }
    },
  });
  for (
    const [selector, path, values] of [
      ['input[name="design"]', "globalConfigs.userInterface", [
        "proton",
        "photon",
        "protonfix",
        "fluerial",
        "lepton",
      ]],
      ['input[name="style"]', "tabbar.tabbarStyle", [
        "vertical",
        "multirow",
        "horizontal",
      ]],
      ['input[name="position"]', "tabbar.tabbarPosition", [
        "hide-horizontal-tabbar",
        "optimise-to-vertical-tabbar",
        "bottom-of-navigation-toolbar",
        "bottom-of-window",
        "default",
      ]],
      ['input[name="tabOpenPosition"]', "tab.tabOpenPosition", [0, 1, -1]],
      ['input[name="navbarPosition"]', "uiCustomization.navbar.position", [
        "bottom",
        "top",
      ]],
      [
        'input[name="bookmarkBarPosition"]',
        "uiCustomization.bookmarkBar.position",
        ["bottom", "top"],
      ],
    ] as const
  ) {
    tests.push({
      name: `Design ${path} choices`,
      fn: async () => {
        await route("features/design", "#favicon-color");
        for (const value of values) {
          await click(`${selector}[value="${value}"]`);
          await until(
            () => valueAt(DESIGN, path) === value,
            `${path} did not save ${value}`,
          );
        }
      },
    });
  }
  tests.push({
    name: "Design numeric fields and multirow settings",
    fn: async () => {
      await route("features/design", "#tab-min-width");
      for (
        const [selector, path, value] of [[
          "#tab-min-width",
          "tab.tabMinWidth",
          120,
        ], ["#tab-min-height", "tab.tabMinHeight", 40]] as const
      ) {
        await input(selector, String(value));
        await until(
          () => valueAt(DESIGN, path) === value,
          `${path} numeric save`,
        );
      }
      await click('input[name="style"][value="multirow"]');
      await toggle(
        'input[name="maxRowEnabled"]',
        DESIGN,
        "tabbar.multiRowTabBar.maxRowEnabled",
      );
      await input('input[name="maxRow"]', "5");
      await until(
        () => valueAt(DESIGN, "tabbar.multiRowTabBar.maxRow") === 5,
        "Row count saves",
      );
      await toggle(
        "#multirow-tab-newtab-inside",
        DESIGN,
        "uiCustomization.multirowTab.newtabInsideEnabled",
      );
      await route("features/design", 'input[name="maxRow"]');
      assertEquals(
        element<HTMLInputElement>('input[name="maxRow"]').value,
        "5",
        "Row count reloads",
      );
    },
  });
  tests.push({
    name: "Design preserves unexposed nested preferences",
    fn: () => {
      assertEquals(
        valueAt(DESIGN, "futureKey"),
        "keep",
        "Top-level key survives",
      );
      assertEquals(
        valueAt(DESIGN, "uiCustomization.navbar.futureKey"),
        "keep",
        "Nested key survives",
      );
    },
  });
  for (
    const [id, key] of [
      ["split-view-dnd-create", "floorp.splitView.dragToSplitCreate.enabled"],
      ["enable-tab-stacks", "floorp.tabstacks.enabled"],
      ["taskbar-tab-previews", "browser.taskbar.previews.enable"],
    ]
  ) {
    tests.push({
      name: `${id} independent preference`,
      fn: async () => {
        await route("features/design", `#${id}`);
        await toggle(`#${id}`, key);
        const expected = prefs.get(key);
        await route("features/design", `#${id}`);
        assertEquals(
          element<HTMLInputElement>(`#${id}`).checked,
          expected,
          "Independent preference reloads",
        );
      },
    });
  }
  tests.push({
    name: "New window behavior choices",
    fn: async () => {
      await route("features/design", "#open-new-window-behavior");
      for (const value of [1, 2, 3]) {
        await input("#open-new-window-behavior", String(value));
        await until(
          () => prefs.get("browser.link.open_newwindow") === value,
          "Window behavior save",
        );
      }
    },
  });
  for (
    const [routeName, id, key, path] of [
      ["workspaces", "enable-workspaces", "floorp.workspaces.enabled", ""],
      ["workspaces", "close-popup", WORKSPACES, "closePopupAfterClick"],
      ["workspaces", "show-name", WORKSPACES, "showWorkspaceNameOnToolbar"],
      [
        "workspaces",
        "exit-on-last-tab-close",
        WORKSPACES,
        "exitOnLastTabClose",
      ],
      ["workspaces", "manage-bms", WORKSPACES, "manageOnBms"],
      ["sidebar", "enable-panel", "floorp.panelSidebar.enabled", ""],
      ["sidebar", "auto-unload", PANEL, "autoUnload"],
      ["webapps", "enable-pwa", "floorp.browser.ssb.enabled", ""],
      ["webapps", "show-toolbar", PWA, "showToolbar"],
      ["performance", "idle-memory-reclaim-enabled", MEMORY, "enabled"],
    ]
  ) {
    tests.push({
      name: `${routeName} ${id} saves and reloads`,
      fn: async () => {
        await route(`features/${routeName}`, `#${id}`);
        await toggle(`#${id}`, key, path || undefined);
        const expected = element<HTMLInputElement>(`#${id}`).checked;
        await route(`features/${routeName}`, `#${id}`);
        assertEquals(
          element<HTMLInputElement>(`#${id}`).checked,
          expected,
          "Value reloads",
        );
      },
    });
  }
  tests.push({
    name: "Panel width and side save and reload",
    fn: async () => {
      await route("features/sidebar", "#global-width");
      await input("#global-width", "450");
      await until(
        () => valueAt(PANEL, "globalWidth") === 450,
        "Panel width save",
      );
      await click('input[name="position"][value="start"]');
      await until(
        () => valueAt(PANEL, "position_start") === true,
        "Panel position save",
      );
      await route("features/sidebar", "#global-width");
      assertEquals(
        element<HTMLInputElement>("#global-width").value,
        "450",
        "Panel width reload",
      );
      assertEquals(
        valueAt(PANEL, "futureKey"),
        "keep",
        "Unexposed panel settings survive",
      );
    },
  });
  for (
    const [locale, draft, expected] of [
      ["ja-JP", "１２３", 123],
      ["ja-JP", "１２３.５", 124],
      ["ar", "١٢٣", 123],
      ["ar", "١٢٣٫٥", 124],
      ["de", "123,5", 124],
      ["en-US", "123.4999", 123],
    ] as const
  ) {
    tests.push({
      name:
        `Memory seconds parse ${locale} draft ${draft} without losing its value`,
      fn: async () => {
        prefs.set(
          MEMORY,
          JSON.stringify({
            enabled: true,
            idleThresholdSec: 300,
            pollIntervalSec: 60,
            minIntervalSec: 300,
            minResidentMB: 400,
          }),
        );
        const selector = "#idle-memory-reclaim-idle-threshold";
        await route("features/performance", selector);
        const originalLocale = i18n.language;
        try {
          await i18n.changeLanguage(locale);
          await pause(80);
          const target = element<HTMLInputElement>(selector);
          await until(() => !target.disabled, "Localized field ready");
          await input(selector, draft);
          await pause(80);
          assert(target.value !== "", "Accepted digits were erased");
          assertEquals(
            valueAt(MEMORY, "idleThresholdSec"),
            300,
            "Draft saved early",
          );
          target.blur();
          await until(
            () => valueAt(MEMORY, "idleThresholdSec") === expected,
            "Localized value was not committed correctly",
          );
          assertEquals(
            target.value,
            new Intl.NumberFormat(locale, {
              useGrouping: false,
            }).format(expected),
            "Committed value is formatted for the UI locale",
          );
        } finally {
          element<HTMLInputElement>(selector).blur();
          await i18n.changeLanguage(originalLocale);
          await pause(80);
        }
      },
    });
  }
  tests.push({
    name: "Memory seconds keep a separately typed decimal separator",
    fn: async () => {
      prefs.set(
        MEMORY,
        JSON.stringify({
          enabled: true,
          idleThresholdSec: 300,
          pollIntervalSec: 60,
          minIntervalSec: 300,
          minResidentMB: 400,
        }),
      );
      const selector = "#idle-memory-reclaim-idle-threshold";
      await route("features/performance", selector);
      const target = element<HTMLInputElement>(selector);
      const setNativeValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      assert(setNativeValue, "Native value setter missing");
      const type = async (value: string, data: string) => {
        setNativeValue.call(target, value);
        target.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            data,
            inputType: "insertText",
          }),
        );
        // Let the controlled-value watcher and deferred DOM write run.
        await pause(80);
      };
      const originalLocale = i18n.language;
      try {
        await i18n.changeLanguage("de");
        await pause(80);
        await until(() => !target.disabled, "Localized field ready");
        target.focus();
        await type("123", "3");
        await type("123,", ",");
        assertEquals(target.value, "123,", "Decimal separator was dropped");
        await type("123,5", "5");
        assertEquals(target.value, "123,5", "Separator draft was reformatted");
        target.blur();
        await until(
          () => valueAt(MEMORY, "idleThresholdSec") === 124,
          "Localized decimal did not commit",
        );
      } finally {
        target.blur();
        await i18n.changeLanguage(originalLocale);
        await pause(80);
      }
    },
  });
  tests.push({
    name: "Memory seconds step cumulatively from the visible draft",
    fn: async () => {
      prefs.set(
        MEMORY,
        JSON.stringify({
          enabled: true,
          idleThresholdSec: 300,
          pollIntervalSec: 60,
          minIntervalSec: 300,
          minResidentMB: 400,
        }),
      );
      const selector = "#idle-memory-reclaim-idle-threshold";
      await route("features/performance", selector);
      const target = element<HTMLInputElement>(selector);
      await until(() => !target.disabled, "Ready");
      const setNativeValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      assert(setNativeValue, "Native value setter missing");
      const type = async (value: string, data: string) => {
        setNativeValue.call(target, value);
        target.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            data,
            inputType: "insertText",
          }),
        );
        await pause(80);
      };
      const step = async (key: string, shiftKey = false) => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, key, shiftKey }),
        );
        await pause(80);
      };
      const trigger = (part: string) => {
        const control = target.parentElement?.querySelector(
          `[data-part="${part}"]`,
        );
        assert(control, `Stepper ${part} missing`);
        for (const type of ["pointerdown", "pointerup", "click"]) {
          control.dispatchEvent(
            new MouseEvent(type, { bubbles: true, cancelable: true }),
          );
        }
      };
      try {
        target.focus();
        await step("ArrowUp");
        await step("ArrowUp");
        assertEquals(target.value, "302", "Repeated steps did not accumulate");
        assertEquals(
          valueAt(MEMORY, "idleThresholdSec"),
          302,
          "Accumulated step not saved",
        );
        await type("123", "3");
        await step("ArrowUp");
        assertEquals(target.value, "124", "Step ignored the typed draft");
        assertEquals(
          valueAt(MEMORY, "idleThresholdSec"),
          124,
          "Draft-based step not saved",
        );
        await step("ArrowDown");
        await step("ArrowDown");
        assertEquals(target.value, "122", "Down steps did not accumulate");
        await step("ArrowUp", true);
        assertEquals(target.value, "132", "Shift step was not 10 units");
        trigger("increment-trigger");
        await pause(80);
        assertEquals(target.value, "133", "Plus button ignored the draft");
        trigger("decrement-trigger");
        await pause(80);
        assertEquals(target.value, "132", "Minus button ignored the draft");
        assertEquals(
          valueAt(MEMORY, "idleThresholdSec"),
          132,
          "Button step not saved",
        );
        await type("5", "5");
        trigger("increment-trigger");
        await pause(80);
        assertEquals(
          target.value,
          "60",
          "Below-minimum draft was not clamped once",
        );
        assertEquals(
          valueAt(MEMORY, "idleThresholdSec"),
          60,
          "Focus steal committed twice",
        );
        assertEquals(
          document.activeElement === target,
          true,
          "Button press stole input focus",
        );
        await step("ArrowUp");
        assertEquals(target.value, "61", "Focus lost after button press");
        target.dispatchEvent(
          new CompositionEvent("compositionstart", { bubbles: true, data: "" }),
        );
        const composingArrow = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "ArrowUp",
        });
        target.dispatchEvent(composingArrow);
        await pause(80);
        assertEquals(target.value, "61", "Composition arrow stepped the value");
        assertEquals(
          valueAt(MEMORY, "idleThresholdSec"),
          61,
          "Composition arrow committed a step",
        );
        target.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true, data: "" }),
        );
        const nativeComposing = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "ArrowUp",
          isComposing: true,
        });
        target.dispatchEvent(nativeComposing);
        await pause(80);
        assertEquals(
          nativeComposing.defaultPrevented,
          false,
          "isComposing arrow was suppressed",
        );
        assertEquals(target.value, "61", "isComposing arrow stepped the value");
        const consumedByIme = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "ArrowUp",
          keyCode: 229,
        });
        target.dispatchEvent(consumedByIme);
        await pause(80);
        assertEquals(
          consumedByIme.defaultPrevented,
          false,
          "IME-consumed arrow was suppressed",
        );
        assertEquals(target.value, "61", "IME-consumed arrow stepped the value");
        assertEquals(
          valueAt(MEMORY, "idleThresholdSec"),
          61,
          "IME-consumed arrow committed a step",
        );
        await step("ArrowUp");
        assertEquals(
          target.value,
          "62",
          "Step did not resume after composition",
        );
      } finally {
        target.blur();
        await pause(80);
      }
    },
  });
  tests.push({
    name: "Memory seconds retain composition drafts until commit or cancel",
    fn: async () => {
      prefs.set(
        MEMORY,
        JSON.stringify({
          enabled: true,
          idleThresholdSec: 123,
          pollIntervalSec: 60,
          minIntervalSec: 300,
          minResidentMB: 400,
          reclaimOnGhostWindows: true,
        }),
      );
      const selector = "#idle-memory-reclaim-idle-threshold";
      await route("features/performance", selector);
      const target = element<HTMLInputElement>(selector);
      await until(() => target.value === "123" && !target.disabled, "Ready");
      const setNativeValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      assert(setNativeValue, "Native value setter missing");
      const compose = (type: string, data: string) => {
        target.dispatchEvent(
          new CompositionEvent(type, { bubbles: true, data }),
        );
      };
      const draft = async (value: string, caret: number, data: string) => {
        setNativeValue.call(target, value);
        target.setSelectionRange(caret, caret);
        target.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            data,
            inputType: "insertCompositionText",
            isComposing: true,
          }),
        );
        // Allow Ark's controlled-value watcher and deferred DOM write to run.
        await pause(80);
        assertEquals(target.value, value, "Composition text was formatted");
        assertEquals(target.selectionStart, caret, "Composition caret moved");
        assertEquals(valueAt(MEMORY, "idleThresholdSec"), 123, "Draft saved");
      };
      target.focus();
      target.setSelectionRange(1, 1);
      try {
        compose("compositionstart", "");
        await draft("1４23", 2, "４");
        await draft("1４５23", 3, "４５");
        await draft("14523", 3, "45");
        compose("compositionend", "45");
        await pause(80);
        assertEquals(target.value, "14523", "Converted text lost");
        assertEquals(target.selectionStart, 3, "Commit caret moved");
        compose("compositionstart", "");
        await draft("145６23", 4, "６");
        await draft("14523", 3, "");
        compose("compositionend", "");
        await pause(80);
        assertEquals(target.value, "14523", "Cancelled text retained");
        assertEquals(target.selectionStart, 3, "Cancel caret moved");
        target.blur();
        await until(
          () => valueAt(MEMORY, "idleThresholdSec") === 14523,
          "Completed value not saved",
        );
      } finally {
        // A failed assertion must not leave a composition active for the next case.
        compose("compositionend", "");
        target.blur();
        await pause(80);
      }
    },
  });
  tests.push({
    name: "Memory seconds preserve caret during consecutive insertion",
    fn: async () => {
      prefs.set(
        MEMORY,
        JSON.stringify({
          enabled: true,
          idleThresholdSec: 123,
          pollIntervalSec: 60,
          minIntervalSec: 300,
          minResidentMB: 400,
          reclaimOnGhostWindows: true,
        }),
      );
      const selector = "#idle-memory-reclaim-idle-threshold";
      await route("features/performance", selector);
      const target = element<HTMLInputElement>(selector);
      await until(
        () => target.value === "123" && !target.disabled,
        "Seconds field not ready",
      );
      target.focus();
      target.setSelectionRange(1, 1);
      for (const digit of ["9", "8", "7"]) {
        assert(
          document.execCommand("insertText", false, digit),
          "Text insertion failed",
        );
        await pause(80);
      }
      assertEquals(
        target.value,
        "198723",
        "Digits remain in the intended order",
      );
      assertEquals(
        target.selectionStart,
        4,
        "Caret remains after inserted digits",
      );
      target.blur();
      await until(
        () => valueAt(MEMORY, "idleThresholdSec") === 198723,
        "Seconds were not committed",
      );
    },
  });
  tests.push({
    name: "Memory seconds keep Home and End as caret keys",
    fn: async () => {
      prefs.set(
        MEMORY,
        JSON.stringify({
          enabled: true,
          idleThresholdSec: 500,
          pollIntervalSec: 60,
          minIntervalSec: 300,
          minResidentMB: 400,
        }),
      );
      const selector = "#idle-memory-reclaim-idle-threshold";
      await route("features/performance", selector);
      const target = element<HTMLInputElement>(selector);
      await until(() => target.value === "500" && !target.disabled, "Ready");
      target.focus();
      try {
        for (const key of ["Home", "End"]) {
          const event = new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            key,
          });
          target.dispatchEvent(event);
          await pause(80);
          assertEquals(event.defaultPrevented, false, `${key} was suppressed`);
          assertEquals(target.value, "500", `${key} replaced the value`);
        }
        target.setSelectionRange(0, 0);
        assert(
          document.execCommand("insertText", false, "7"),
          "Text insertion failed",
        );
        await pause(80);
        assertEquals(target.value, "7500", "Digit not inserted at start");
        assertEquals(valueAt(MEMORY, "idleThresholdSec"), 500, "Draft saved");
      } finally {
        target.blur();
        await pause(80);
      }
    },
  });
  tests.push({
    name: "Memory stepper buttons repeat while held",
    fn: async () => {
      prefs.set(
        MEMORY,
        JSON.stringify({
          enabled: true,
          idleThresholdSec: 300,
          pollIntervalSec: 60,
          minIntervalSec: 300,
          minResidentMB: 400,
        }),
      );
      const selector = "#idle-memory-reclaim-idle-threshold";
      await route("features/performance", selector);
      const target = element<HTMLInputElement>(selector);
      await until(() => target.value === "300" && !target.disabled, "Ready");
      const press = async (part: string, holdMs: number) => {
        const control = target.parentElement?.querySelector(
          `[data-part="${part}"]`,
        );
        assert(control, `Stepper ${part} missing`);
        control.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0 }),
        );
        await pause(holdMs);
        control.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        control.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await pause(80);
      };
      target.focus();
      try {
        await press("increment-trigger", 700);
        const held = Number(target.value);
        assert(held > 302, `Held plus stepped only to ${held}`);
        assertEquals(
          valueAt(MEMORY, "idleThresholdSec"),
          held,
          "Held steps not saved",
        );
        await pause(200);
        assertEquals(
          Number(target.value),
          held,
          "Stepping continued after release",
        );
        await press("decrement-trigger", 700);
        assert(
          Number(target.value) < held - 2,
          "Held minus did not repeat",
        );
        await press("increment-trigger", 0);
        const tapped = Number(target.value);
        await press("increment-trigger", 0);
        assertEquals(Number(target.value), tapped + 1, "Tap stepped twice");
      } finally {
        target.blur();
        await pause(80);
      }
    },
  });
  tests.push({
    name: "Memory fields commit, clamp and reload",
    fn: async () => {
      await route("features/performance", "#idle-memory-reclaim-enabled");
      if (
        !element<HTMLInputElement>("#idle-memory-reclaim-enabled").checked
      ) await click("#idle-memory-reclaim-enabled");
      for (
        const [id, key, value] of [["idle-threshold", "idleThresholdSec", 90], [
          "min-interval",
          "minIntervalSec",
          180,
        ], ["min-resident", "minResidentMB", 0]] as const
      ) {
        const selector = `#idle-memory-reclaim-${id}`;
        const before = valueAt(MEMORY, key);
        await input(selector, String(value));
        assertEquals(valueAt(MEMORY, key), before, "Typing is draft");
        element<HTMLInputElement>(selector).blur();
        await until(() => valueAt(MEMORY, key) === value, `${key} commits`);
        await route("features/performance", selector);
        assertEquals(
          element<HTMLInputElement>(selector).value,
          String(value),
          "Number reloads",
        );
      }
      await input("#idle-memory-reclaim-idle-threshold", "1");
      element<HTMLInputElement>("#idle-memory-reclaim-idle-threshold").blur();
      await until(
        () => valueAt(MEMORY, "idleThresholdSec") === 60,
        "Minimum clamps",
      );
      assertEquals(
        element<HTMLInputElement>("#idle-memory-reclaim-idle-threshold").value,
        "60",
        "Clamped number shown",
      );
      assertEquals(
        valueAt(MEMORY, "pollIntervalSec"),
        60,
        "Hidden memory preference preserved",
      );
    },
  });
  tests.push({
    name: "Workspaces failure is visible and retry preserves edit",
    fn: async () => {
      await route("features/workspaces", "#show-name");
      const before = valueAt(WORKSPACES, "showWorkspaceNameOnToolbar");
      faults.write = WORKSPACES;
      try {
        await click("#show-name");
        await until(
          () => document.querySelector('[role="alert"]'),
          "Save failure not shown",
        );
        globalThis.dispatchEvent(new Event("focus"));
        await pause();
        assertEquals(
          element<HTMLInputElement>("#show-name").checked,
          !before,
          "Failed edit retained",
        );
      } finally {
        faults.write = "";
      }
      await button("Retry");
      await until(
        () => valueAt(WORKSPACES, "showWorkspaceNameOnToolbar") === !before,
        "Retry did not save",
      );
    },
  });
  tests.push({
    name: "Unexposed workspace and PWA settings survive edits",
    fn: () => {
      assertEquals(
        valueAt(WORKSPACES, "futureKey"),
        "keep",
        "Workspace hidden data",
      );
      assertEquals(valueAt(PWA, "futureKey"), "keep", "PWA hidden data");
    },
  });
  for (
    const [path, key, selector] of [
      ["design", DESIGN, "#favicon-color"],
      ["workspaces", WORKSPACES, "#show-name"],
      ["sidebar", PANEL, "#global-width"],
      ["webapps", PWA, "#enable-pwa"],
    ]
  ) {
    tests.push({
      name: `${path} failed load disables editing without overwriting settings`,
      fn: async () => {
        await click('a[href="/overview/home"]');
        const before = prefs.get(key);
        faults.read = key;
        try {
          await click(`a[href="/features/${path}"]`);
          await until(
            () => document.querySelector("[role=alert]"),
            "Load error missing",
          );
          assert(
            element(selector).matches(":disabled"),
            "Editing enabled after failed load",
          );
          assertEquals(
            prefs.get(key),
            before,
            "Failed read overwrote configuration",
          );
        } finally {
          faults.read = "";
        }
        await route(`features/${path}`, selector);
      },
    });
  }
  tests.push({
    name: "Design style saves only sidebar.verticalTabs",
    fn: async () => {
      const originalDesign = prefs.get(DESIGN);
      const hadVerticalTabs = prefs.has("sidebar.verticalTabs");
      const originalVerticalTabs = prefs.get("sidebar.verticalTabs");
      try {
        const saved = JSON.parse(String(originalDesign));
        saved.tabbar.tabbarStyle = "horizontal";
        prefs.set(DESIGN, JSON.stringify(saved));
        prefs.delete("sidebar.revamp");
        await route(
          "features/design",
          'input[name="style"][value="horizontal"]',
        );

        await click('input[name="style"][value="vertical"]');
        await until(
          () => prefs.get("sidebar.verticalTabs") === true,
          "Vertical tabs pref was not enabled",
        );
        assert(
          !prefs.has("sidebar.revamp"),
          "Floorp must not write sidebar.revamp",
        );

        await click('input[name="style"][value="multirow"]');
        await until(
          () => prefs.get("sidebar.verticalTabs") === false,
          "Multirow did not disable native vertical tabs",
        );
        assert(
          !prefs.has("sidebar.revamp"),
          "Floorp must not write sidebar.revamp for multirow",
        );

        await click('input[name="style"][value="horizontal"]');
        await until(
          () => prefs.get("sidebar.verticalTabs") === false,
          "Horizontal did not disable native vertical tabs",
        );
        assert(
          !prefs.has("sidebar.revamp"),
          "Floorp must not write sidebar.revamp for horizontal",
        );
      } finally {
        if (originalDesign === undefined) prefs.delete(DESIGN);
        else prefs.set(DESIGN, originalDesign);
        if (hadVerticalTabs && originalVerticalTabs !== undefined) {
          prefs.set("sidebar.verticalTabs", originalVerticalTabs);
        } else {
          prefs.delete("sidebar.verticalTabs");
        }
        prefs.delete("sidebar.revamp");
      }
    },
  });
  tests.push({
    name: "Design reflects native vertical tabs turned off",
    fn: async () => {
      const originalDesign = prefs.get(DESIGN);
      const hadVerticalTabs = prefs.has("sidebar.verticalTabs");
      const originalVerticalTabs = prefs.get("sidebar.verticalTabs");
      try {
        const saved = JSON.parse(String(originalDesign));
        saved.tabbar.tabbarStyle = "vertical";
        prefs.set(DESIGN, JSON.stringify(saved));
        prefs.set("sidebar.verticalTabs", false);
        await route(
          "features/design",
          'input[name="style"][value="horizontal"]',
        );
        assert(
          element<HTMLInputElement>('input[name="style"][value="horizontal"]')
            .checked,
          "The Hub must show horizontal when native vertical tabs are off",
        );
        assertEquals(
          valueAt(DESIGN, "tabbar.tabbarStyle"),
          "vertical",
          "Loading the page must not rewrite the stored config",
        );
      } finally {
        if (originalDesign === undefined) prefs.delete(DESIGN);
        else prefs.set(DESIGN, originalDesign);
        if (hadVerticalTabs && originalVerticalTabs !== undefined) {
          prefs.set("sidebar.verticalTabs", originalVerticalTabs);
        } else {
          prefs.delete("sidebar.verticalTabs");
        }
      }
    },
  });
  tests.push({
    name: "Design keeps vertical when the native pref is unavailable",
    fn: async () => {
      const originalDesign = prefs.get(DESIGN);
      const hadVerticalTabs = prefs.has("sidebar.verticalTabs");
      const originalVerticalTabs = prefs.get("sidebar.verticalTabs");
      try {
        const saved = JSON.parse(String(originalDesign));
        saved.tabbar.tabbarStyle = "vertical";
        prefs.set(DESIGN, JSON.stringify(saved));
        prefs.delete("sidebar.verticalTabs");
        await route("features/design", 'input[name="style"][value="vertical"]');
        assert(
          element<HTMLInputElement>('input[name="style"][value="vertical"]')
            .checked,
          "A missing native pref must fall back to the stored config",
        );
      } finally {
        if (originalDesign === undefined) prefs.delete(DESIGN);
        else prefs.set(DESIGN, originalDesign);
        if (hadVerticalTabs && originalVerticalTabs !== undefined) {
          prefs.set("sidebar.verticalTabs", originalVerticalTabs);
        } else {
          prefs.delete("sidebar.verticalTabs");
        }
      }
    },
  });
  tests.push({
    name: "Design unrelated edits leave native vertical tabs untouched",
    fn: async () => {
      const originalDesign = prefs.get(DESIGN);
      const hadVerticalTabs = prefs.has("sidebar.verticalTabs");
      const originalVerticalTabs = prefs.get("sidebar.verticalTabs");
      try {
        const saved = JSON.parse(String(originalDesign));
        saved.tabbar.tabbarStyle = "vertical";
        saved.globalConfigs.faviconColor = false;
        prefs.set(DESIGN, JSON.stringify(saved));
        prefs.set("sidebar.verticalTabs", true);
        await route("features/design", "#favicon-color");
        await toggle("#favicon-color", DESIGN, "globalConfigs.faviconColor");
        assertEquals(
          prefs.get("sidebar.verticalTabs"),
          true,
          "Unrelated edits must not change the native vertical tabs pref",
        );
        assertEquals(
          valueAt(DESIGN, "tabbar.tabbarStyle"),
          "vertical",
          "Unrelated edits must keep the effective style",
        );
      } finally {
        if (originalDesign === undefined) prefs.delete(DESIGN);
        else prefs.set(DESIGN, originalDesign);
        if (hadVerticalTabs && originalVerticalTabs !== undefined) {
          prefs.set("sidebar.verticalTabs", originalVerticalTabs);
        } else {
          prefs.delete("sidebar.verticalTabs");
        }
      }
    },
  });
  tests.push({
    name: "Design unrelated edits heal a stale vertical config",
    fn: async () => {
      const originalDesign = prefs.get(DESIGN);
      const hadVerticalTabs = prefs.has("sidebar.verticalTabs");
      const originalVerticalTabs = prefs.get("sidebar.verticalTabs");
      try {
        const saved = JSON.parse(String(originalDesign));
        saved.tabbar.tabbarStyle = "vertical";
        saved.globalConfigs.faviconColor = false;
        prefs.set(DESIGN, JSON.stringify(saved));
        prefs.set("sidebar.verticalTabs", false);
        await route("features/design", "#favicon-color");
        await toggle("#favicon-color", DESIGN, "globalConfigs.faviconColor");
        assertEquals(
          valueAt(DESIGN, "tabbar.tabbarStyle"),
          "horizontal",
          "Saving must persist the effective native style",
        );
        assertEquals(
          prefs.get("sidebar.verticalTabs"),
          false,
          "Native vertical tabs must stay off",
        );
      } finally {
        if (originalDesign === undefined) prefs.delete(DESIGN);
        else prefs.set(DESIGN, originalDesign);
        if (hadVerticalTabs && originalVerticalTabs !== undefined) {
          prefs.set("sidebar.verticalTabs", originalVerticalTabs);
        } else {
          prefs.delete("sidebar.verticalTabs");
        }
      }
    },
  });
  tests.push({
    name: "Design unrelated edits keep a newer stored style",
    fn: async () => {
      const originalDesign = prefs.get(DESIGN);
      const hadVerticalTabs = prefs.has("sidebar.verticalTabs");
      const originalVerticalTabs = prefs.get("sidebar.verticalTabs");
      try {
        const saved = JSON.parse(String(originalDesign));
        saved.tabbar.tabbarStyle = "multirow";
        saved.globalConfigs.faviconColor = false;
        prefs.set(DESIGN, JSON.stringify(saved));
        prefs.set("sidebar.verticalTabs", false);
        await route("features/design", "#favicon-color");
        // The loaded form still shows multirow, but the stored style has
        // meanwhile been written to horizontal (e.g. a native on/off toggle
        // in another window). An unrelated save must keep the newer style.
        const newer = JSON.parse(String(prefs.get(DESIGN)));
        newer.tabbar.tabbarStyle = "horizontal";
        prefs.set(DESIGN, JSON.stringify(newer));
        await toggle("#favicon-color", DESIGN, "globalConfigs.faviconColor");
        assertEquals(
          valueAt(DESIGN, "tabbar.tabbarStyle"),
          "horizontal",
          "Unrelated edits must not revert a newer stored style",
        );
      } finally {
        if (originalDesign === undefined) prefs.delete(DESIGN);
        else prefs.set(DESIGN, originalDesign);
        if (hadVerticalTabs && originalVerticalTabs !== undefined) {
          prefs.set("sidebar.verticalTabs", originalVerticalTabs);
        } else {
          prefs.delete("sidebar.verticalTabs");
        }
      }
    },
  });
  await executeCases(tests);
}

export async function runAllTests() {
  await runFixture("http://localhost:5196/test/integration/index.html");
}
