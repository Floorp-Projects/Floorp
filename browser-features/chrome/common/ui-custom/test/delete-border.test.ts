// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
//
// Regression tests for "Round the corners of pages". The modern Gecko content
// area is clipped by .browserContainer, so the feature must build its rounded
// card there rather than painting or clipping the legacy tabbox/tabpanels
// ancestors (which compounds translucent chrome colors at the corners).

import deleteBorderCSS from "../styles/css/options/delete-border.css?raw";
import {
  assert,
  assertEquals,
  assertNotEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const CSS = deleteBorderCSS.replace(/\/\*[\s\S]*?\*\//g, "");

function requiredComputedStyle(element: Element): CSSStyleDeclaration {
  const style = globalThis.getComputedStyle(element);
  assert(style, "computed style must exist for the content-area probe");
  return style;
}

function computedBackgroundColor(element: Element): string {
  return requiredComputedStyle(element).getPropertyValue("background-color");
}

function isTransparent(color: string): boolean {
  return color === "transparent" || color === "rgba(0, 0, 0, 0)";
}

function testNoLegacyAncestorPainting(): void {
  for (
    const selector of [
      "#tabbrowser-tabbox",
      "#tabbrowser-tabpanels",
      "#appcontent",
      'browser[type="content-primary"]',
      'browser[type="content"] > html',
    ]
  ) {
    assert(
      !CSS.includes(selector),
      `delete-border.css must not paint or clip legacy ancestor ${selector}`,
    );
  }
}

function testModernContainerCardRulesExist(): void {
  for (
    const declaration of [
      ".browserSidebarContainer:not(.split-view-panel) > .browserContainer",
      "border-radius: var(--floorp-rounded-page-radius) !important;",
      "border: solid var(--floorp-rounded-page-border-width)",
      "overflow: clip;",
      "box-shadow: none !important;",
      ".browserSidebarContainer:not(.split-view-panel) > .browserContainer > .browserStack > browser",
    ]
  ) {
    assert(
      CSS.includes(declaration),
      `delete-border.css must keep the rounded card on the modern container: missing ${declaration}`,
    );
  }
}

function testFullscreenResetsModernContainer(): void {
  assert(
    CSS.includes("--content-scrollbar-inset-block: 0 !important;"),
    "fullscreen must restore the macOS content scrollbar inset",
  );
  assert(
    CSS.includes(
      "--content-scrollbar-inset-inline-start: var(--floorp-rounded-page-radius) !important;",
    ),
    "macOS scrollbars must be inset for the rounded page corners",
  );
  assert(
    CSS.includes(
      ":root[inDOMFullscreen] .browserSidebarContainer:not(.split-view-panel) > .browserContainer",
    ) &&
      CSS.includes(
        ":root[inFullscreen]:not([macOSNativeFullscreen]) .browserSidebarContainer:not(.split-view-panel) > .browserContainer",
      ) &&
      CSS.includes("border-radius: 0 !important;"),
    "fullscreen must remove the modern container border and radius",
  );
}

function testComputedStylesUseContainerOnly(): void {
  const container = document.querySelector(".browserContainer");
  const tabbox = document.getElementById("tabbrowser-tabbox");
  const tabpanels = document.getElementById("tabbrowser-tabpanels");
  assert(container, ".browserContainer must exist in the browser window");
  assert(tabbox, "#tabbrowser-tabbox must exist in the browser window");
  assert(tabpanels, "#tabbrowser-tabpanels must exist in the browser window");

  const hadSidebarShown = tabbox.hasAttribute("sidebar-shown");
  tabbox.setAttribute("sidebar-shown", "");
  const style = document.createElement("style");
  style.textContent = deleteBorderCSS;
  document.head.appendChild(style);
  try {
    const containerStyle = requiredComputedStyle(container);
    assertEquals(
      containerStyle.getPropertyValue("border-radius"),
      "15px",
      "the modern content container must carry the outer page radius",
    );
    assertEquals(
      containerStyle.getPropertyValue("overflow"),
      "clip",
      "the modern content container must clip descendants",
    );
    assertEquals(
      containerStyle.getPropertyValue("box-shadow"),
      "none",
      "the rounded card must not cast the upstream content-area shadow into the sidebar",
    );
    assertEquals(
      containerStyle.getPropertyValue("border-top-width"),
      "0px",
      "the rounded card must not add a top border",
    );
    assertEquals(
      containerStyle.getPropertyValue("border-left-width"),
      "5px",
      "the rounded card must keep its inline side border",
    );
    assert(
      !isTransparent(computedBackgroundColor(container)),
      ".browserContainer must keep the single painted content backdrop",
    );
    assert(
      isTransparent(computedBackgroundColor(tabbox)),
      "#tabbrowser-tabbox must remain transparent behind the clipped container",
    );
    assert(
      isTransparent(computedBackgroundColor(tabpanels)),
      "#tabbrowser-tabpanels must remain transparent behind the clipped container",
    );

    const browser = container.querySelector(":scope > .browserStack > browser");
    assert(browser, "the content browser must exist inside .browserStack");
    const browserStyle = requiredComputedStyle(browser);
    assertEquals(
      browserStyle.getPropertyValue("border-radius"),
      "10px",
      "the inner browser radius must match the outer radius minus its border width",
    );
    assertEquals(
      browserStyle.getPropertyValue("border-left-width"),
      "1px",
      "the inner content separator border must remain enabled",
    );
  } finally {
    style.remove();
    if (!hadSidebarShown) tabbox.removeAttribute("sidebar-shown");
  }
}

function testSplitViewPanelsKeepNativeCard(): void {
  const container = document.querySelector(".browserContainer");
  assert(container, ".browserContainer must exist in the browser window");
  const panel = container.parentElement;
  assert(panel, "the browser container must have a panel wrapper");
  assert(
    panel.classList.contains("browserSidebarContainer"),
    "the browser container must be wrapped by .browserSidebarContainer",
  );

  const hadSplitViewPanel = panel.classList.contains("split-view-panel");
  panel.classList.add("split-view-panel");
  const style = document.createElement("style");
  style.textContent = deleteBorderCSS;
  document.head.appendChild(style);
  try {
    const containerStyle = requiredComputedStyle(container);
    assertNotEquals(
      containerStyle.getPropertyValue("border-radius"),
      "15px",
      "split-view panels must not use the rounded-page outer radius",
    );
    assertNotEquals(
      containerStyle.getPropertyValue("border-left-width"),
      "5px",
      "split-view panels must not use the rounded-page frame border",
    );
  } finally {
    style.remove();
    if (!hadSplitViewPanel) panel.classList.remove("split-view-panel");
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("delete-border.test.ts", [
    {
      name: "does not paint or clip legacy content-area ancestors",
      fn: testNoLegacyAncestorPainting,
    },
    {
      name: "keeps rounded-card rules on the modern browser container",
      fn: testModernContainerCardRulesExist,
    },
    {
      name: "fullscreen reset targets the modern browser container",
      fn: testFullscreenResetsModernContainer,
    },
    {
      name:
        "computed styles use the clipped container and transparent ancestors",
      fn: testComputedStylesUseContainerOnly,
    },
    {
      name: "split-view panels keep Gecko's native per-panel card",
      fn: testSplitViewPanelsKeepNativeCard,
    },
  ]);
}
