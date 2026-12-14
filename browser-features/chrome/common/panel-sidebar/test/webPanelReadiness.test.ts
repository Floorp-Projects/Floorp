// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { watchWebPanelStartup } from "../website-panel-window-child.ts";
import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";

function fixture() {
  const doc = document.implementation.createHTMLDocument();
  let loading = true;
  Object.defineProperty(doc, "readyState", {
    get: () => loading ? "loading" : "interactive",
  });
  const owner = Object.assign(new EventTarget(), {
    closed: false,
    document: doc,
    gBrowser: { selectedBrowser: null as object | null },
  });
  function install() {
    for (const id of ["main-window", "browser"]) {
      const element = doc.createElement("div");
      element.id = id;
      doc.body.appendChild(element);
    }
  }
  function ready() {
    loading = false;
    doc.dispatchEvent(new Event("DOMContentLoaded"));
  }
  function select() {
    owner.gBrowser.selectedBrowser = {};
    doc.dispatchEvent(new Event("TabSelect", { bubbles: true }));
  }
  return { doc, owner, install, ready, select };
}

export async function runAllTests(): Promise<void> {
  await runTests("webPanelReadiness.test.ts", [
    {
      name: "a late selected browser admits exactly one panel without timers",
      async fn() {
        const { doc, owner, install, ready, select } = fixture();
        let calls = 0;
        const stop = watchWebPanelStartup(owner, () => {
          calls++;
          doc.dispatchEvent(new Event("TabSelect"));
        });
        try {
          install();
          ready();
          await Promise.resolve();
          assertEquals(calls, 0, "no selected browser");
          select();
          select();
          assertEquals(
            calls,
            1,
            "reentrant selection and later changes ignored",
          );
        } finally {
          stop();
        }
      },
    },
    {
      name:
        "late mount targets and already complete documents work in either order",
      async fn() {
        const { owner, install, ready, select } = fixture();
        let calls = 0;
        select();
        const stop = watchWebPanelStartup(owner, () => {
          calls++;
        });
        try {
          ready();
          assertEquals(calls, 0, "missing toolbar roots");
          install();
          await Promise.resolve();
          assertEquals(calls, 1, "DOM insertion completes readiness");
          const done = watchWebPanelStartup(owner, () => {
            calls++;
          });
          done();
          assertEquals(calls, 2, "already ready on registration");
        } finally {
          stop();
        }
      },
    },
    {
      name:
        "unload, explicit stop or document replacement retires pending work",
      async fn() {
        for (const reason of ["unload", "dispose", "replace", "closed"]) {
          const { doc, owner, install, ready, select } = fixture();
          let calls = 0;
          if (reason === "closed") owner.closed = true;
          const stop = watchWebPanelStartup(owner, () => {
            calls++;
          });
          install();
          select();
          assertEquals(calls, 0, "parser still active");
          if (reason === "unload") owner.dispatchEvent(new Event("unload"));
          if (reason === "dispose") stop();
          if (reason === "replace") {
            owner.document = document.implementation.createHTMLDocument();
          }
          ready();
          await Promise.resolve();
          owner.document = doc;
          owner.closed = false;
          select();
          stop();
          stop();
          assertEquals(calls, 0, reason + " cannot resume after retirement");
        }
      },
    },
    {
      name: "reentrant tab selection cannot release a successful inner mount",
      fn() {
        const { owner, doc, ready, install } = fixture();
        ready();
        install();
        let reenter = true;
        let mounts = 0;
        let releases = 0;
        Object.defineProperty(owner.gBrowser, "selectedBrowser", {
          get() {
            if (reenter) {
              reenter = false;
              doc.dispatchEvent(new Event("TabSelect"));
            }
            return {};
          },
        });
        const stop = watchWebPanelStartup(owner, () => {
          mounts++;
          return () => {
            releases++;
          };
        });
        try {
          assertEquals(mounts, 1, "mount exactly once");
          assertEquals(releases, 0, "retained until real unload");
          owner.dispatchEvent(new Event("unload"));
        } finally {
          stop();
        }
        assertEquals(releases, 1, "release on unload exactly once");
      },
    },
    {
      name: "unload during mount consumes late teardown exactly once",
      fn() {
        const { owner, ready, install, select } = fixture();
        ready();
        install();
        select();
        let releases = 0;
        const stop = watchWebPanelStartup(owner, () => {
          owner.dispatchEvent(new Event("unload"));
          return () => {
            releases++;
          };
        });
        assertEquals(releases, 1, "reentrant release");
        stop();
        assertEquals(releases, 1, "no duplicate release");
      },
    },
  ]);
}
