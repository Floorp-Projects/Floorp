// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import * as coordinator from "../../browser-features/modules/common/workspace-container-bindings.ts";

// Exercise the profile module's real observers and persistence queue without
// overriding the process console or touching a browser profile.
const source = await Deno.readTextFile(
  new URL(
    "../../browser-features/modules/modules/workspaces/WorkspaceContainerBindings.sys.mts",
    import.meta.url,
  ),
);
const { create } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function create({coordinator, console, IOUtils, Services}) {
  const { WorkspaceContainerBindingCoordinator, WORKSPACE_CONTAINER_BINDINGS_CHANGED,
          WORKSPACE_CONTAINER_ASSOCIATION_CHANGED } = coordinator;
  const ChromeUtils = {importESModule: () => ({
    ContextualIdentityService: {getPublicIdentities: () => []},
  })};
  const PathUtils = {profileDir: "/synthetic/profile", join: (...p) => p.join("/")};
  ${
    source.replace(/^import [^;]+;$/gm, "")
      .replace(/^export (?:type )?\{[^;]+;$/gm, "").replace(/^export /gm, "")
  }
  return WorkspaceContainerBindings;
}
`)
);

async function fixture(throwing: boolean) {
  const calls: unknown[][] = [];
  const observers = new Map<string, (subject: unknown) => void>();
  const fault = new Error("/synthetic/profile-canary/container-id");
  let fail = false;
  const saved: coordinator.WorkspaceContainerBindingState[] = [];
  const bindings: coordinator.WorkspaceContainerBindingCoordinator = create({
    coordinator,
    console: {
      error(...args: unknown[]) {
        calls.push(args);
        if (throwing) throw new Error("console unavailable");
      },
    },
    IOUtils: {
      readJSON: () => Promise.resolve(null),
      writeJSON(_: string, state: coordinator.WorkspaceContainerBindingState) {
        if (fail) return Promise.reject(fault);
        saved.push(state);
        return Promise.resolve();
      },
    },
    Services: {
      obs: {
        addObserver: (fn: () => void, key: string) => observers.set(key, fn),
        notifyObservers() {},
      },
      prefs: {
        addObserver: (key: string, fn: () => void) => observers.set(key, fn),
        getBoolPref: () => true,
      },
      uuid: { generateUUID: () => "{" + crypto.randomUUID() + "}" },
    },
  });
  await bindings.ready();
  bindings.noteCreated(1);
  await bindings.flush();
  fail = true;
  return {
    bindings,
    calls,
    fault,
    saved,
    notify: (key: string, wrappedJSObject: unknown) =>
      observers.get(key)!({ wrappedJSObject }),
    recover() {
      fail = false;
    },
  };
}

for (const throwing of [false, true]) {
  for (
    const topic of [
      "contextual-identity-created",
      "contextual-identity-deleted",
      "privacy.userContext.enabled",
    ]
  ) {
    Deno.test(
      "UV-20 " + topic + " retains failed writes with a " +
        (throwing ? "throwing" : "recording") + " console",
      async () => {
        const { bindings, calls, fault, notify, recover, saved } =
          await fixture(throwing);
        notify(topic, { userContextId: 1 });
        // A subsequent flush runs after the observer's own attempt and must
        // still reject until the durable write can actually succeed.
        assertStrictEquals(await assertRejects(() => bindings.flush()), fault);
        assertEquals(calls, [[
          "[WorkspaceContainerBindings] Could not persist container state",
        ]]);
        assertEquals(saved.length, 2);
        recover();
        await bindings.flush();
        assertEquals(saved.length, 3);
        assertEquals(
          saved[2].instances["1"].deleted,
          topic === "contextual-identity-deleted",
        );
        assertEquals(
          saved[2].instances["1"].instanceId !==
            saved[1].instances["1"].instanceId,
          topic === "contextual-identity-created",
        );
      },
    );
  }
}

Deno.test("container removal still blocks on the original persistence error", async () => {
  const { calls, fault, notify } = await fixture(true);
  const blockers: Promise<void>[] = [];
  notify("floorp-container-removal-preparing", {
    operationId: crypto.randomUUID(),
    userContextId: 1,
    reason: "delete",
    blockers,
  });
  assertEquals(blockers.length, 1);
  assertStrictEquals(await assertRejects(() => blockers[0]), fault);
  assertEquals(calls, []);
});
