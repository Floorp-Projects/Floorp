// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
import {
  assert,
  assertEquals,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";
import {
  button,
  calls,
  click,
  element,
  executeCases,
  expose,
  faults,
  input,
  json,
  pause,
  prefs,
  runFixture,
  until,
} from "../../../../libs/ui/test/page-fixture.ts";
import { buildSsbKey } from "../../../../libs/pwa/ssbKeyUtils.ts";
import type { Panel } from "../../../chrome/common/panel-sidebar/utils/type.ts";
import { route } from "./settings.test.ts";
import { management } from "./management-bridge.ts";
import {
  hasBadgeStartupConsent,
  panelLoadIdentity,
} from "../../../chrome/common/panel-sidebar/utils/panel-load.ts";

function approvedFixture(panel: Panel): Panel {
  return {
    ...panel,
    loadAtStartupForBadges: true,
    badgeStartupIdentity: panelLoadIdentity(panel),
  };
}
function checkApprovals(expected: Panel[]) {
  const actual = panels();
  assertEquals(
    JSON.stringify(actual),
    JSON.stringify(expected),
    "all panel fields persisted",
  );
  for (const panel of actual) {
    assertEquals(
      hasBadgeStartupConsent(panel),
      panel.loadAtStartupForBadges === true,
      "consent matches persisted identity",
    );
  }
}
const panels = () => json("floorp.panelSidebar.data").data as Panel[];
export async function runManagementTests() {
  await until(
    () => document.querySelector('a[href="/features/design"]'),
    "App did not start",
    15000,
  );
  const tests: TestCase[] = [{
    name:
      "Startup consent follows the destination and container, not just the ID",
    fn: async () => {
      const data = await import("../../src/app/sidebar/dataManager.ts");
      const key = "floorp.panelSidebar.data";
      const previous = prefs.get(key);
      const panel: Panel = {
        id: "consent",
        type: "web",
        url: "https://web.whatsapp.com/",
        width: 300,
        userContextId: 0,
        icon: null,
        zoomLevel: null,
        userAgent: null,
        extensionId: null,
        badgeStartupIdentity: JSON.stringify([
          "web",
          "https://web.whatsapp.com/",
          0,
        ]),
        loadAtStartupForBadges: true,
      };
      const assertSaved = (expected: Panel, label: string) =>
        assertEquals(
          JSON.stringify(panels()),
          JSON.stringify([expected]),
          label,
        );
      try {
        prefs.set(key, JSON.stringify({ data: [panel] }));
        await data.updatePanel({
          ...panel,
          width: 400,
          loadAtStartupForBadges: false,
        }, panel);
        assertEquals(
          panels()[0].loadAtStartupForBadges,
          true,
          "resize keeps latest consent",
        );
        assertSaved(
          { ...panel, width: 400 },
          "consent-preserving width edit is saved completely",
        );
        await data.updatePanel({ ...panel, userContextId: 1 }, panel);
        assertSaved({
          ...panel,
          width: 400,
          userContextId: 1,
          badgeStartupIdentity: undefined,
          loadAtStartupForBadges: false,
        }, "container edit saves complete destination");
        assertEquals(
          panels()[0].loadAtStartupForBadges,
          false,
          "container edit revokes consent",
        );
        prefs.set(key, JSON.stringify({ data: [panel] }));
        await data.updatePanel(
          { ...panel, url: "https://chat.google.com/" },
          panel,
        );
        assertSaved({
          ...panel,
          url: "https://chat.google.com/",
          badgeStartupIdentity: undefined,
          loadAtStartupForBadges: false,
        }, "URL edit saves complete destination");
        assertEquals(
          panels()[0].loadAtStartupForBadges,
          false,
          "destination edit revokes consent",
        );
        for (const userContextId of [null, undefined, 0]) {
          prefs.set(key, JSON.stringify({ data: [panel] }));
          await data.updatePanel({ ...panel, userContextId }, panel);
          assertSaved(
            { ...panel, userContextId },
            "equivalent default container edit is saved",
          );
          assertEquals(
            panels()[0].loadAtStartupForBadges,
            true,
            "equivalent default containers preserve consent",
          );
        }
        prefs.set(key, JSON.stringify({ data: [panel] }));
        await data.updatePanel({ ...panel, type: "static" }, panel);
        assertSaved(
          {
            ...panel,
            type: "static",
            badgeStartupIdentity: undefined,
            loadAtStartupForBadges: false,
          },
          "type edit is saved completely",
        );
        assertEquals(
          panels()[0].loadAtStartupForBadges,
          false,
          "type edit revokes consent",
        );
        prefs.set(
          key,
          JSON.stringify({
            data: [{ ...panel, loadAtStartupForBadges: false }],
          }),
        );
        await data.updatePanel({ ...panel, width: 450 }, panel);
        assertSaved(
          { ...panel, width: 450, loadAtStartupForBadges: false },
          "stale editor saves width without changing identity or disabled consent",
        );
        assertEquals(
          panels()[0].loadAtStartupForBadges,
          false,
          "stale editor cannot enable disabled consent",
        );
        prefs.set(key, JSON.stringify({ data: [panel] }));
        const pending = data.updatePanel({ ...panel, width: 500 }, panel);
        prefs.set(
          key,
          JSON.stringify({
            data: [{ ...panel, loadAtStartupForBadges: false }],
          }),
        );
        await pending;
        assertSaved(
          { ...panel, width: 500, loadAtStartupForBadges: false },
          "CAS retry saves width and preserves latest disabled consent",
        );
        assertEquals(
          panels()[0].loadAtStartupForBadges,
          false,
          "CAS conflict preserves disabled consent",
        );
      } finally {
        if (previous === undefined) prefs.delete(key);
        else prefs.set(key, previous);
      }
    },
  }, {
    name:
      "Stale editors and delete confirmations cannot target replacement panels",
    fn: async () => {
      const data = await import("../../src/app/sidebar/dataManager.ts");
      const key = "floorp.panelSidebar.data", previous = prefs.get(key);
      const original: Panel = {
        id: "stale",
        type: "web",
        url: "https://web.whatsapp.com/",
        width: 300,
        userContextId: 0,
        icon: null,
        zoomLevel: null,
        userAgent: null,
        extensionId: null,
        loadAtStartupForBadges: true,
      };
      try {
        for (
          const replacement of [
            { ...original, url: "https://chat.google.com/" },
            { ...original, userContextId: 2 },
            { ...original, type: "static" as const },
            { ...original, extensionId: "replacement" },
          ]
        ) {
          const value = JSON.stringify({ data: [replacement] });
          prefs.set(key, value);
          for (
            const action of [
              () => data.updatePanel({ ...original, width: 500 }, original),
              () => data.deletePanel(original),
            ]
          ) {
            let rejected = false;
            try {
              await action();
            } catch (error) {
              rejected = error instanceof data.PanelTargetChangedError;
            }
            assert(rejected, "stale target rejected");
            assertEquals(
              String(prefs.get(key)),
              value,
              "replacement preserved completely",
            );
          }
          const { rpc } = await import("../../src/lib/rpc/rpc.ts");
          for (
            const operation of [
              () => data.updatePanel({ ...original, width: 500 }, original),
              () => data.deletePanel(original),
            ]
          ) {
            prefs.set(key, JSON.stringify({ data: [original] }));
            const compare = rpc.compareAndSetStringPref;
            let conflicts = 0;
            rpc.compareAndSetStringPref = async (...args) => {
              prefs.set(key, value);
              const result = await compare(...args);
              if (!result.updated) conflicts++;
              return result;
            };
            let rejected = false;
            try {
              await operation();
            } catch (error) {
              rejected = error instanceof data.PanelTargetChangedError;
            } finally {
              rpc.compareAndSetStringPref = compare;
            }
            assertEquals(
              conflicts,
              1,
              "target replacement forces a rejected CAS before retry",
            );
            assert(rejected, "retry revalidates target identity");
            assertEquals(
              String(prefs.get(key)),
              value,
              "retry preserves complete replacement list",
            );
          }
          await data.updatePanel({ ...replacement, width: 450 }, replacement);
          await data.deletePanel({ ...replacement, width: 450 });
          assertEquals(panels().length, 0, "fresh confirmation succeeds");
        }
        const latest = {
          ...original,
          zoomLevel: 1.5,
          loadAtStartupForBadges: false,
        };
        prefs.set(key, JSON.stringify({ data: [latest] }));
        await data.updatePanel({ ...original, width: 500 }, original);
        assertEquals(
          JSON.stringify(panels()),
          JSON.stringify([{ ...latest, width: 500 }]),
          "only edited fields merge into latest record",
        );
        prefs.set(key, JSON.stringify({ data: [] }));
        let rejected = false;
        try {
          await data.updatePanel({ ...original, width: 500 }, original);
        } catch (error) {
          rejected = error instanceof data.PanelTargetChangedError;
        }
        assert(rejected, "deleted target is rejected");
      } finally {
        if (previous === undefined) prefs.delete(key);
        else prefs.set(key, previous);
      }
    },
  }, {
    name: "Reorder retries preserve concurrent additions, edits and deletions",
    fn: async () => {
      const data = await import("../../src/app/sidebar/dataManager.ts");
      const key = "floorp.panelSidebar.data";
      const previous = prefs.get(key);
      const make = (id: string): Panel => ({
        id,
        type: "web",
        url: "https://web.whatsapp.com/",
        width: 300,
        userContextId: 0,
        icon: null,
        zoomLevel: null,
        userAgent: null,
        extensionId: null,
        loadAtStartupForBadges: id !== "B",
        badgeStartupIdentity: id === "B"
          ? undefined
          : JSON.stringify(["web", "https://web.whatsapp.com/", 0]),
      });
      const a = make("A"),
        b = { ...make("B"), loadAtStartupForBadges: false },
        c = make("C"),
        d = make("D");
      try {
        for (
          const concurrent of [[a, b, c, d], [a, { ...b, width: 450 }, c], [
            a,
            c,
          ]]
        ) {
          prefs.set(key, JSON.stringify({ data: [a, b, c] }));
          const pending = data.reorderPanel("C", "A");
          prefs.set(key, JSON.stringify({ data: concurrent }));
          await pending;
          const saved = panels();
          const expected = [
            concurrent.find((p) => p.id === "C")!,
            ...concurrent.filter((p) => p.id !== "C"),
          ];
          assertEquals(
            JSON.stringify(saved),
            JSON.stringify(expected),
            "complete ordered panel records and mixed consent are preserved",
          );
          checkApprovals(expected);
        }
        const before = String(prefs.get(key));
        faults.write = key;
        let failed = false;
        try {
          await data.reorderPanel("A", "C");
        } catch {
          failed = true;
        }
        assert(failed, "save failure reaches caller");
        assertEquals(
          String(prefs.get(key)),
          before,
          "rejected write preserves order",
        );
        faults.write = "";
        await data.reorderPanel("A", "C");
        assertEquals(panels()[0].id, "A", "retry succeeds");
      } finally {
        faults.write = "";
        if (previous === undefined) prefs.delete(key);
        else prefs.set(key, previous);
      }
    },
  }, {
    name:
      "Creation, edits and deletion retry their own CAS conflicts without losing panels",
    fn: async () => {
      const data = await import("../../src/app/sidebar/dataManager.ts");
      const { rpc } = await import("../../src/lib/rpc/rpc.ts");
      const key = "floorp.panelSidebar.data", previous = prefs.get(key);
      const compare = rpc.compareAndSetStringPref;
      let rejected = 0;
      rpc.compareAndSetStringPref = async (...args) => {
        const result = await compare(...args);
        if (!result.updated) rejected++;
        return result;
      };
      const make = (id: string): Panel => ({
        id,
        type: "web",
        url: `https://web.whatsapp.com/${id}`,
        width: 300,
        userContextId: 0,
        icon: null,
        zoomLevel: null,
        userAgent: null,
        extensionId: null,
        loadAtStartupForBadges: id !== "B",
        badgeStartupIdentity: id === "B"
          ? undefined
          : JSON.stringify(["web", `https://web.whatsapp.com/${id}`, 0]),
      });
      const a = make("A"), b = make("B"), c = make("C"), d = make("D");
      const conflict = async (
        operation: () => Promise<void>,
        concurrent: Panel[],
        expected: Panel[],
      ) => {
        prefs.set(key, JSON.stringify({ data: [a, b, c] }));
        const before = rejected, pending = operation();
        prefs.set(key, JSON.stringify({ data: concurrent }));
        await pending;
        checkApprovals(expected);
        assert(
          rejected > before,
          "a failed compare-and-set attempt was observed",
        );
        assertEquals(
          JSON.stringify(panels()),
          JSON.stringify(expected),
          "complete concurrent records, order and consent survive retry",
        );
      };
      try {
        const edited = { ...a, width: 444 };
        const operations: [
          () => Promise<unknown>,
          (latest: Panel) => Panel[],
        ][] = [
          [() => data.addPanel(d), (latest) => [a, latest, c, d]],
          [() => data.updatePanel(edited, a), (latest) => [edited, latest, c]],
          [() => data.deletePanel(a), (latest) => [latest, c]],
          [() => data.reorderPanel("C", "A"), (latest) => [c, a, latest]],
        ];
        const countConflicts = rpc.compareAndSetStringPref;
        for (const [run, recovered] of operations) {
          let attempts = 0;
          let latest = b;
          prefs.set(key, JSON.stringify({ data: [a, b, c] }));
          rpc.compareAndSetStringPref = async (...args) => {
            if (args[0] === key) {
              if (++attempts > 5) throw new Error("retry limit exceeded");
              latest = { ...b, width: b.width + attempts };
              prefs.set(key, JSON.stringify({ data: [a, latest, c] }));
            }
            return compare(...args);
          };
          try {
            const message = await run().then(
              () => "",
              (error) => String(error),
            );
            assert(
              message.includes("settings changed while saving"),
              "bounded conflict rejection",
            );
            assertEquals(attempts, 5, "exact comparison budget");
            assertEquals(
              String(prefs.get(key)),
              JSON.stringify({ data: [a, latest, c] }),
              "last writer preserved",
            );
          } finally {
            rpc.compareAndSetStringPref = countConflicts;
          }
          await run();
          assertEquals(
            JSON.stringify(panels()),
            JSON.stringify(recovered(latest)),
            "retry after contention",
          );
        }
        for (const remaining of [[a, b], [b, c]]) {
          await conflict(
            async () => {
              const result = await data.reorderPanel("C", "A");
              assertEquals(
                JSON.stringify(result),
                JSON.stringify(remaining),
                "deleted endpoint cancels the move",
              );
            },
            remaining,
            remaining,
          );
          const [first, last] = remaining;
          const next = await data.reorderPanel(last.id, first.id);
          for (const list of [next, panels()]) {
            assertEquals(
              JSON.stringify(list),
              JSON.stringify([last, first]),
              "subsequent valid reorder succeeds",
            );
          }
        }
        prefs.set(key, JSON.stringify({ data: [a] }));
        const collision = data.addPanel(b);
        const winner = { ...b, url: "https://chat.google.com/" };
        prefs.set(key, JSON.stringify({ data: [a, winner] }));
        let refused = false;
        try {
          await collision;
        } catch (error) {
          refused = error instanceof data.PanelTargetChangedError;
        }
        assert(refused, "retry rejects duplicate ID");
        assertEquals(
          JSON.stringify(panels()),
          JSON.stringify([a, winner]),
          "winner preserved",
        );
        for (const action of ["edit", "delete"]) {
          for (const race of [false, true]) {
            const duplicate = {
              ...a,
              url: "https://chat.google.com/",
              loadAtStartupForBadges: false,
              badgeStartupIdentity: undefined,
            };
            const ambiguous = [a, b, duplicate, c];
            const unique = [a, b, c];
            const save = (items: Panel[]) =>
              prefs.set(key, JSON.stringify({ data: items }));
            const edit = { ...a, width: 444 };
            const run = () =>
              action === "edit"
                ? data.updatePanel(edit, a)
                : data.deletePanel(a);
            save(race ? unique : ambiguous);
            const before = rejected;
            const pending = run();
            if (race) save(ambiguous);
            let denied = false;
            try {
              await pending;
            } catch (error) {
              denied = error instanceof data.PanelTargetChangedError;
            }
            assert(denied, "ambiguous target must be rejected");
            if (race) {
              assert(
                rejected > before,
                "duplicate introduced during compare-and-set",
              );
            }
            checkApprovals(ambiguous);
            save(unique);
            await run();
            checkApprovals(action === "edit" ? [edit, b, c] : [b, c]);
          }
        }
        const editedB = { ...b, width: 410 };
        await conflict(() => data.addPanel(d), [a, editedB], [a, editedB, d]);
        const consentB = approvedFixture(b);
        await conflict(() => data.updatePanel({ ...a, width: 777 }, a), [
          a,
          consentB,
          c,
          d,
        ], [{ ...a, width: 777 }, consentB, c, d]);
        const editedA = { ...a, width: 350 };
        await conflict(() => data.deletePanel(b), [editedA, b, c, d], [
          editedA,
          c,
          d,
        ]);
      } finally {
        rpc.compareAndSetStringPref = compare;
        if (previous === undefined) prefs.delete(key);
        else prefs.set(key, previous);
      }
    },
  }, {
    name: "Concurrent empty panel option requests all settle",
    fn: async () => {
      const data = await import("../../src/app/sidebar/dataManager.ts");
      for (
        const [name, get] of [["NRGetContainerContexts", data.getContainers], [
          "NRGetStaticPanels",
          data.getStaticPanels,
        ], ["NRGetExtensionPanels", data.getExtensionPanels]] as const
      ) {
        const original =
          Object.getOwnPropertyDescriptor(globalThis, name)!.value;
        expose(
          name,
          (callback: (data: string) => void) =>
            setTimeout(() => callback("[]"), 10),
        );
        try {
          const result = await Promise.race([
            Promise.all([get(), get()]),
            pause(1000).then(() => {
              throw new Error(`${name} left an empty response pending`);
            }),
          ]);
          assert(
            result.every((items) => items.length === 0),
            "Empty options changed",
          );
        } finally {
          expose(name, original);
        }
      }
    },
  }, {
    name: "Mounted pointer and keyboard reorders recover from failed saves",
    fn: async () => {
      const key = "floorp.panelSidebar.data", previous = prefs.get(key);
      const originalAlert = globalThis.alert;
      const alerts: string[] = [];
      expose("alert", (message: unknown) => alerts.push(String(message)));
      const make = (id: string): Panel => ({
        id,
        type: "web",
        url: `https://web.whatsapp.com/${id}`,
        width: 300,
        userContextId: 0,
        icon: null,
        zoomLevel: null,
        userAgent: null,
        extensionId: null,
        loadAtStartupForBadges: id !== "B",
        badgeStartupIdentity: id === "B"
          ? undefined
          : JSON.stringify(["web", `https://web.whatsapp.com/${id}`, 0]),
      });
      const a = make("A"), b = make("B"), c = make("C");
      const handles = () => [
        ...document.querySelectorAll<HTMLElement>(
          '.divide-y [aria-label="Drag to reorder"]',
        ),
      ];
      const order = () =>
        handles().map((handle) =>
          handle.parentElement?.querySelector("span.max-w-md")?.textContent
        );
      const expectedOrder = (records: Panel[]) =>
        records.map((panel) => panel.url);
      const gesture = async (mode: string, during: () => void) => {
        const source = handles()[0], target = handles()[1];
        assert(source && target, "mounted drag handles exist");
        source.scrollIntoView({ block: "center" });
        await pause(200);
        const rects = handles().map((h) => ({
          handle: h.getBoundingClientRect().toJSON(),
          row: h.parentElement?.parentElement?.getBoundingClientRect().toJSON(),
        }));
        assert(
          source.getBoundingClientRect().height > 0 &&
            target.getBoundingClientRect().top >
              source.getBoundingClientRect().top,
          `drag rows not laid out: ${JSON.stringify(rects)}`,
        );
        if (mode === "keyboard") {
          source.focus();
          source.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: " ",
              code: "Space",
              bubbles: true,
            }),
          );
          await pause(100);
          source.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "ArrowDown",
              code: "ArrowDown",
              bubbles: true,
            }),
          );
          await pause(400);
          during();
          source.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: " ",
              code: "Space",
              bubbles: true,
            }),
          );
        } else {
          const from = source.getBoundingClientRect(),
            to = target.getBoundingClientRect();
          const x = from.x + from.width / 2, y = from.y + from.height / 2;
          source.dispatchEvent(
            new PointerEvent("pointerdown", {
              pointerId: 1,
              isPrimary: true,
              pointerType: "mouse",
              button: 0,
              buttons: 1,
              clientX: x,
              clientY: y,
              bubbles: true,
            }),
          );
          document.dispatchEvent(
            new PointerEvent("pointermove", {
              pointerId: 1,
              isPrimary: true,
              pointerType: "mouse",
              buttons: 1,
              clientX: x,
              clientY: y + 15,
              bubbles: true,
            }),
          );
          await pause(100);
          document.dispatchEvent(
            new PointerEvent("pointermove", {
              pointerId: 1,
              isPrimary: true,
              pointerType: "mouse",
              buttons: 1,
              clientX: x,
              clientY: to.y + to.height / 2,
              bubbles: true,
            }),
          );
          await pause(100);
          during();
          document.dispatchEvent(
            new PointerEvent("pointerup", {
              pointerId: 1,
              isPrimary: true,
              pointerType: "mouse",
              button: 0,
              buttons: 0,
              clientX: x,
              clientY: to.y + to.height / 2,
              bubbles: true,
            }),
          );
        }
        await pause(400);
      };
      try {
        for (const mode of ["keyboard", "pointer"]) {
          await route("features/design", 'a[href="/features/sidebar"]');
          prefs.set(key, JSON.stringify({ data: [a, b, c] }));
          await route("features/sidebar", "#enable-panel");
          await until(
            () => handles().length === 3,
            "mounted panel list not ready",
          );
          const count = alerts.length;
          await gesture(mode, () => {
            prefs.set(key, JSON.stringify({ data: [b, a, c] }));
            faults.write = key;
          });
          await until(
            () => alerts.length > count,
            `mounted ${mode} reorder failure alert missing; ${
              document.querySelector('[role="status"]')?.textContent ??
                "no drag announcement"
            }`,
          );
          assertEquals(
            JSON.stringify(panels()),
            JSON.stringify([b, a, c]),
            "failed reorder keeps complete concurrent records",
          );
          await until(
            () =>
              JSON.stringify(order()) ===
                JSON.stringify(expectedOrder([b, a, c])),
            "failed reorder did not reload rendered order",
          );
          assert(
            handles().every((handle) => handle.tabIndex === 0),
            "drag controls remain keyboard accessible",
          );
          checkApprovals([b, a, c]);
          faults.write = "";
          await gesture(mode, () => undefined);
          await until(
            () => JSON.stringify(panels()) === JSON.stringify([a, b, c]),
            "retry did not persist complete reordered records",
          );
          checkApprovals([a, b, c]);
          await until(
            () =>
              JSON.stringify(order()) ===
                JSON.stringify(expectedOrder([a, b, c])),
            "retry did not update rendered order",
          );
          await route("features/design", 'a[href="/features/sidebar"]');
          await route("features/sidebar", "#enable-panel");
          await until(
            () =>
              JSON.stringify(order()) ===
                JSON.stringify(expectedOrder([a, b, c])),
            "reorder did not survive remount",
          );
          checkApprovals([a, b, c]);
        }
        const { rpc } = await import("../../src/lib/rpc/rpc.ts");
        const compare = rpc.compareAndSetStringPref;
        const read = rpc.getStringPref;
        for (const action of ["add", "edit", "delete"]) {
          await route("features/design", 'a[href="/features/sidebar"]');
          prefs.set(
            key,
            JSON.stringify({ data: action === "add" ? [] : [a, b, c] }),
          );
          await route("features/sidebar", "#enable-panel");
          await until(
            () => handles().length === (action === "add" ? 0 : 3),
            "initial records",
          );
          if (action === "add") {
            await button("Add Panel");
            await until(
              () => document.querySelector("#panel-url"),
              "new panel",
            );
            await input("#panel-url", "https://example.invalid/created");
          } else if (action === "edit") {
            await click('button[aria-label="Edit Panel"]');
            await until(
              () => document.querySelector("#panel-width"),
              "edit panel",
            );
            await input("#panel-width", "405");
          } else await click('button[aria-label="Delete"]');
          let committed = false, failed = false;
          const count = alerts.length;
          rpc.compareAndSetStringPref = async (...args) => {
            const result = await compare(...args);
            if (args[0] === key && result.updated) committed = true;
            return result;
          };
          rpc.getStringPref = async (...args) => {
            if (args[0] === key && committed && !failed) {
              failed = true;
              throw new Error("post-commit read failure");
            }
            return read(...args);
          };
          try {
            await button(action === "delete" ? "Delete" : "Save");
            await until(
              () =>
                failed && alerts.length > count &&
                !document.querySelector("[role=dialog]"),
              "committed " + action + " closes and warns",
            );
            assert(
              alerts.at(-1)?.includes("refresh the panel list"),
              "recovery feedback",
            );
          } finally {
            rpc.compareAndSetStringPref = compare;
            rpc.getStringPref = read;
          }
          const saved = panels();
          if (action === "add") {
            assert(saved[0]?.id.startsWith("panel-"), "generated panel ID");
            checkApprovals([{
              id: saved[0].id,
              type: "web",
              width: 300,
              url: "https://example.invalid/created",
              icon: "",
              userContextId: null,
              zoomLevel: null,
              userAgent: null,
              extensionId: null,
            }]);
          } else if (action === "delete") {
            checkApprovals([b, c]);
          } else {
            checkApprovals([{ ...a, width: 405 }, b, c]);
          }
          await route("features/design", 'a[href="/features/sidebar"]');
          await route("features/sidebar", "#enable-panel");
          await until(
            () =>
              JSON.stringify(order()) === JSON.stringify(expectedOrder(saved)),
            "recover committed list",
          );
          await click('button[aria-label="Delete"]');
          await button("Delete");
          await until(
            () =>
              handles().length === saved.length - 1 &&
              !document.querySelector("[role=dialog]"),
            "next action succeeds",
          );
          assertEquals(
            JSON.stringify(panels()),
            JSON.stringify(saved.slice(1)),
            "no duplicated or stale record",
          );
        }
        await route("features/design", 'a[href="/features/sidebar"]');
        prefs.set(key, JSON.stringify({ data: [a, b, c] }));
        await route("features/sidebar", "#enable-panel");
        await until(() => handles().length === 3, "conflict setup");
        await click('button[aria-label="Delete"]');
        const replacement = approvedFixture({ ...a, userContextId: 2 });
        prefs.set(key, JSON.stringify({ data: [replacement, b, c] }));
        const beforeConflict = alerts.length;
        let reads = 0;
        rpc.getStringPref = async (...args) => {
          if (args[0] === key && ++reads === 2) {
            throw new Error("conflict refresh failed");
          }
          return read(...args);
        };
        try {
          await button("Delete");
          await until(
            () =>
              alerts.length > beforeConflict &&
              !document.querySelector("[role=dialog]") &&
              handles().length === 0,
            "conflict refresh failure retires stale actions",
          );
          assert(
            alerts.at(-1)?.includes("refresh the panel list"),
            "conflict recovery guidance",
          );
          checkApprovals([replacement, b, c]);
        } finally {
          rpc.getStringPref = read;
        }
        await route("features/design", 'a[href="/features/sidebar"]');
        await route("features/sidebar", "#enable-panel");
        await until(() => handles().length === 3, "latest targets reloaded");
        await click('button[aria-label="Delete"]');
        await button("Delete");
        await until(
          () => handles().length === 2,
          "fresh confirmation after conflict",
        );
        checkApprovals([b, c]);
        for (const mode of ["write", "read", "failure", "missing"]) {
          await route("features/design", 'a[href="/features/sidebar"]');
          prefs.set(key, JSON.stringify({ data: [a, b, c] }));
          await route("features/sidebar", "#enable-panel");
          await until(() => handles().length === 3, "panel rows loaded");
          let committed = false;
          const held = Promise.withResolvers<void>();
          let delayed = false;
          rpc.compareAndSetStringPref = async (...args) => {
            const result = await compare(...args);
            if (result.updated) committed = true;
            if (mode === "write" && committed && !delayed) {
              delayed = true;
              await held.promise;
            }
            return result;
          };
          rpc.getStringPref = async (...args) => {
            const result = await read(...args);
            if (mode !== "write" && args[0] === key && committed && !delayed) {
              delayed = true;
              await held.promise;
              if (mode === "missing") return "";
              if (mode === "failure") {
                throw new Error("Injected refresh failure");
              }
            }
            return result;
          };
          const alertCount = alerts.length;
          try {
            await gesture("keyboard", () => {});
            await until(
              () => delayed && panels()[0].id === "B",
              "reorder committed before reply",
            );
            if (mode === "failure" || mode === "missing") {
              held.resolve();
              await until(
                () =>
                  alerts.length > alertCount &&
                  handles()[0]?.closest(".divide-y")?.getAttribute(
                      "aria-busy",
                    ) === "false",
                "failed refresh is visible",
              );
              assert(
                alerts.at(-1)?.includes("refresh the panel list"),
                "refresh guidance",
              );
              await gesture("keyboard", () => {});
              await until(
                () =>
                  JSON.stringify(panels()) === JSON.stringify([a, b, c]) &&
                  JSON.stringify(order()) ===
                    JSON.stringify(expectedOrder([a, b, c])),
                "reorder retry after failed read",
              );
              continue;
            }
            document.querySelectorAll<HTMLButtonElement>(
              'button[aria-label="Delete"]',
            )[2].click();
            await until(
              () =>
                [...document.querySelectorAll("button")].some((b) =>
                  b.textContent?.trim() === "Delete"
                ),
              "delete dialog opens",
            );
            await button("Delete");
            const correct = () =>
              JSON.stringify(order()) ===
                JSON.stringify(expectedOrder([b, a])) &&
              JSON.stringify(panels()) === JSON.stringify([b, a]);
            await until(correct, "deleted C while reorder reply was held");
            const busy = () =>
              handles()[0]?.closest(".divide-y")?.getAttribute("aria-busy");
            assertEquals(busy(), "true", "reorder reply still pending");
            held.resolve();
            await until(
              () => busy() === "false",
              "delayed reorder refresh completed",
            );
            assert(correct(), "late reorder reply must not restore C");
          } finally {
            held.resolve();
            rpc.compareAndSetStringPref = compare;
            rpc.getStringPref = read;
          }
        }
      } finally {
        faults.write = "";
        expose("alert", originalAlert);
        if (previous === undefined) prefs.delete(key);
        else prefs.set(key, previous);
        await route("features/design", 'a[href="/features/sidebar"]');
      }
    },
  }, {
    name:
      "Mounted identity edits remove startup approval only from the edited panel",
    fn: async () => {
      const key = "floorp.panelSidebar.data", previous = prefs.get(key);
      const url = "https://web.whatsapp.com/";
      const original: Panel = {
        id: "edited",
        type: "web",
        url,
        width: 300,
        userContextId: 0,
        icon: null,
        zoomLevel: null,
        userAgent: true,
        extensionId: null,
        loadAtStartupForBadges: true,
        badgeStartupIdentity: JSON.stringify(["web", url, 0]),
      };
      const other = { ...original, id: "other" };
      try {
        for (
          const change of [
            { url: "https://chat.google.com/" },
            { userContextId: 1 },
            {
              type: "static",
              url: "floorp//bookmarks",
              userContextId: null,
              userAgent: null,
            },
          ] as const
        ) {
          await route("features/design", 'a[href="/features/sidebar"]');
          prefs.set(key, JSON.stringify({ data: [original, other] }));
          await route("features/sidebar", "#enable-panel");
          const open = async () => {
            await click('button[aria-label="Edit Panel"]');
            await until(
              () => document.querySelector("#panel-type"),
              "edit dialog opens",
            );
          };
          await open();
          if (change.type) await input("#panel-type", change.type);
          if (change.url) await input("#panel-url", change.url);
          else await input("#panel-userContextId", "1");
          await button("Save");
          await until(
            () => !document.querySelector("#panel-type"),
            "identity edit saved",
          );
          const expected = {
            ...original,
            ...change,
            loadAtStartupForBadges: false,
            badgeStartupIdentity: undefined,
          };
          assertEquals(
            JSON.stringify(panels()),
            JSON.stringify([expected, other]),
            "only edited destination loses consent",
          );
          await open();
          assertEquals(
            element<HTMLSelectElement>("#panel-type").value,
            expected.type,
            "reloaded type",
          );
          assertEquals(
            element<HTMLInputElement>("#panel-url").value,
            expected.url,
            "reloaded URL",
          );
          if (expected.type === "web") {
            assertEquals(
              element<HTMLSelectElement>("#panel-userContextId").value,
              String(expected.userContextId),
              "reloaded container",
            );
          }
          await button("Cancel");
        }
      } finally {
        if (previous === undefined) prefs.delete(key);
        else prefs.set(key, previous);
      }
    },
  }, {
    name:
      "Mounted stale editor and delete confirmation explain conflicts and preserve replacement",
    fn: async () => {
      const key = "floorp.panelSidebar.data", previous = prefs.get(key);
      const original: Panel = {
        id: "stale-ui",
        type: "web",
        url: "https://web.whatsapp.com/",
        width: 300,
        userContextId: 0,
        icon: null,
        zoomLevel: null,
        userAgent: null,
        extensionId: null,
        loadAtStartupForBadges: true,
      };
      const replacement = {
        ...original,
        url: "https://chat.google.com/",
        userContextId: 1,
        loadAtStartupForBadges: false,
      };
      const oldAlert = globalThis.alert;
      const alerts: string[] = [];
      expose("alert", (message: unknown) => alerts.push(String(message)));
      try {
        await route("features/design", 'a[href="/features/sidebar"]');
        prefs.set(key, JSON.stringify({ data: [original] }));
        await route("features/sidebar", "#enable-panel");
        await click('button[aria-label="Edit Panel"]');
        await until(
          () => document.querySelector("#panel-width"),
          "width editor opens",
        );
        await input("#panel-width", "410");
        const concurrent = {
          ...original,
          loadAtStartupForBadges: false,
          zoomLevel: 1.5,
        };
        prefs.set(key, JSON.stringify({ data: [concurrent] }));
        await button("Save");
        await until(
          () => !document.querySelector("#panel-width"),
          "width edit accepted",
        );
        assertEquals(
          JSON.stringify(panels()),
          JSON.stringify([{ ...concurrent, width: 410 }]),
          "mounted editor preserves concurrent consent and zoom",
        );
        await click('button[aria-label="Edit Panel"]');
        await until(
          () => document.querySelector("#panel-width"),
          "stale editor opens",
        );
        await input("#panel-width", "500");
        prefs.set(key, JSON.stringify({ data: [replacement] }));
        await button("Save");
        await until(
          () =>
            document.querySelector("[role=dialog] [role=alert]")?.textContent
              ?.includes("changed in another window"),
          "stale editor conflict explained",
        );
        assertEquals(
          JSON.stringify(panels()),
          JSON.stringify([replacement]),
          "stale form leaves replacement unchanged",
        );
        await button("Cancel");
        await click('button[aria-label="Edit Panel"]');
        await until(
          () => document.querySelector("#panel-url"),
          "fresh editor opens",
        );
        assertEquals(
          element<HTMLInputElement>("#panel-url").value,
          replacement.url,
          "reopened editor uses latest destination",
        );
        assertEquals(
          element<HTMLSelectElement>("#panel-userContextId").value,
          "1",
          "reopened editor uses latest container",
        );
        await input("#panel-width", "450");
        await button("Save");
        await until(
          () =>
            panels()[0].width === 450 &&
            !document.querySelector("[role=dialog]"),
          "fresh edit succeeds without reloading settings",
        );
        await click('button[aria-label="Delete"]');
        assertEquals(
          JSON.stringify(panels()),
          JSON.stringify([{ ...replacement, width: 450 }]),
          "reopened save preserves the complete replacement record",
        );
        const changedAgain = { ...replacement, width: 450, userContextId: 0 };
        prefs.set(key, JSON.stringify({ data: [changedAgain] }));
        const count = alerts.length;
        await button("Delete");
        await until(
          () => alerts.length > count,
          "stale delete conflict explained",
        );
        assert(
          alerts.at(-1)?.includes("changed in another window"),
          "localized conflict message",
        );
        assertEquals(
          JSON.stringify(panels()),
          JSON.stringify([changedAgain]),
          "replacement is not deleted by old confirmation",
        );
        await click('button[aria-label="Delete"]');
        await button("Delete");
        await until(
          () => panels().length === 0,
          "fresh replacement confirmation succeeds",
        );
      } finally {
        expose("alert", oldAlert);
        if (previous === undefined) prefs.delete(key);
        else prefs.set(key, previous);
        await route("features/design", 'a[href="/features/sidebar"]');
      }
    },
  }, {
    name: "Web panel editor saves every field and reloads",
    fn: async () => {
      await route("features/sidebar", "#enable-panel");
      await button("Add Panel");
      await until(
        () => document.querySelector("#panel-url"),
        "Panel editor not ready",
      );
      await input("#panel-url", "https://example.invalid/panel");
      await input(
        "#panel-icon",
        "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E",
      );
      await input("#panel-width", "500");
      await input("#panel-zoomLevel", "1.25");
      await input("#panel-userContextId", "1");
      await click("input[name=userAgent]");
      faults.write = "floorp.panelSidebar.data";
      try {
        await button("Save");
        await until(
          () => document.querySelector("[role=dialog] [role=alert]"),
          "Panel failure not shown",
        );
        assertEquals(panels().length, 0, "Panel written after failure");
      } finally {
        faults.write = "";
      }
      await button("Save");
      await until(() => panels().length === 1, "Panel not created");
      const panel = panels()[0];
      assertEquals(panel.url, "https://example.invalid/panel", "Panel URL");
      assertEquals(panel.width, 500, "Panel width");
      assertEquals(panel.zoomLevel, 1.25, "Panel zoom");
      assertEquals(panel.userContextId, 1, "Panel container");
      assertEquals(panel.userAgent, true, "Panel user agent");
      assert(panel.icon?.startsWith("data:image/"), "Panel icon not saved");
      await route("features/sidebar", "#enable-panel");
      await click('button[aria-label="Edit Panel"]');
      await until(
        () => document.querySelector("#panel-width"),
        "Panel edit reload",
      );
      assertEquals(
        element<HTMLInputElement>("#panel-width").value,
        "500",
        "Saved width reloaded",
      );
      await input("#panel-width", "600");
      await button("Save");
      await until(() => panels()[0].width === 600, "Edited panel not saved");
    },
  }];
  for (
    const [type, selector, value] of [[
      "static",
      "#panel-url",
      "floorp//bookmarks",
    ], ["extension", "#panel-extensionId", "test@example.invalid"]]
  ) {
    tests.push({
      name: `${type} panel creates correct type and source`,
      fn: async () => {
        await route("features/sidebar", "#enable-panel");
        await button("Add Panel");
        await until(
          () => document.querySelector("#panel-type"),
          "Panel modal not ready",
        );
        await input("#panel-type", type);
        await input(selector, value);
        await button("Save");
        await until(() =>
          panels().some((panel) =>
            panel.type === type &&
            (panel.type === "extension" ? panel.extensionId : panel.url) ===
              value
          ), "Panel type not saved");
      },
    });
  }
  tests.push({
    name: "Panel deletion requires confirmation and preserves other panels",
    fn: async () => {
      await route("features/sidebar", "#enable-panel");
      const count = panels().length;
      await click('button[aria-label="Delete"]');
      assertEquals(panels().length, count, "Deleted before confirmation");
      await button("Cancel");
      assertEquals(panels().length, count, "Cancelled deletion changed data");
      await click('button[aria-label="Delete"]');
      await button("Delete");
      await until(() => panels().length === count - 1, "Panel not deleted");
    },
  });
  tests.push({
    name: "PWA rename fails visibly, retries and reloads",
    fn: async () => {
      await route("features/webapps", "#enable-pwa");
      await button("Rename App");
      await input("[role=dialog] input", "Renamed app");
      management.fail = "rename";
      try {
        await button("Rename");
        await until(
          () => document.querySelector("[role=dialog] [role=alert]"),
          "Rename failure not shown",
        );
        assertEquals(
          management.apps.test.name,
          "Test app",
          "Failed rename applied",
        );
      } finally {
        management.fail = "";
      }
      await button("Rename");
      await until(
        () => !document.querySelector("[role=dialog]"),
        "Rename modal not closed",
      );
      await route("features/webapps", "#enable-pwa");
      await until(
        () => document.body.textContent!.includes("Renamed app"),
        "Renamed app not reloaded",
      );
    },
  });
  tests.push({
    name: "PWA container selection applies and reloads",
    fn: async () => {
      await button("Container");
      await input("[role=dialog] select", "1");
      await button("Save");
      assertEquals(
        management.apps.test.userContextId,
        1,
        "Container not saved",
      );
      await route("features/webapps", "#enable-pwa");
      await button("Container");
      assertEquals(
        element<HTMLSelectElement>("[role=dialog] select").value,
        "1",
        "Container not reloaded",
      );
      await button("Cancel");
    },
  });
  tests.push({
    name:
      "native PWA container rejection explains preserved session without changing data",
    fn: async () => {
      await button("Container");
      await input("[role=dialog] select", "0");
      management.fail = "native-context";
      try {
        await button("Save");
        await until(
          () =>
            document.querySelector("[role=dialog] [role=alert]")?.textContent
              ?.includes("current login and site data have been kept"),
          "Native container restriction was not explained",
        );
        assertEquals(
          management.apps.test.userContextId,
          1,
          "Rejected native change modified the active container",
        );
      } finally {
        management.fail = "";
      }
      await button("Cancel");
    },
  });
  tests.push({
    name: "PWA uninstall confirmation and cancellation",
    fn: async () => {
      await button("Uninstall App");
      await button("Cancel");
      assert(management.apps.test, "Uninstalled after cancel");
      await button("Uninstall App");
      management.fail = "uninstall";
      try {
        await button("Uninstall");
        await until(
          () => document.querySelector("[role=dialog] [role=alert]"),
          "Uninstall veto was not shown",
        );
        assert(management.apps.test, "Rejected uninstall removed app data");
      } finally {
        management.fail = "";
      }
      await button("Uninstall");
      assert(!management.apps.test, "PWA not uninstalled");
      await route("features/webapps", "#enable-pwa");
      assert(
        !document.body.textContent!.includes("Renamed app"),
        "Removed PWA still listed",
      );
      assert(
        calls.some((call) =>
          call.method === "NRUninstallSsb" && call.args[0] === "test"
        ),
        "Wrong app uninstall",
      );
    },
  });
  tests.push({
    name: "Floorp OS failed enable, enable, disable and reload",
    fn: async () => {
      await route("features/floorp-os", "main button");
      await pause();
      management.fail = "os";
      try {
        await button("Enable Floorp OS");
        assert(!management.osEnabled, "Failed enable changed OS state");
        await until(
          () => document.body.textContent!.includes("Injected enable failure"),
          "OS failure missing",
        );
      } finally {
        management.fail = "";
      }
      await button("Enable Floorp OS");
      await until(() => management.osEnabled, "OS not enabled");
      await route("features/floorp-os", "main button");
      await pause();
      await button("Disable Floorp OS");
      await until(() => !management.osEnabled, "OS not disabled");
    },
  });
  tests.push({
    name: "Workspace initialization calls the actor only after confirmation",
    fn: async () => {
      await route("features/workspaces", "#enable-workspaces");
      const count = () =>
        calls.filter((call) => call.method === "NRInitializeWorkspaces").length;
      const before = count();
      await button("Initialize workspaces");
      await button("Cancel");
      assertEquals(count(), before, "Cancelled initialization called actor");
      await button("Initialize workspaces");
      await button("Initialize");
      await until(
        () => count() === before + 1,
        "Initialization did not reach actor",
      );
    },
  });
  const app = {
    id: "one",
    name: "First app",
    start_url: "https://example.invalid/one",
    icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E",
    userContextId: 0,
  };
  const listed = (name: string) => document.body.textContent!.includes(name);
  const dialogClosed = () => !document.querySelector("[role=dialog]");
  for (const edit of ["rename", "container"]) {
    tests.push({
      name: `Unconfirmed PWA ${edit} leaves the original app and allows retry`,
      fn: async () => {
        const method = edit === "rename" ? "NRRenameSsb" : "NRSetSsbContainer";
        const original =
          Object.getOwnPropertyDescriptor(globalThis, method)!.value;
        const previous = management.apps;
        management.apps = { [app.id]: { ...app } };
        try {
          expose(method, () => Promise.resolve(undefined));
          await route("features/webapps", "#enable-pwa");
          await until(() => listed(app.name), "PWA missing");
          if (edit === "rename") {
            await button("Rename App");
            await input("[role=dialog] input", "Updated app");
            await button("Rename");
          } else {
            await button("Container");
            await input("[role=dialog] select", "1");
            await button("Save");
          }
          await until(
            () =>
              document.querySelector("[role=dialog] [role=alert]") ||
              dialogClosed(),
            "Edit response missing",
          );
          assert(!dialogClosed(), "Missing confirmation treated as success");
          await button("Cancel");
          await until(dialogClosed, "Edit not cancelled");
          assert(listed(app.name), "Unconfirmed edit hid original app");
          assert(
            !listed(edit === "rename" ? "Updated app" : "Test container"),
            "Unconfirmed edit appeared",
          );
        } finally {
          expose(method, original);
          management.apps = previous;
        }
      },
    });
    tests.push({
      name: `Confirmed PWA ${edit} appears when the dialog closes`,
      fn: async () => {
        const previous = management.apps;
        management.apps = { [app.id]: { ...app } };
        try {
          await route("features/webapps", "#enable-pwa");
          await until(() => listed(app.name), "PWA missing");
          if (edit === "rename") {
            await button("Rename App");
            await input("[role=dialog] input", "Updated app");
            await button("Rename");
          } else {
            await button("Container");
            await input("[role=dialog] select", "1");
            await button("Save");
          }
          await until(dialogClosed, "Edit dialog did not close");
          assert(
            listed(edit === "rename" ? "Updated app" : "Test container"),
            "Confirmed edit missing before navigation",
          );
        } finally {
          management.apps = previous;
        }
      },
    });
  }
  tests.push({
    name: "Completing a cancelled rename leaves the next app dialog intact",
    fn: async () => {
      const original =
        Object.getOwnPropertyDescriptor(globalThis, "NRRenameSsb")!.value;
      const previous = management.apps;
      const keep = { ...app, id: "two", name: "Second app", userContextId: 1 };
      const pending = Promise.withResolvers<void>();
      management.apps = { [app.id]: { ...app }, [keep.id]: keep };
      try {
        expose("NRRenameSsb", async (id: string, name: string) => {
          assertEquals(id, app.id, "Editing the first app");
          await pending.promise;
          management.apps[id] = { ...app, name };
          return "ok";
        });
        await route("features/webapps", "#enable-pwa");
        await until(() => listed(app.name) && listed(keep.name), "Both apps");
        await button("Rename App");
        await input("[role=dialog] input", "Ocean");
        await button("Rename");
        await button("Cancel");
        await until(dialogClosed, "Rename cancelled");
        const row = element('img[alt="Second app"]').parentElement;
        const control = Array.from(row!.querySelectorAll("button")).find(
          (node) => node.textContent?.trim() === "Container",
        );
        assert(control, "Container action on the second app");
        control.click();
        await until(
          () => !!document.querySelector("[role=dialog] select"),
          "Container dialog",
        );
        pending.resolve();
        await until(() => listed("Ocean"), "Confirmed rename visible");
        assertEquals(
          element<HTMLSelectElement>("[role=dialog] select").value,
          "1",
          "Second dialog preserved",
        );
        await button("Cancel");
      } finally {
        pending.resolve();
        await pause();
        expose("NRRenameSsb", original);
        management.apps = previous;
      }
    },
  });
  tests.push({
    name: "A focus refresh during PWA rename cannot lose the confirmed app",
    fn: async () => {
      const original = Object.getOwnPropertyDescriptor(
        globalThis,
        "NRRenameSsb",
      )!.value;
      const previous = management.apps;
      const keep = {
        ...app,
        id: "two",
        name: "Second app",
        userContextId: 1,
      };
      const renamed = "Updated first app";
      const reinstall = Promise.withResolvers<void>();
      management.apps = { [app.id]: { ...app }, [keep.id]: keep };
      try {
        expose("NRRenameSsb", async (id: string, name: string) => {
          assertEquals(id, app.id, "Rename the first app");
          assertEquals(name, renamed, "Send the new name");
          // Legacy macOS rename removes the record before reinstalling it.
          delete management.apps[id];
          await reinstall.promise;
          management.apps[id] = { ...app, name };
          return "ok";
        });
        await route("features/webapps", "#enable-pwa");
        await until(() => listed(app.name) && listed(keep.name), "Both apps");
        await button("Rename App");
        await input("[role=dialog] input", renamed);
        await button("Rename");
        assert(!management.apps[app.id], "Reinstall is pending");
        keep.name = "Updated second app";
        document.documentElement.dispatchEvent(new Event("focus"));
        await until(() => listed(keep.name), "Focus refresh did not arrive");
        reinstall.resolve();
        await until(dialogClosed, "Rename dialog did not close");
        assertEquals(
          document.querySelectorAll(`img[alt="${renamed}"]`).length,
          1,
          "Confirmed app missing or duplicated after a partial list read",
        );
        assert(listed(keep.name), "Other container lost its refreshed name");
      } finally {
        reinstall.resolve();
        await reinstall.promise;
        expose("NRRenameSsb", original);
        management.apps = previous;
      }
    },
  });
  tests.push({
    name: "An unconfirmed PWA removal keeps the app and offers a retry",
    fn: async () => {
      const original = Object.getOwnPropertyDescriptor(
        globalThis,
        "NRUninstallSsb",
      )!.value;
      const previous = management.apps;
      management.apps = { [app.id]: { ...app } };
      try {
        expose("NRUninstallSsb", () => Promise.resolve(undefined));
        await route("features/webapps", "#enable-pwa");
        await until(() => listed(app.name), "PWA missing");
        await button("Uninstall App");
        await button("Uninstall");
        await until(
          () =>
            document.querySelector("[role=dialog] [role=alert]") ||
            dialogClosed(),
          "Uninstall response missing",
        );
        assert(!dialogClosed(), "Missing confirmation treated as success");
        await button("Cancel");
        assert(listed(app.name), "Unconfirmed removal hid an app");
      } finally {
        expose("NRUninstallSsb", original);
        management.apps = previous;
      }
    },
  });
  tests.push({
    name: "A stale list read cannot restore a confirmed PWA removal",
    fn: async () => {
      const originalList = Object.getOwnPropertyDescriptor(
        globalThis,
        "NRGetInstalledApps",
      )!.value;
      const originalRemove = Object.getOwnPropertyDescriptor(
        globalThis,
        "NRUninstallSsb",
      )!.value;
      // The real store keys a manifest by its start URL and container.
      const keep = {
        ...app,
        id: "two",
        name: "Second app",
        userContextId: 1,
      };
      const key = buildSsbKey(app.start_url, app.userContextId);
      const apps = new Map([
        [key, app],
        [buildSsbKey(keep.start_url, keep.userContextId), keep],
      ]);
      const snapshot = () => JSON.stringify(Object.fromEntries(apps));
      try {
        expose(
          "NRGetInstalledApps",
          (done: (value: string) => void) => done(snapshot()),
        );
        expose("NRUninstallSsb", (id: string) => {
          assertEquals(id, app.id, "The first app was selected");
          apps.delete(key);
          return Promise.resolve("ok");
        });
        await route("features/webapps", "#enable-pwa");
        await until(
          () => listed(app.name) && listed(keep.name),
          "Both apps listed",
        );

        const pending: Array<() => void> = [];
        expose("NRGetInstalledApps", (done: (value: string) => void) => {
          const previous = snapshot();
          pending.push(() => done(previous));
        });
        document.documentElement.dispatchEvent(new Event("focus"));
        assert(pending.length > 0, "Focus requested an app list");
        await button("Uninstall App");
        await button("Uninstall");
        await until(dialogClosed, "Uninstall dialog did not close");
        assert(!apps.has(key), "Selected store entry was not removed");
        assert(!listed(app.name), "Removed PWA still listed before navigation");
        for (const complete of pending) complete();
        await pause();
        assert(!listed(app.name), "A late reply restored the removed app");
        assert(listed(keep.name), "App in the other container disappeared");
        keep.name = "Updated app";
        pending.length = 0;
        document.documentElement.dispatchEvent(new Event("focus"));
        for (const complete of pending) complete();
        await until(() => listed(keep.name), "New list was ignored");
        assert(!listed(app.name), "Removed app reappeared on refresh");
      } finally {
        expose("NRGetInstalledApps", originalList);
        expose("NRUninstallSsb", originalRemove);
      }
    },
  });
  await executeCases(tests);
}
export async function runAllTests() {
  await runFixture(
    "http://localhost:5196/test/integration/index.html?suite=management",
  );
}
