// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  acquireTopFindbarPlacement,
  followFindbarPlacementSetting,
} from "../styles/findbar-placement.ts";
import { followMultirowNewtabSetting } from "../styles/multirow-newtab-placement.ts";

const findbar = "floorp-searchbartop";
const inside = "floorp-newtabbuttoninmultirowtabbbar";
const end = "floorp-newtabbuttonatendofmultirowtabbar";

// Only intercept this detached document. Run the native insertion first.
function afterInsertion(doc: Document, callback: () => void) {
  const head = doc.head;
  const append = head.appendChild.bind(head);
  Object.defineProperty(head, "appendChild", {
    configurable: true,
    value(node: Node) {
      const child = append(node);
      callback();
      return child;
    },
  });
  return () => Reflect.deleteProperty(head, "appendChild");
}

function failedInsertion(replace: boolean) {
  const doc = document.implementation.createHTMLDocument();
  const failure = new Error("injected after append");
  const foreign = doc.createElement("style");
  foreign.id = findbar;
  const restore = afterInsertion(doc, () => {
    const inserted = doc.getElementById(findbar);
    assert(inserted, "placement inserted before failure");
    if (replace) inserted.replaceWith(foreign);
    throw failure;
  });
  let error: unknown;
  try {
    acquireTopFindbarPlacement(doc);
  } catch (caught) {
    error = caught;
  } finally {
    restore();
  }
  assert(error === failure, "the publisher receives the original failure");
  assertEquals(
    doc.getElementById(findbar),
    replace ? foreign : null,
    "failed acquisition releases only its own element",
  );
  const release = acquireTopFindbarPlacement(doc);
  assert(doc.getElementById(findbar), "a fresh acquisition is possible");
  release();
  assertEquals(doc.getElementById(findbar), replace ? foreign : null, "retry");
}

function nestedOwner(fail: boolean) {
  const doc = document.implementation.createHTMLDocument();
  const failure = new Error("outer insertion failed");
  let second: (() => void) | undefined;
  const restore = afterInsertion(doc, () => {
    second = acquireTopFindbarPlacement(doc);
    if (fail) throw failure;
  });
  let first: (() => void) | undefined;
  try {
    first = acquireTopFindbarPlacement(doc);
  } catch (error) {
    if (error !== failure) throw error;
  } finally {
    restore();
  }
  assertEquals(!!first, !fail, "outer acquisition result");
  assert(second, "second owner acquired the same style");
  const style = doc.getElementById(findbar);
  first?.();
  first?.();
  assert(style && doc.getElementById(findbar) === style, "nested owner kept");
  second();
  assert(!doc.getElementById(findbar), "nested release removes the style");
}

function stopAtInsertion(id: string) {
  const doc = document.implementation.createHTMLDocument();
  let publish: (() => void) | undefined;
  let releases = 0;
  const dispose = createRoot((stop) => {
    if (id === findbar) {
      followFindbarPlacementSetting(doc, () => true, (notify) => {
        publish = () => notify("top");
        return () => releases++;
      });
    } else {
      followMultirowNewtabSetting(
        doc,
        () => true,
        () => id === inside,
        (notify) => {
          publish = () => notify("user-setting");
          return () => releases++;
        },
      );
    }
    return stop;
  });
  const restore = afterInsertion(doc, () => {
    assert(doc.getElementById(id), "the selected window style was inserted");
    dispose();
  });
  try {
    assert(publish, "hosted subscription");
    publish();
    assertEquals(releases, 1, "window disposed inside append");
    assert(!doc.getElementById(id), "retired window retains no style");
    publish();
    assert(!doc.getElementById(id), "late publication ignored");
  } finally {
    restore();
    dispose();
  }
  assertEquals(releases, 1, "idempotent disposal");
}

export async function runAllTests(): Promise<void> {
  await runTests("windowStyle.test.ts", [
    {
      name: "failed append releases the inserted style and permits retry",
      fn: () => failedInsertion(false),
    },
    {
      name: "failed append preserves a foreign replacement",
      fn: () => failedInsertion(true),
    },
    {
      name: "a nested owner survives the original owner's release",
      fn: () => nestedOwner(false),
    },
    {
      name: "a nested owner survives the original owner's failure",
      fn: () => nestedOwner(true),
    },
    ...[findbar, inside, end].map((id) => ({
      name: "window retirement during installation releases " + id,
      fn: () => stopAtInsertion(id),
    })),
  ]);
}
