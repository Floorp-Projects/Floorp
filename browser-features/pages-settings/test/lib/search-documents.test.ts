// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
import { createInstance } from "i18next";
import {
  buildSearchDocuments,
  normalizeSearchText,
} from "../../src/lib/search/index.tsx";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";

const tests: TestCase[] = [
  {
    name:
      "Search includes translated and fallback setting labels without rendering pages",
    fn: async () => {
      const i18n = createInstance();
      await i18n.init({
        lng: "ja-JP",
        fallbackLng: "en-US",
        initImmediate: false,
        defaultNS: "translations",
        ns: ["translations"],
        resources: {
          "en-US": {
            translations: {
              pages: { workspaces: "Workspaces", contextMenu: "Context menus" },
              contextMenu: {
                description: "Choose and arrange browser menu items",
                independentProfile: "Independent profile",
              },
              design: {
                hideTabBar: "Hide Tab Bar (Horizontal or Multi-row)",
                hideTabBarDescription: "Window control buttons are not moved.",
                hideTabBarAndTitleBar: "Hide Tab Bar & Title Bar",
                hideTabBarAndTitleBarDescription:
                  "Window control buttons move to the navigation bar.",
                "chrome-extras": {
                  hidden: {
                    tabbar: "Hide Tab Bar Completely",
                    tabbarNote:
                      "When enabled, window control buttons may be hidden together with the tab bar.",
                  },
                },
              },
              workspaces: {
                title: "Workspaces",
                toolbar: "Show workspace name on toolbar",
                showWorkspaceNameOnToolbar:
                  "Show workspace name next to the icon",
                manageOnBms: "Manage workspaces on Floorp sidebar",
                manageOnBmsDescription:
                  "You won't be able to manage workspaces using the toolbar button.",
              },
              panelSidebar: {
                preferOverFirefoxSidebar: "Prioritize panel sidebar tools",
                preferOverFirefoxSidebarDescription:
                  "Open registered tools in the panel sidebar instead of the Firefox sidebar.",
              },
            },
          },
          "ja-JP": {
            translations: {
              pages: { workspaces: "ワークスペース" },
              workspaces: { title: "作業環境" },
            },
          },
        },
      });
      const documents = buildSearchDocuments(i18n);
      const workspace = documents.find((document) =>
        document.id === "workspaces"
      );
      assert(workspace, "Workspace search document exists");
      assertEquals(workspace!.title, "ワークスペース", "Localized title");
      assert(
        workspace!.textContent.includes("作業環境"),
        "Localized setting labels are indexed",
      );
      assert(
        workspace!.textContent.includes("Show workspace name on toolbar"),
        "Missing locale leaves use the UI fallback",
      );
      assertEquals(
        workspace!.route,
        "/features/workspaces",
        "Existing deep link remains stable",
      );
      assert(
        !workspace!.textContent.includes("Manage workspaces on Floorp sidebar"),
        "Removed visibility setting label is not indexed for the old page",
      );
      assert(
        !workspace!.textContent.includes("toolbar button"),
        "Removed toolbar restriction description is not indexed",
      );
      const contextMenu = documents.find((document) =>
        document.id === "context-menu"
      );
      assert(contextMenu, "Context menu settings are indexed");
      assertEquals(
        contextMenu.route,
        "/features/context-menu",
        "Context menu search opens the lazy settings route",
      );
      assert(
        contextMenu.textContent.includes("Independent profile"),
        "Context menu controls are searchable without mounting the editor",
      );
      const field = documents.find((document) =>
        document.route === "/features/workspaces?setting=show-name"
      );
      assert(field, "A stable input destination is indexed");
      assertEquals(
        field!.title,
        "Show workspace name next to the icon",
        "Field title uses fallback translation",
      );
      const redirectField = documents.find((document) =>
        document.route ===
          "/features/sidebar?setting=prefer-over-firefox-sidebar"
      );
      assert(
        redirectField,
        "Native-sidebar redirect preference is indexed as a direct field",
      );
      assertEquals(
        redirectField!.title,
        "Prioritize panel sidebar tools",
        "Redirect field title uses the visible setting label",
      );
      assert(
        redirectField!.preview.includes("instead of the Firefox sidebar"),
        "Redirect field preview explains the behavior",
      );
      const tabbarHidingRoutes = documents.filter((document) =>
        document.id.startsWith("field:") &&
        (document.route.includes("position-hide-horizontal-tabbar") ||
          document.route.includes("position-optimise-to-vertical-tabbar") ||
          document.route.includes("hidden-tabbar"))
      ).map((document) => document.route).sort();
      assertEquals(
        JSON.stringify(tabbarHidingRoutes),
        JSON.stringify([
          "/features/design/chrome-extras?setting=hidden-tabbar",
          "/features/design?setting=position-hide-horizontal-tabbar",
          "/features/design?setting=position-optimise-to-vertical-tabbar",
        ]),
        "All three tab bar hiding destinations are indexed",
      );
      const windowControlMatches = documents.filter((document) =>
        document.id.startsWith("field:") &&
        document.normalizedText.includes("window control buttons")
      );
      assertEquals(
        windowControlMatches.length,
        3,
        "Window control button descriptions are searchable on each direct destination",
      );
      assertEquals(
        new Set(documents.map((document) => document.id)).size,
        documents.length,
        "Document IDs are unique",
      );
    },
  },
  {
    name: "Search normalizes case, width and diacritics",
    fn: () => {
      assertEquals(
        normalizeSearchText("  ＦＬＯＯＲＰ  Café "),
        "floorp cafe",
        "Normalized query",
      );
    },
  },
];
export async function runAllTests(): Promise<void> {
  await runTests("search-documents.test.ts", tests);
}
