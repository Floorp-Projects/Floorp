// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";
import {
  type ModalActorLike,
  ModalManager,
  type ModalManagerEnvironment,
} from "../modalManager.tsx";
import type {
  ModalRequestIdentity,
  ModalResultEnvelope,
  ModalShowRequest,
  ModalTerminalReason,
  TFormResult,
} from "../utils/type.ts";

type DeferredQuery = {
  request: ModalShowRequest;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
};

class FakeActor implements ModalActorLike {
  readonly sent: Array<{ name: string; data: unknown }> = [];
  readonly shows = new Map<string, DeferredQuery>();
  pingMode: "alive" | "dead" | "silent" | "reject" = "alive";
  throwOnShow = false;

  sendQuery(name: string, data: unknown): Promise<unknown> {
    this.sent.push({ name, data });
    if (name === "NRChromeModal:show") {
      if (this.throwOnShow) {
        throw new Error("actor threw");
      }
      const request = data as ModalShowRequest;
      return new Promise((resolve, reject) => {
        this.shows.set(request.requestId, { request, resolve, reject });
      });
    }
    if (name === "NRChromeModal:ping") {
      const identity = data as ModalRequestIdentity;
      if (this.pingMode === "silent") {
        return new Promise(() => {});
      }
      if (this.pingMode === "reject") {
        return Promise.reject(new Error("actor unavailable"));
      }
      return Promise.resolve({
        ...identity,
        ready: this.pingMode === "alive",
      });
    }
    return Promise.resolve(true);
  }

  finish(
    identity: ModalRequestIdentity,
    reason: ModalTerminalReason,
    result: TFormResult | null,
  ): void {
    const response: ModalResultEnvelope = { ...identity, reason, result };
    this.shows.get(identity.requestId)?.resolve(response);
  }

  fail(identity: ModalRequestIdentity): void {
    this.shows.get(identity.requestId)?.reject(new Error("query failed"));
  }
}

class FakeClock {
  private nextHandle = 1;
  private readonly timers = new Map<number, () => void>();
  private readonly allCallbacks = new Map<number, () => void>();

  get activeTimers(): number {
    return this.timers.size;
  }

  setTimer = (callback: () => void, _delayMs: number): number => {
    const handle = this.nextHandle++;
    this.timers.set(handle, callback);
    this.allCallbacks.set(handle, callback);
    return handle;
  };

  clearTimer = (handle: number | ReturnType<typeof globalThis.setTimeout>) => {
    this.timers.delete(Number(handle));
  };

  runNext(): number {
    const entry = this.timers.entries().next().value as
      | [number, () => void]
      | undefined;
    if (!entry) {
      throw new Error("no pending timer");
    }
    const [handle, callback] = entry;
    this.timers.delete(handle);
    callback();
    return handle;
  }

  runEvenIfCleared(handle: number): void {
    const callback = this.allCallbacks.get(handle);
    if (!callback) {
      throw new Error(`unknown timer ${handle}`);
    }
    callback();
  }

  firstHandle(): number {
    const handle = this.allCallbacks.keys().next().value;
    if (typeof handle !== "number") {
      throw new Error("no timer was registered");
    }
    return handle;
  }
}

type ManagerHarness = {
  actor: FakeActor;
  clock: FakeClock;
  manager: ModalManager;
  visible: boolean;
  hiddenCount: number;
  keydown: ((event: KeyboardEvent) => void) | null;
};

function createHarness(
  actor = new FakeActor(),
  getActor: (
    signal: AbortSignal,
  ) => ModalActorLike | Promise<ModalActorLike | null> = () => actor,
  overrides: Partial<ModalManagerEnvironment> = {},
): ManagerHarness {
  const clock = new FakeClock();
  const state: ManagerHarness = {
    actor,
    clock,
    manager: null as unknown as ModalManager,
    visible: false,
    hiddenCount: 0,
    keydown: null,
  };
  const environment: Partial<ModalManagerEnvironment> = {
    getContainer: () => ({ focus: () => {} }),
    getActor,
    setVisible: (visible) => {
      state.visible = visible;
      if (!visible) {
        state.hiddenCount++;
      }
    },
    setSize: () => {},
    focusWindow: () => {},
    notifyHidden: () => {},
    addKeydownListener: (listener) => {
      state.keydown = listener;
    },
    removeKeydownListener: (listener) => {
      if (state.keydown === listener) {
        state.keydown = null;
      }
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    createRequestId: (epoch) => `request-${epoch}`,
    ...overrides,
  };
  state.manager = new ModalManager(environment, {
    watchdogDelayMs: 10,
    pingTimeoutMs: 10,
  });
  return state;
}

const form = { forms: [], title: "lifecycle" };
const size = { width: 400, height: 300 };

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function testRegistersBeforeActorContinuation(): void {
  const harness = createHarness();
  void harness.manager.show(form, size);
  const active = harness.manager.getActiveRequestIdentity();
  const query = harness.actor.sent[0];
  assert(active !== null, "request must be active synchronously");
  assertEquals(query.name, "NRChromeModal:show", "show query is sent");
  assertEquals(
    (query.data as ModalShowRequest).requestId,
    active.requestId,
    "the actor receives the registered request identity",
  );
  harness.manager.hide();
  harness.manager.dispose();
}

async function testRapidReplacementIgnoresStaleCompletion(): Promise<void> {
  const harness = createHarness();
  const first = harness.manager.show(form, size);
  const firstIdentity = harness.manager.getActiveRequestIdentity();
  assert(firstIdentity !== null, "first request is active");
  const staleWatchdog = harness.clock.firstHandle();

  const second = harness.manager.show(form, size);
  const secondIdentity = harness.manager.getActiveRequestIdentity();
  assert(secondIdentity !== null, "replacement is active");
  assertEquals(await first, null, "old caller settles once with null");
  assert(harness.visible, "replacement keeps the overlay visible");

  const replacementCancel = harness.actor.sent.find((entry) =>
    entry.name === "NRChromeModal:cancel" &&
    (entry.data as ModalRequestIdentity).requestId === firstIdentity.requestId
  );
  assert(replacementCancel !== undefined, "old actor request is targeted");
  assertEquals(
    (replacementCancel.data as { reason: string }).reason,
    "replacement",
    "replacement cancellation has an explicit reason",
  );

  harness.clock.runEvenIfCleared(staleWatchdog);
  harness.actor.finish(firstIdentity, "submit", { stale: "value" });
  await flushPromises();
  assertEquals(
    harness.manager.getActiveRequestIdentity()?.requestId,
    secondIdentity.requestId,
    "stale timer and result cannot clear the replacement",
  );
  assert(harness.visible, "stale completion cannot hide the replacement");

  const expected = { current: "value" };
  harness.actor.finish(secondIdentity, "submit", expected);
  assertEquals(await second, expected, "replacement result is delivered");
  assertEquals(harness.visible, false, "matching submit hides the overlay");
  assertEquals(harness.hiddenCount, 1, "only matching completion hides once");
  harness.manager.dispose();
}

async function testEscapeAndProgrammaticHideAreTargeted(): Promise<void> {
  const escapeHarness = createHarness();
  const escaped = escapeHarness.manager.show(form, size);
  const escapeIdentity = escapeHarness.manager.getActiveRequestIdentity();
  assert(escapeIdentity !== null, "escape request is active");
  escapeHarness.keydown?.({ key: "Escape" } as KeyboardEvent);
  assertEquals(await escaped, null, "Escape settles null");
  const escapeCancel = escapeHarness.actor.sent.find((entry) =>
    entry.name === "NRChromeModal:cancel"
  );
  assertEquals(
    (escapeCancel?.data as { reason: string }).reason,
    "escape",
    "Escape sends a targeted reason",
  );
  escapeHarness.manager.dispose();

  const hideHarness = createHarness();
  const hidden = hideHarness.manager.show(form, size);
  hideHarness.manager.hide("hide");
  assertEquals(await hidden, null, "programmatic hide settles null");
  const hideCancel = hideHarness.actor.sent.find((entry) =>
    entry.name === "NRChromeModal:cancel"
  );
  assertEquals(
    (hideCancel?.data as { reason: string }).reason,
    "hide",
    "programmatic hide sends a targeted reason",
  );
  hideHarness.manager.dispose();
}

async function testBackdropIsMatchingCancellation(): Promise<void> {
  const harness = createHarness();
  const shown = harness.manager.show(form, size);
  const target = {};
  harness.manager.handleBackdropClick({
    target,
    currentTarget: target,
  } as unknown as MouseEvent);
  assertEquals(await shown, null, "backdrop settles null");
  const cancel = harness.actor.sent.find((entry) =>
    entry.name === "NRChromeModal:cancel"
  );
  assertEquals(
    (cancel?.data as { reason: string }).reason,
    "backdrop",
    "backdrop sends a targeted reason",
  );
  harness.manager.dispose();
}

async function testDeadSilentAndActorErrorsSettleOnce(): Promise<void> {
  const deadActor = new FakeActor();
  deadActor.pingMode = "dead";
  const deadHarness = createHarness(deadActor);
  const dead = deadHarness.manager.show(form, size);
  deadHarness.clock.runNext();
  await flushPromises();
  assertEquals(await dead, null, "dead child settles null");
  assertEquals(deadHarness.hiddenCount, 1, "dead child hides once");
  deadHarness.manager.dispose();

  const silentActor = new FakeActor();
  silentActor.pingMode = "silent";
  const silentHarness = createHarness(silentActor);
  const silent = silentHarness.manager.show(form, size);
  silentHarness.clock.runNext();
  silentHarness.clock.runNext();
  await flushPromises();
  assertEquals(await silent, null, "silent child watchdog settles null");
  assertEquals(silentHarness.hiddenCount, 1, "timeout hides once");
  silentHarness.manager.dispose();

  const throwingActor = new FakeActor();
  throwingActor.throwOnShow = true;
  const throwingHarness = createHarness(throwingActor);
  assertEquals(
    await throwingHarness.manager.show(form, size),
    null,
    "actor throw settles null",
  );
  assertEquals(throwingHarness.hiddenCount, 1, "actor throw hides once");
  throwingHarness.manager.dispose();

  const rejectingActor = new FakeActor();
  const rejectingHarness = createHarness(rejectingActor);
  const rejected = rejectingHarness.manager.show(form, size);
  const rejectedIdentity = rejectingHarness.manager
    .getActiveRequestIdentity();
  assert(rejectedIdentity !== null, "rejecting request is active");
  rejectingActor.fail(rejectedIdentity);
  assertEquals(await rejected, null, "actor query rejection settles null");
  assertEquals(
    rejectingHarness.hiddenCount,
    1,
    "actor query rejection hides once",
  );
  rejectingHarness.manager.dispose();
}

async function testSimultaneousEditors(reverse: boolean) {
  const gate = Promise.withResolvers<ModalActorLike>();
  const notifications: string[] = [];
  const actor = new FakeActor();
  let signal!: AbortSignal;
  let requests = 0;
  const harness = createHarness(actor, (lifetime) => {
    signal = lifetime;
    return ++requests === 1 ? gate.promise : actor;
  });
  const options = (id: "workspaces" | "panel-sidebar") => ({
    ...size,
    editor: {
      id,
      onConflict: () => {
        notifications.push(id);
        if (id === "workspaces") {
          throw new Error("unavailable notification box");
        }
      },
    },
  });
  const workspace = options("workspaces"), panel = options("panel-sidebar");
  const first = harness.manager.show(form, reverse ? panel : workspace);
  const pending = harness.manager.getActiveRequestIdentity();
  assert(
    pending && !harness.visible && !signal.aborted,
    "waiting for the actual editor",
  );
  const oldTimer = harness.clock.firstHandle();
  const second = harness.manager.show(form, reverse ? workspace : panel);
  assertEquals(
    harness.manager.getActiveRequestIdentity(),
    null,
    "no winner before publication",
  );
  assert(signal.aborted && !harness.visible, "pending startup canceled");
  assertEquals(requests, 1, "second command does not start an actor");
  assertEquals(await first, null, "first caller released");
  assertEquals(await second, null, "second caller released");
  assertEquals(
    notifications.sort().join(),
    "panel-sidebar,workspaces",
    "both conflict notifications attempted",
  );
  const retry = harness.manager.show(form, workspace);
  const current = harness.manager.getActiveRequestIdentity()!;
  assert(current && current.epoch > pending.epoch, "explicit retry admitted");
  gate.resolve(actor);
  harness.clock.runEvenIfCleared(oldTimer);
  await flushPromises();
  assertEquals(actor.sent.length, 1, "late startup and timer cannot publish");
  assert(
    !("editor" in (actor.sent[0].data as ModalShowRequest)),
    "actor receives no owner metadata",
  );
  actor.finish(current, "submit", { name: "retry" });
  assertEquals((await retry)?.name, "retry", "retry reaches its own caller");
  harness.manager.dispose();
}

const tests: TestCase[] = [
  ...[false, true].map((reverse) => ({
    name: "simultaneous editor claims conflict before publication, reverse=" +
      reverse,
    fn: () => testSimultaneousEditors(reverse),
  })),
  {
    name: "a closing document cannot strand an editor if a cleanup step throws",
    async fn() {
      const attempts: string[] = [];
      const fault = (step: string) => {
        attempts.push(step);
        throw new Error("window closing");
      };
      const h = createHarness(undefined, undefined, {
        removeKeydownListener: () => fault("listener"),
        setVisible: (visible) => {
          if (!visible) fault("overlay");
        },
        setSize: (value) => {
          if (value.width === 600) fault("size");
        },
        focusWindow: () => fault("focus"),
        notifyHidden: () => fault("notify"),
      });
      const results: Array<TFormResult | null> = [];
      const old = h.manager.show(form, size);
      old.then((value) => results.push(value));
      const id = h.manager.getActiveRequestIdentity()!;
      h.manager.dispose();
      h.manager.dispose();
      h.actor.finish(id, "submit", { accepted: 1 });
      await flushPromises();
      assertEquals(
        attempts.join(),
        "listener,overlay,size,focus,notify",
        "all steps attempted once",
      );
      assertEquals(h.clock.activeTimers, 0, "watchdog removed");
      assertEquals(
        h.actor.sent.filter((q) => q.name === "NRChromeModal:cancel").length,
        1,
        "actor cancelled",
      );
      assertEquals(
        JSON.stringify(results),
        "[null]",
        "only the terminal cancellation was delivered",
      );
    },
  },
  {
    name:
      "a synchronous overlay subscriber cannot resize or blur its replacement",
    async fn() {
      let replace = true;
      let next: Promise<TFormResult | null> | undefined;
      const writes: string[] = [];
      const h: ManagerHarness = createHarness(undefined, undefined, {
        setVisible(value) {
          if (!value && replace) {
            replace = false;
            next = h.manager.show(form, { ...size, width: 720 });
          }
        },
        setSize: (value) => {
          writes.push(String(value.width));
        },
        focusWindow: () => {
          writes.push("focus");
        },
        notifyHidden: () => {
          writes.push("notify");
        },
      });
      try {
        const prior = h.manager.show(form, size);
        h.manager.hide();
        assertEquals(await prior, null, "first request settled");
        assertEquals(writes.join(), "400,720", "no stale cleanup effects");
        const active = h.manager.getActiveRequestIdentity()!;
        assertEquals(active.epoch, 2, "replacement retained");
        h.actor.finish(active, "submit", { accepted: 2 });
        assertEquals((await next)?.accepted, 2, "new request completes");
        assertEquals(
          writes.join(),
          "400,720,600,focus,notify",
          "only the last close resets the overlay",
        );
      } finally {
        h.manager.dispose();
      }
    },
  },
  {
    name:
      "losing the document while replacing an editor closes the old overlay",
    async fn() {
      let shutdown = false;
      const h = createHarness(undefined, undefined, {
        getContainer() {
          if (shutdown) throw new Error("document no longer exists");
          return { focus() {} };
        },
      });
      try {
        const old = h.manager.show(form, size);
        assert(h.visible, "original overlay is visible");
        shutdown = true;
        const refused = h.manager.show(form, size);
        assertEquals(await old, null, "old form closed");
        assertEquals(await refused, null, "no new actor");
        assert(!h.visible && h.hiddenCount === 1, "overlay closed once");
        assertEquals(h.clock.activeTimers, 0, "no remaining work");
      } finally {
        h.manager.dispose();
      }
    },
  },
  {
    name:
      "disposing the owner during replacement cannot leave the old editor visible",
    async fn() {
      const actor = new FakeActor();
      const h: ManagerHarness = createHarness(actor, (signal) => {
        signal.addEventListener("abort", () => h.manager.dispose(), {
          once: true,
        });
        return actor;
      });
      const old = h.manager.show(form, size);
      const next = h.manager.show(form, size);
      assertEquals(await old, null, "original retired");
      assertEquals(await next, null, "new request refused");
      assertEquals(actor.shows.size, 1, "no delivery after disposal");
      assert(!h.visible && h.hiddenCount === 1, "old overlay withdrawn once");
      assertEquals(h.clock.activeTimers, 0, "no timer retained");
    },
  },
  {
    name:
      "retiring during a silent actor probe releases both deadlines immediately",
    async fn() {
      const h = createHarness();
      h.actor.pingMode = "silent";
      try {
        for (const reason of ["abort", "hide", "dispose"]) {
          const owner = new AbortController();
          const result = h.manager.show(form, {
            ...size,
            signal: owner.signal,
          });
          h.clock.runNext();
          assertEquals(
            h.clock.activeTimers,
            1,
            reason + " has a pending probe",
          );
          if (reason === "abort") owner.abort();
          if (reason === "hide") h.manager.hide();
          if (reason === "dispose") h.manager.dispose();
          assertEquals(
            h.clock.activeTimers,
            0,
            reason + " releases the ping timer",
          );
          assertEquals(await result, null, reason + " is terminal");
        }
      } finally {
        h.manager.dispose();
      }
    },
  },
  {
    name:
      "retirement during timer registration cannot send a late show or ping",
    async fn() {
      for (const stage of ["show", "lookup", "ping"]) {
        const actor = new FakeActor();
        const owner = new AbortController();
        const h: ManagerHarness = createHarness(
          actor,
          () => stage === "lookup" ? Promise.resolve(actor) : actor,
          {
            setTimer(callback, delay): number {
              const handle = h.clock.setTimer(callback, delay);
              if (stage !== "ping" || handle === 2) owner.abort();
              return handle;
            },
          },
        );
        try {
          const result = h.manager.show(form, {
            ...size,
            signal: owner.signal,
          });
          if (stage === "ping") h.clock.runNext();
          assertEquals(await result, null, stage + " cancelled");
          assertEquals(
            actor.shows.size,
            stage === "ping" ? 1 : 0,
            stage + " no late show",
          );
          assert(
            !actor.sent.some((q) => q.name === "NRChromeModal:ping"),
            stage + " no late ping",
          );
          assertEquals(h.clock.activeTimers, 0, stage + " no orphan timer");
          assert(
            !h.visible && !h.manager.getActiveRequestIdentity(),
            stage + " fully retired",
          );
        } finally {
          h.manager.dispose();
        }
      }
    },
  },
  {
    name: "clearing a startup timer cannot resize a reentrant replacement",
    async fn() {
      const actor = new FakeActor();
      const writes: (number | undefined)[] = [];
      let replacement: Promise<TFormResult | null> | undefined;
      let first = true;
      const h: ManagerHarness = createHarness(
        actor,
        () => first ? Promise.resolve(actor) : actor,
        {
          setSize(s) {
            writes.push(s.width);
          },
          clearTimer(handle) {
            h.clock.clearTimer(handle);
            if (first) {
              first = false;
              replacement = h.manager.show(form, { ...size, width: 700 });
            }
          },
        },
      );
      try {
        const old = h.manager.show(form, size);
        await flushPromises();
        assertEquals(await old, null, "lookup replaced");
        assertEquals(writes.join(), "700", "only the new size was applied");
        const active = h.manager.getActiveRequestIdentity();
        assert(
          active && active.epoch === 2 && actor.shows.size === 1,
          "one new editor",
        );
        actor.finish(active!, "submit", { accepted: 5 });
        assertEquals((await replacement)?.accepted, 5, "form remains usable");
        assertEquals(h.clock.activeTimers, 0, "no orphan registration");
      } finally {
        h.manager.dispose();
      }
    },
  },
  {
    name: "a retired caller cannot displace a live editor",
    async fn() {
      const h = createHarness();
      try {
        const current = h.manager.show(form, size);
        const active = h.manager.getActiveRequestIdentity()!;
        const owner = new AbortController();
        owner.abort();
        const options = { ...size, signal: owner.signal };
        const refused = h.manager.show(form, options);
        assertEquals(
          JSON.stringify(h.manager.getActiveRequestIdentity()),
          JSON.stringify(active),
          "original editor",
        );
        assertEquals(h.actor.shows.size, 1, "no second show");
        assertEquals(await refused, null, "refusal is terminal");
        const result = { accepted: 1 };
        h.actor.finish(active, "submit", result);
        assertEquals(
          await current,
          result,
          "original form still submits",
        );
      } finally {
        h.manager.dispose();
      }
    },
  },
  {
    name: "caller retirement cancels actor lookup and ignores its late reply",
    async fn() {
      const actor = new FakeActor();
      const lookup = Promise.withResolvers<ModalActorLike>();
      const owner = new AbortController();
      let interrupted = false;
      const h = createHarness(actor, (signal) => {
        signal.addEventListener("abort", () => {
          interrupted = true;
        });
        return lookup.promise;
      });
      try {
        const options = { ...size, signal: owner.signal };
        const shown = h.manager.show(form, options);
        assertEquals(h.clock.activeTimers, 1, "lookup watchdog installed");
        owner.abort();
        assert(interrupted, "cancel the actor lookup immediately");
        assertEquals(h.clock.activeTimers, 0, "lookup timer released");
        assertEquals(
          h.manager.getActiveRequestIdentity(),
          null,
          "no pending editor",
        );
        lookup.resolve(actor);
        assertEquals(await shown, null, "caller receives cancellation");
        await flushPromises();
        assertEquals(actor.sent.length, 0, "late actor receives nothing");
      } finally {
        h.manager.dispose();
      }
    },
  },
  {
    name:
      "caller retirement targets only the current form and releases its timer",
    async fn() {
      const h = createHarness();
      const first = new AbortController(), second = new AbortController();
      try {
        const a = { ...size, signal: first.signal };
        const b = { ...size, signal: second.signal };
        const previous = h.manager.show(form, a);
        const current = h.manager.show(form, b);
        const active = h.manager.getActiveRequestIdentity()!;
        first.abort();
        assertEquals(await previous, null, "replaced caller stopped");
        assertEquals(
          JSON.stringify(h.manager.getActiveRequestIdentity()),
          JSON.stringify(active),
          "replacement stays current",
        );
        assert(h.visible, "replacement still visible");
        second.abort();
        assert(!h.visible, "editor withdrawn synchronously");
        assertEquals(h.clock.activeTimers, 0, "watchdog released");
        assertEquals(
          JSON.stringify(h.actor.sent.at(-1)),
          JSON.stringify({
            name: "NRChromeModal:cancel",
            data: { ...active, reason: "remove" },
          }),
          "targeted actor cancellation",
        );
        h.actor.finish(active, "submit", { stale: 1 });
        assertEquals(await current, null, "late submit cannot commit");
        assertEquals(h.hiddenCount, 1, "single terminal release");
      } finally {
        h.manager.dispose();
      }
    },
  },
  {
    name: "a queued startup deadline cannot hide an active form",
    async fn() {
      const actor = new FakeActor();
      const h = createHarness(actor, () => Promise.resolve(actor));
      try {
        const result = h.manager.show(form, size);
        const handle = h.clock.firstHandle();
        await flushPromises();
        const active = h.manager.getActiveRequestIdentity();
        assert(active !== null && h.visible, "ready form");
        h.clock.runEvenIfCleared(handle);
        assertEquals(
          h.manager.getActiveRequestIdentity()?.epoch,
          active!.epoch,
          "start already complete",
        );
        actor.finish(active!, "submit", { accepted: 3 });
        assertEquals((await result)?.accepted, 3, "late timeout ignored");
      } finally {
        h.manager.dispose();
      }
    },
  },
  {
    name:
      "abort handlers opening a third request supersede an interrupted replacement",
    async fn() {
      const actor = new FakeActor();
      let latest: Promise<TFormResult | null> | undefined;
      let first = true;
      const h = createHarness(actor, (signal) => {
        if (!first) return actor;
        first = false;
        signal.addEventListener("abort", () => {
          latest = h.manager.show(form, size);
        }, { once: true });
        return new Promise<null>(() => {});
      });
      try {
        const a = h.manager.show(form, size);
        const b = h.manager.show(form, size);
        const active = h.manager.getActiveRequestIdentity();
        assertEquals(
          actor.shows.size,
          1,
          "only the newest request may deliver",
        );
        assertEquals(active?.epoch, 3, "newest request owns the dialog");
        actor.finish(active!, "submit", { accepted: 4 });
        assertEquals(await a, null, "cancelled startup");
        assertEquals(await b, null, "cancelled replacement");
        assertEquals((await latest)?.accepted, 4, "last request completes");
        assertEquals(h.hiddenCount, 1, "single close");
      } finally {
        h.manager.dispose();
      }
    },
  },
  {
    name: "request is registered before actor continuation",
    fn: testRegistersBeforeActorContinuation,
  },
  {
    name: "rapid replacement ignores stale completion",
    fn: testRapidReplacementIgnoresStaleCompletion,
  },
  {
    name: "Escape and programmatic hide are targeted",
    fn: testEscapeAndProgrammaticHideAreTargeted,
  },
  {
    name: "backdrop is matching cancellation",
    fn: testBackdropIsMatchingCancellation,
  },
  {
    name: "dead silent and actor errors settle once",
    fn: testDeadSilentAndActorErrorsSettleOnce,
  },
  {
    name: "a delayed actor belongs only to the still-active dialog request",
    async fn() {
      const a = Promise.withResolvers<ModalActorLike | null>();
      const b = Promise.withResolvers<ModalActorLike | null>();
      const signals: AbortSignal[] = [];
      const h = createHarness(new FakeActor(), (signal) => {
        signals.push(signal);
        return signals.length === 1 ? a.promise : b.promise;
      });
      try {
        const first = h.manager.show(form, size);
        assert(
          h.manager.getActiveRequestIdentity() !== null,
          "identity before startup",
        );
        assertEquals(h.visible, false, "no empty overlay");
        const next = h.manager.show(form, size);
        const current = h.manager.getActiveRequestIdentity();
        assert(current !== null, "replacement has an identity");
        assertEquals(await first, null, "pending replacement cancelled");
        assert(
          signals[0]?.aborted && !signals[1]?.aborted,
          "only old startup aborted",
        );
        a.resolve(h.actor);
        await flushPromises();
        assertEquals(
          h.actor.sent.length,
          0,
          "no stale form or cancellation reached the new actor",
        );
        b.resolve(h.actor);
        await flushPromises();
        assertEquals(
          h.actor.sent.length,
          1,
          "current form delivered exactly once",
        );
        assertEquals(h.visible, true, "current overlay ready");
        h.actor.finish(current!, "submit", { accepted: 1 });
        assertEquals((await next)?.accepted, 1, "new response preserved");
        assertEquals(h.hiddenCount, 1, "hidden exactly once");
      } finally {
        h.manager.dispose();
      }
    },
  },
  {
    name:
      "timeout, Escape and owner disposal interrupt actor startup without delivery",
    async fn() {
      for (const reason of ["timeout", "escape", "dispose"]) {
        const opening = Promise.withResolvers<ModalActorLike | null>();
        const signals: AbortSignal[] = [];
        const h = createHarness(new FakeActor(), (signal) => {
          signals.push(signal);
          return opening.promise;
        });
        const result = h.manager.show(form, size);
        assertEquals(h.visible, false, "no form before readiness");
        if (reason === "timeout") h.clock.runNext();
        else if (reason === "escape") {
          h.keydown?.(new KeyboardEvent("keydown", { key: "Escape" }));
        } else h.manager.dispose();
        assert(signals[0]?.aborted, reason + " cancels startup");
        assertEquals(await result, null, reason + " returns null");
        opening.resolve(h.actor);
        await flushPromises();
        assertEquals(
          h.actor.sent.length,
          0,
          reason + " rejects late readiness",
        );
        assertEquals(h.hiddenCount, 1, reason + " hides once");
        h.manager.dispose();
      }
    },
  },
  {
    name:
      "a reentrant dialog command during actor lookup supersedes the old request",
    async fn() {
      const actor = new FakeActor();
      let replacement: Promise<TFormResult | null> | undefined;
      let nested = false;
      const h = createHarness(actor, () => {
        if (!nested) {
          nested = true;
          replacement = h.manager.show(form, size);
        }
        return actor;
      });
      const first = h.manager.show(form, size);
      try {
        const active = h.manager.getActiveRequestIdentity();
        assertEquals(
          active?.epoch,
          2,
          "old actor lookup cannot replace the current owner",
        );
        assertEquals(actor.shows.size, 1, "never send the superseded form");
        actor.finish(active!, "submit", { accepted: 2 });
        assertEquals(await first, null, "old request settled");
        assertEquals((await replacement)?.accepted, 2, "new request resolved");
      } finally {
        h.manager.dispose();
      }
    },
  },
];

export async function runAllTests(): Promise<void> {
  await runTests("modalRequestLifecycle.test.ts", tests);
}
