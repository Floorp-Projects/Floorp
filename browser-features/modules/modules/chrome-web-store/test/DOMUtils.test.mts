// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  captureExtensionHeaderSnapshot,
  findExtensionHeader,
  hasExtensionHeaderChanged,
  placeFloorpControlInExtensionHeader,
  removeFloorpControls,
} from "../DOMUtils.sys.mts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../../chrome/test/utils/test_harness.ts";

const EXTENSION_ID = "abcdefghijklmnopqrstuvwxyzabcdef";
const OTHER_EXTENSION_ID = "bcdefghijklmnopqrstuvwxyzabcdefg";
const CONTROL_SELECTOR = "#floorp-add-extension-btn";
const EXTENSION_ID_ATTRIBUTE = "data-floorp-cws-extension-id";

type StoreRoot = {
  root: HTMLElement;
  main: HTMLElement;
};

type NativeControlSpec = {
  label: string;
  visible?: boolean;
  link?: boolean;
};

type HeaderFixture = {
  header: HTMLElement;
  h1: HTMLHeadingElement;
  controls: HTMLElement[];
};

function createStoreRoot(): StoreRoot {
  const root = document.createElement("div");
  const main = document.createElement("main");
  root.appendChild(main);
  return { root, main };
}

function fixtureVisible(element: Element): boolean {
  return element.getAttribute("data-visible") !== "false";
}

function createNativeControl(spec: NativeControlSpec): HTMLElement {
  const control = document.createElement(spec.link ? "a" : "button");
  control.textContent = spec.label;
  control.setAttribute("data-visible", String(spec.visible !== false));
  if (spec.link) {
    control.setAttribute("role", "button");
    control.setAttribute("href", "#");
  }
  return control;
}

function createHeader(
  main: HTMLElement,
  options: {
    visible?: boolean;
    h1Visible?: boolean;
    nativeControls?: NativeControlSpec[];
  } = {},
): HeaderFixture {
  const header = document.createElement("section");
  header.setAttribute("data-visible", String(options.visible !== false));

  const h1 = document.createElement("h1");
  h1.textContent = "Fixture Extension";
  h1.setAttribute("data-visible", String(options.h1Visible !== false));
  header.appendChild(h1);

  const controls = (options.nativeControls ?? []).map((spec) => {
    const control = createNativeControl(spec);
    header.appendChild(control);
    return control;
  });

  main.appendChild(header);
  return { header, h1, controls };
}

function createFloorpControl(): HTMLElement {
  const control = document.createElement("button");
  control.textContent = "Add to Floorp";
  return control;
}

function placeControl(
  root: ParentNode,
  extensionId = EXTENSION_ID,
): ReturnType<typeof placeFloorpControlInExtensionHeader> {
  return placeFloorpControlInExtensionHeader(
    root,
    extensionId,
    fixtureVisible,
    createFloorpControl,
  );
}

function floorpControls(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(CONTROL_SELECTOR));
}

function controlsOutsideHeader(root: ParentNode, header: Element): number {
  return floorpControls(root).filter((control) => !header.contains(control))
    .length;
}

function attributeSnapshot(element: Element): string {
  const attributes: string[] = [];
  for (let index = 0; index < element.attributes.length; index++) {
    const attribute = element.attributes.item(index);
    if (attribute) {
      attributes.push(`${attribute.name}=${attribute.value}`);
    }
  }
  return attributes.sort().join("|");
}

function testPlacesControlInHeaderWithoutAnyButtons(): void {
  const { root, main } = createStoreRoot();
  const { header } = createHeader(main);

  const placement = placeControl(root);

  assert(
    placement !== null,
    "a header without buttons should still be a target",
  );
  assert(placement.header === header, "the h1 section should be selected");
  assert(
    placement.control.parentElement === header,
    "the Floorp control should be appended inside the header",
  );
  assertEquals(
    floorpControls(header).length,
    1,
    "one Floorp control should exist inside the header",
  );
  assertEquals(
    controlsOutsideHeader(root, header),
    0,
    "no Floorp control should exist outside the header",
  );
}

function testHeaderSelectionIgnoresNativeButtonOrderAndVisibility(): void {
  const scenarios: Array<{ name: string; controls: NativeControlSpec[] }> = [
    {
      name: "share only",
      controls: [{ label: "Share" }],
    },
    {
      name: "share before install",
      controls: [{ label: "Share" }, { label: "Add to Chrome" }],
    },
    {
      name: "install before share",
      controls: [{ label: "Add to Chrome" }, { label: "Share" }],
    },
    {
      name: "hidden install before visible share",
      controls: [
        { label: "Add to Chrome", visible: false },
        { label: "Share" },
      ],
    },
    {
      name: "visible install before hidden share and a role button",
      controls: [
        { label: "Add to Chrome" },
        { label: "Share", visible: false },
        { label: "Unrelated action", link: true },
      ],
    },
  ];

  for (const scenario of scenarios) {
    const { root, main } = createStoreRoot();
    const { header } = createHeader(main, {
      nativeControls: scenario.controls,
    });

    const selected = findExtensionHeader(root, fixtureVisible);

    assert(
      selected === header,
      `${scenario.name}: native controls must not affect header selection`,
    );
  }
}

function testUnrelatedActionSectionIsNotATarget(): void {
  const { root, main } = createStoreRoot();
  const unrelated = document.createElement("section");
  unrelated.setAttribute("data-visible", "true");
  unrelated.appendChild(createNativeControl({ label: "Unrelated button" }));
  unrelated.appendChild(
    createNativeControl({ label: "Unrelated link", link: true }),
  );
  main.appendChild(unrelated);

  const beforePlacement = placeControl(root);
  assertEquals(
    beforePlacement,
    null,
    "a visible action section without h1 must not be used",
  );
  assertEquals(
    floorpControls(root).length,
    0,
    "before a valid header: expected 0 controls anywhere",
  );

  const { header } = createHeader(main);
  assertEquals(
    floorpControls(header).length,
    0,
    "before placement with a valid header: expected 0 controls inside it",
  );
  assertEquals(
    controlsOutsideHeader(root, header),
    0,
    "before placement with a valid header: expected 0 controls outside it",
  );

  const afterPlacement = placeControl(root);

  assert(afterPlacement !== null, "the later valid header should be used");
  assertEquals(
    floorpControls(header).length,
    1,
    "after adding a valid header: expected 1 control inside it",
  );
  assertEquals(
    controlsOutsideHeader(root, header),
    0,
    "after adding a valid header: expected 0 controls outside it",
  );
}

function testAbsentHeaderYieldsNoTargetAndNoFallback(): void {
  const hiddenHeadingFixture = createStoreRoot();
  createHeader(hiddenHeadingFixture.main, { h1Visible: false });
  assertEquals(
    placeControl(hiddenHeadingFixture.root),
    null,
    "a hidden h1 must not produce a target",
  );

  const hiddenSectionFixture = createStoreRoot();
  createHeader(hiddenSectionFixture.main, { visible: false });
  assertEquals(
    placeControl(hiddenSectionFixture.root),
    null,
    "a hidden header section must not produce a target",
  );

  const outsideMainFixture = createStoreRoot();
  const outsideHeader = document.createElement("section");
  outsideHeader.setAttribute("data-visible", "true");
  const outsideH1 = document.createElement("h1");
  outsideH1.textContent = "Outside main";
  outsideHeader.appendChild(outsideH1);
  outsideMainFixture.root.appendChild(outsideHeader);
  assertEquals(
    placeControl(outsideMainFixture.root),
    null,
    "an h1 outside main must not produce a target",
  );

  const noSectionFixture = createStoreRoot();
  const bareH1 = document.createElement("h1");
  bareH1.textContent = "Bare heading";
  noSectionFixture.main.appendChild(bareH1);
  const strayControl = createFloorpControl();
  strayControl.id = "floorp-add-extension-btn";
  strayControl.setAttribute(EXTENSION_ID_ATTRIBUTE, EXTENSION_ID);
  noSectionFixture.root.appendChild(strayControl);
  assertEquals(
    placeControl(noSectionFixture.root),
    null,
    "an h1 without a section must not produce a target",
  );
  assertEquals(
    floorpControls(noSectionFixture.root).length,
    0,
    "an existing stray control should be removed when no header exists",
  );
}

function testShareOnlyHeaderIsNotMutatedAcrossRepeatedPasses(): void {
  const { root, main } = createStoreRoot();
  const { header, controls } = createHeader(main, {
    nativeControls: [{ label: "Share" }],
  });
  const share = controls[0] as HTMLButtonElement;
  share.className = "native-share";
  share.setAttribute("aria-label", "Share");
  share.style.setProperty("display", "inline-flex");
  share.style.setProperty("visibility", "visible");
  const originalAttributes = attributeSnapshot(share);

  const first = placeControl(root);
  const second = placeControl(root);
  const third = placeControl(root);

  assert(
    first !== null && second !== null && third !== null,
    "all repeated passes should use the header",
  );
  assert(
    second.control === first.control && third.control === first.control,
    "repeated passes should reuse the existing Floorp control",
  );
  assertEquals(
    second.created,
    false,
    "the second pass should not create another control",
  );
  assertEquals(
    third.created,
    false,
    "the third pass should not create another control",
  );
  assertEquals(
    attributeSnapshot(share),
    originalAttributes,
    "Share should retain all original attributes",
  );
  assertEquals(
    share.style.getPropertyValue("display"),
    "inline-flex",
    "Share should retain its original display style",
  );
  assertEquals(
    share.disabled,
    false,
    "Share should not be disabled by Floorp reconciliation",
  );
  assertEquals(
    floorpControls(header).length,
    1,
    "exactly one Floorp control should exist after repeated passes",
  );
}

function testHeaderReplacementAtSameUrlKeepsExactlyOneControl(): void {
  const { root, main } = createStoreRoot();
  const original = createHeader(main);
  const first = placeControl(root);
  assert(first !== null, "the initial header should receive a control");

  original.header.setAttribute("data-visible", "false");
  original.h1.setAttribute("data-visible", "false");
  const replacement = createHeader(main);

  const second = placeControl(root);

  assert(second !== null, "the replacement header should receive a control");
  assert(
    second.header === replacement.header,
    "the visible replacement header should be selected at the same extension URL",
  );
  assert(
    second.control !== first.control,
    "a control removed with the old header should be recreated",
  );
  assertEquals(
    first.control.isConnected,
    false,
    "the stale control in the replaced header should be removed",
  );
  assertEquals(
    floorpControls(root).length,
    1,
    "exactly one Floorp control should remain after redraw",
  );
  assertEquals(
    floorpControls(replacement.header).length,
    1,
    "the surviving control should be inside the replacement header",
  );
}

function testNavigationIdentityAndCleanupKeepOneCurrentControl(): void {
  const { root, main } = createStoreRoot();
  const { header } = createHeader(main);
  const first = placeControl(root, EXTENSION_ID);
  assert(first !== null, "the first extension should receive a control");

  const second = placeControl(root, OTHER_EXTENSION_ID);

  assert(second !== null, "the navigated extension should receive a control");
  assertEquals(
    first.control.isConnected,
    false,
    "a control tagged for the previous extension should be removed",
  );
  assertEquals(
    second.control.getAttribute(EXTENSION_ID_ATTRIBUTE),
    OTHER_EXTENSION_ID,
    "the surviving control should carry the current URL extension identity",
  );
  assertEquals(
    floorpControls(header).length,
    1,
    "exactly one control should remain after navigation reconciliation",
  );

  removeFloorpControls(root);
  assertEquals(
    floorpControls(root).length,
    0,
    "navigation cleanup should remove the remaining Floorp control",
  );
}

function testDuplicateAndOutsideControlsAreReconciled(): void {
  const { root, main } = createStoreRoot();
  const { header } = createHeader(main);
  const first = placeControl(root);
  assert(first !== null, "the initial header should receive a control");

  const duplicate = first.control.cloneNode(true) as HTMLElement;
  header.appendChild(duplicate);
  const outsideSection = document.createElement("section");
  const outsideControl = createFloorpControl();
  outsideControl.id = "floorp-add-extension-btn";
  outsideControl.setAttribute(EXTENSION_ID_ATTRIBUTE, EXTENSION_ID);
  outsideSection.appendChild(outsideControl);
  main.appendChild(outsideSection);

  const second = placeControl(root);

  assert(second !== null, "reconciliation should keep a valid placement");
  assert(
    second.control === first.control,
    "the first valid in-header control should be retained",
  );
  assertEquals(
    floorpControls(root).length,
    1,
    "duplicate and out-of-header controls should be removed",
  );
  assertEquals(
    floorpControls(header).length,
    1,
    "the only surviving control should be inside the header",
  );
}

function testNestedAndHiddenControlsAreReconciled(): void {
  const { root, main } = createStoreRoot();
  const { header } = createHeader(main);
  const wrapper = document.createElement("div");
  const nestedControl = createFloorpControl();
  nestedControl.id = "floorp-add-extension-btn";
  nestedControl.setAttribute(EXTENSION_ID_ATTRIBUTE, EXTENSION_ID);
  wrapper.appendChild(nestedControl);
  header.appendChild(wrapper);

  const movedPlacement = placeControl(root);

  assert(
    movedPlacement !== null,
    "a nested current control should be retained",
  );
  assert(
    movedPlacement.control === nestedControl,
    "the nested current control should be reused",
  );
  assert(
    nestedControl.parentElement === header,
    "the nested current control should become a direct header child",
  );
  assertEquals(
    floorpControls(root).length,
    1,
    "the moved control should remain the only Floorp control",
  );

  const hiddenFixture = createStoreRoot();
  const { header: hiddenHeader } = createHeader(hiddenFixture.main);
  const hiddenControl = createFloorpControl();
  hiddenControl.id = "floorp-add-extension-btn";
  hiddenControl.setAttribute(EXTENSION_ID_ATTRIBUTE, EXTENSION_ID);
  hiddenControl.setAttribute("data-visible", "false");
  hiddenHeader.appendChild(hiddenControl);

  const replacementPlacement = placeControl(hiddenFixture.root);

  assert(
    replacementPlacement !== null,
    "a hidden stale control should be replaced",
  );
  assert(
    replacementPlacement.control !== hiddenControl,
    "the hidden stale control should not be retained",
  );
  assertEquals(
    hiddenControl.isConnected,
    false,
    "the hidden stale control should be removed",
  );
  assert(
    replacementPlacement.control.parentElement === hiddenHeader,
    "the replacement control should be a direct header child",
  );
  assertEquals(
    floorpControls(hiddenFixture.root).length,
    1,
    "the replacement should be the only Floorp control",
  );
}

function testUnchangedStaleHeadingIsNotFreshAfterActionRemoval(): void {
  const { root, main } = createStoreRoot();
  const { h1 } = createHeader(main, {
    nativeControls: [{ label: "Add to Chrome" }],
  });
  h1.textContent = "Extension A";

  const snapshot = captureExtensionHeaderSnapshot(root, fixtureVisible);

  assert(snapshot !== null, "the initial visible header should be captured");
  assertEquals(
    hasExtensionHeaderChanged(root, snapshot, fixtureVisible),
    false,
    "the unchanged header should not be treated as fresh",
  );

  h1.closest("section")?.querySelector("button")?.remove();

  assertEquals(
    hasExtensionHeaderChanged(root, snapshot, fixtureVisible),
    false,
    "removing the stale header action alone must not mark the heading fresh",
  );
}

function testHeaderReplacementAndSameHeadingTextUpdateAreDetected(): void {
  const replacementFixture = createStoreRoot();
  const original = createHeader(replacementFixture.main);
  original.h1.textContent = "Extension A";
  const replacementSnapshot = captureExtensionHeaderSnapshot(
    replacementFixture.root,
    fixtureVisible,
  );
  assert(
    replacementSnapshot !== null,
    "the replacement fixture should be captured",
  );

  original.header.remove();
  const replacement = createHeader(replacementFixture.main);
  replacement.h1.textContent = "Extension B";

  assertEquals(
    hasExtensionHeaderChanged(
      replacementFixture.root,
      replacementSnapshot,
      fixtureVisible,
    ),
    true,
    "a replacement heading should mark the extension header fresh",
  );

  const reusedFixture = createStoreRoot();
  const reused = createHeader(reusedFixture.main);
  reused.h1.textContent = "Extension A";
  const reusedSnapshot = captureExtensionHeaderSnapshot(
    reusedFixture.root,
    fixtureVisible,
  );
  assert(
    reusedSnapshot !== null,
    "the reused-heading fixture should be captured",
  );

  reused.h1.textContent = "Extension B";

  assertEquals(
    hasExtensionHeaderChanged(
      reusedFixture.root,
      reusedSnapshot,
      fixtureVisible,
    ),
    true,
    "reusing the same h1 with updated text should mark the header fresh",
  );
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "places control in header without any buttons",
      fn: testPlacesControlInHeaderWithoutAnyButtons,
    },
    {
      name: "header selection ignores native button order and visibility",
      fn: testHeaderSelectionIgnoresNativeButtonOrderAndVisibility,
    },
    {
      name: "unrelated action section is not a target",
      fn: testUnrelatedActionSectionIsNotATarget,
    },
    {
      name: "absent header yields no target and no fallback",
      fn: testAbsentHeaderYieldsNoTargetAndNoFallback,
    },
    {
      name: "Share-only header is not mutated across repeated passes",
      fn: testShareOnlyHeaderIsNotMutatedAcrossRepeatedPasses,
    },
    {
      name: "header replacement at same URL keeps exactly one control",
      fn: testHeaderReplacementAtSameUrlKeepsExactlyOneControl,
    },
    {
      name: "navigation identity and cleanup keep one current control",
      fn: testNavigationIdentityAndCleanupKeepOneCurrentControl,
    },
    {
      name: "duplicate and outside controls are reconciled",
      fn: testDuplicateAndOutsideControlsAreReconciled,
    },
    {
      name: "nested and hidden controls are reconciled",
      fn: testNestedAndHiddenControlsAreReconciled,
    },
    {
      name: "unchanged stale heading is not fresh after action removal",
      fn: testUnchangedStaleHeadingIsNotFreshAfterActionRemoval,
    },
    {
      name: "header replacement and same-heading text update are detected",
      fn: testHeaderReplacementAndSameHeadingTextUpdateAreDetected,
    },
  ];

  await runTests("DOMUtils.test.mts", tests);
}
