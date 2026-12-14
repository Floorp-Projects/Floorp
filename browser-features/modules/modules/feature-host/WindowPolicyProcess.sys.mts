// SPDX-License-Identifier: MPL-2.0

import type { M0Lifecycle } from "./M0ModuleHost.sys.mts";
import { rejectRequest } from "./BrokerRequest.ts";

const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);
const ACTOR = "NRWindowPolicyProcess";
const SHUTDOWN = "ipc:content-shutdown";
const RUNTIME = "nora.startup.mode";
const MENU_OPT_IN = "nora.dev.hub_panel_menu_process";
const HEARTBEAT_MS = 1000;
const RESPONSE_MS = 1500;
const coreClock = ChromeUtils as typeof ChromeUtils & { now(): number };
let registered = false;

function register() {
  if (registered) return;
  ChromeUtils.registerProcessActor(ACTOR, {
    remoteTypes: ["webIsolated"],
    safeForUntrustedWebProcess: true,
    child: {
      esModuleURI:
        "resource://noraneko/actors/NRWindowPolicyProcessChild.sys.mjs",
    },
  });
  registered = true;
}

async function within<T>(
  operation: Promise<T> | (() => Promise<T>),
  ms: number,
  cleanupErrors?: unknown[],
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Window policy process deadline")),
        ms,
      );
    });
    // Arm the response deadline before submitting a new health query.
    // Stop and exit operations already in flight must still be observed.
    if (typeof operation === "function" && timer === undefined) {
      return await timeout;
    }
    const work = typeof operation === "function" ? operation() : operation;
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined && cleanupErrors) {
      try {
        clearTimeout(timer);
      } catch (error) {
        cleanupErrors.push(error);
      }
    } else if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

const origins = Object.freeze({
  "findbar-placement": "fh-",
  "back-button-visibility": "fh-back-",
  "forward-button-visibility": "fh-forward-",
  "multirow-newtab-placement": "fh-multirow-",
  "tab-strip-wheel-guard": "fh-wheel-",
  "hub-panel-menu": "fh-menu-",
});

// Trial budget for the six built-ins and concurrent QA hosts. Count
// outstanding Gecko allocations as well as acquired keep-alives. Stopping
// never requires another slot, even if an allocation cannot be cancelled.
const PROCESS_LIMIT = 12;
let reservedProcesses = 0;
// Attach is parent-initiated IPC, separate from the trial broker budget.
// A retired generation can still have sends outstanding after releasing
// its keep-alive. Stop and Health never need an attachment slot.
const ATTACH_LIMIT = 128;
let pendingAttachments = 0;

// The child accepts at most 512 UTF-16 code units of context. Bound the
// structured clone on the sending side too, before reserving any slots.
// Pinned versions are short labels and SHA-256 is 64 hex characters.
function limitField(value: unknown, units: number) {
  if (typeof value !== "string") {
    rejectRequest("INVALID_ARGUMENT", "Window policy message limit");
  }
  if (value.length > units) {
    rejectRequest("QUOTA_EXCEEDED", "Window policy message limit");
  }
}

// One headless process per generation. Only the pinned, built-in
// policies can use it. No source, browser objects or tab data cross IPC.
export class WindowPolicyProcess implements M0Lifecycle {
  readonly #origin: string;
  readonly #remoteType: string;
  readonly #isMenu: boolean;
  #reserved = false;
  #keep?: nsIContentParentKeepAlive;
  #actor?: JSProcessActorParent;
  #identity?: { proc: nsIDOMProcessParent; pid: number; childID: number };
  #retired = false;
  #unavailable = false;
  #activationStep:
    | "process-limit"
    | "process-allocation"
    | "process-identity"
    | "process-reply"
    | "registration"
    | null = null;
  #watchedChild?: number;
  #pendingAttachments = 0;
  readonly #watchedPrefs: string[] = [];
  #timer?: ReturnType<typeof setTimeout>;
  readonly #exit = Promise.withResolvers<void>();

  // This describes the step being attempted, never the exception content.
  get activationStepForTests() {
    return this.#activationStep;
  }

  constructor(
    featureId: keyof typeof origins,
    readonly version: string,
    readonly digest: string,
    readonly onFailure: () => void,
  ) {
    if (typeof featureId !== "string" || !Object.hasOwn(origins, featureId)) {
      throw new Error("unsupported process policy");
    }
    const prefix = origins[featureId];
    this.#isMenu = featureId === "hub-panel-menu";
    this.#origin = "https://" + prefix +
      Services.uuid.generateUUID().toString().slice(1, -1) + ".invalid";
    this.#remoteType = "webIsolated=" + this.#origin;
  }

  // Keep a captured process object and child ID. A PID by itself cannot
  // establish ownership, especially after an asynchronous inspection.
  async #dedicated() {
    const id = this.#identity;
    if (!id) return false;
    const { pid, proc, childID } = id;
    const info = await ChromeUtils.requestProcInfo();
    const row = info.children?.find((p) => p.pid === pid);
    const matches = ChromeUtils.getAllDOMProcesses().filter((p) =>
      p.remoteType === this.#remoteType || p.osPid === pid ||
      p.childID === childID
    );
    return row?.type === "webIsolated" && row.origin === this.#origin &&
      row.childID === childID && row.windows?.length === 0 &&
      this.#keep?.domProcess === proc && proc.canSend &&
      proc.osPid === pid && proc.childID === childID &&
      proc.remoteType === this.#remoteType && matches.length === 1 &&
      matches[0] === proc;
  }

  #shutdown = (subject: nsISupports | null) => {
    const bag = subject?.QueryInterface?.(
      Components.interfaces.nsIPropertyBag2,
    );
    if (
      !this.#watchedChild || !bag || bag.get("childID") !== this.#watchedChild
    ) return;
    this.#exit.resolve();
    // Gecko may never settle a query once the target process is gone.
    this.#releaseAttachments(this.#pendingAttachments);
    this.#fail();
  };

  #fail() {
    if (this.#retired || this.#unavailable) return;
    this.#unavailable = true;
    this.onFailure();
  }

  // An intervening denial retires this generation even when the pref is
  // restored before an outstanding allocation or actor reply settles.
  #policyChanged = () => {
    if (this.#retired || this.#unavailable) return;
    try {
      const mode = Services.prefs.getStringPref(RUNTIME, "");
      if (
        (mode === "dev" || mode === "test") &&
        (!this.#isMenu || Services.prefs.getBoolPref(MENU_OPT_IN, false))
      ) return;
    } catch {
      // A policy that can no longer be read cannot authorize this child.
    }
    this.#fail();
  };

  #stopWatching() {
    const errors: unknown[] = [];
    for (const name of this.#watchedPrefs.splice(0)) {
      try {
        Services.prefs.removeObserver(name, this.#policyChanged);
      } catch (error) {
        errors.push(error);
      }
    }
    this.#stopWatchingChildIfIdle();
    if (errors.length) {
      throw new AggregateError(errors, "Policy cleanup failed");
    }
  }

  #stopWatchingChildIfIdle() {
    if (this.#watchedChild && !this.#pendingAttachments) {
      Services.obs.removeObserver(this.#shutdown, SHUTDOWN);
      this.#watchedChild = undefined;
    }
  }

  // Keep the actor during Start so Stop can always reach it. It cannot
  // serve windows until both the child reply and Core registration pass.
  #readyActor() {
    if (
      this.#activationStep !== null || this.#retired || this.#unavailable ||
      !this.#identity?.proc.canSend
    ) return;
    return this.#actor;
  }

  #monitor() {
    if (this.#retired || this.#unavailable) return;
    this.#timer = setTimeout(async () => {
      this.#timer = undefined;
      try {
        const actor = this.#readyActor();
        // An IPC reply can run before an overdue timer. Account for the
        // synchronous send as well as time awaiting the child's response.
        const end = coreClock.now() + RESPONSE_MS;
        if (
          !actor ||
          await within(() => actor.sendQuery("Health"), RESPONSE_MS) !==
            this.version ||
          !(coreClock.now() < end) ||
          this.#readyActor() !== actor
        ) {
          this.#fail();
          return;
        }
        this.#monitor();
      } catch {
        this.#fail();
      }
    }, HEARTBEAT_MS);
  }

  async activate(context: string, request: (message: string) => string) {
    if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") {
      throw new Error("Window policy process unavailable in this build");
    }
    const mode = Services.prefs.getStringPref(RUNTIME, "");
    if (
      (mode !== "dev" && mode !== "test") || this.#retired || this.#reserved ||
      this.#unavailable
    ) {
      throw new Error("invalid window policy generation");
    }
    if (
      this.#isMenu &&
      !Services.prefs.getBoolPref(MENU_OPT_IN, false)
    ) throw new Error("AppMenu process requires opt-in");
    const { version, digest } = this;
    limitField(context, 512);
    limitField(version, 64);
    limitField(digest, 64);
    if (reservedProcesses >= PROCESS_LIMIT) {
      this.#activationStep = "process-limit";
      rejectRequest("QUOTA_EXCEEDED", "Window policy process limit");
    }
    this.#activationStep = "process-allocation";
    register();
    // Gecko may assign its unused preallocated child. Snapshot the old
    // type now, since the same DOMProcess changes type during allocation.
    const before = new Map(
      ChromeUtils.getAllDOMProcesses().map((proc) =>
        [
          proc.osPid,
          {
            proc,
            childID: proc.childID,
            unused: proc.remoteType === "prealloc" && proc.canSend,
          },
        ] as const
      ),
    );
    this.#reserved = true;
    reservedProcesses++;
    let keep: nsIContentParentKeepAlive;
    try {
      for (const pref of this.#isMenu ? [RUNTIME, MENU_OPT_IN] : [RUNTIME]) {
        this.#watchedPrefs.push(pref);
        Services.prefs.addObserver(pref, this.#policyChanged);
      }
      keep = await ChromeUtils.ensureHeadlessContentProcess(this.#remoteType);
    } catch (error) {
      this.#reserved = false;
      reservedProcesses--;
      this.#stopWatching();
      throw error;
    }
    // start() can time out or be revoked while Gecko allocates the process.
    if (this.#retired || this.#unavailable) {
      this.#release(keep);
      throw new Error("retired window policy generation");
    }
    this.#keep = keep;
    this.#activationStep = "process-identity";
    const proc = keep.domProcess;
    const { osPid: pid, childID } = proc;
    const prior = before.get(pid);
    if (
      pid <= 0 || childID <= 0 || pid === Services.appinfo.processID ||
      (prior && (!prior.unused || prior.proc !== proc ||
        prior.childID !== childID)) ||
      !proc.canSend || proc.remoteType !== this.#remoteType
    ) {
      throw new Error("Window policy process not dedicated");
    }
    this.#identity = { proc, pid, childID };
    Services.obs.addObserver(this.#shutdown, SHUTDOWN);
    this.#watchedChild = childID;
    if (!await this.#dedicated() || this.#retired || this.#unavailable) {
      throw new Error("Window policy process unavailable");
    }
    this.#activationStep = "process-reply";
    const actor = this.#actor = proc.getActor(ACTOR);
    const reply: unknown = await actor.sendQuery("Start", {
      context,
      version,
      digest,
    });
    if (
      !reply || typeof reply !== "object" || Object.keys(reply).length !== 5 ||
      !("pid" in reply) || reply.pid !== pid ||
      !("remoteType" in reply) || reply.remoteType !== this.#remoteType ||
      !("digest" in reply) || reply.digest !== this.digest ||
      !("health" in reply) || reply.health !== this.version ||
      !("request" in reply) || typeof reply.request !== "string" ||
      reply.request.length > 256 || this.#retired || this.#unavailable ||
      !proc.canSend || this.#actor !== actor
    ) throw new Error("Window policy process reply rejected");
    this.#activationStep = "registration";
    request(reply.request);
    // The broker can synchronously revoke this generation.
    if (
      this.#retired || this.#unavailable || !proc.canSend ||
      this.#actor !== actor
    ) throw new Error("Window policy process unavailable");
    this.#activationStep = null;
    this.#monitor();
  }

  health() {
    if (!this.#readyActor()) {
      throw new Error("Window policy process unavailable");
    }
    return this.version;
  }

  async attachWindow(context: string) {
    const actor = this.#readyActor();
    if (!actor) {
      throw new Error("window policy attachment rejected");
    }
    limitField(context, 512);
    if (this.#pendingAttachments >= ATTACH_LIMIT) {
      rejectRequest("RATE_LIMITED", "Window policy attachment limit");
    }
    if (pendingAttachments >= PROCESS_LIMIT * ATTACH_LIMIT) {
      rejectRequest("RATE_LIMITED", "Core attachment limit");
    }
    this.#pendingAttachments++;
    pendingAttachments++;
    try {
      if (
        await actor.sendQuery("Attach", context) !== true ||
        this.#readyActor() !== actor
      ) throw new Error("window policy attachment rejected");
    } finally {
      this.#releaseAttachments(1);
    }
  }

  #releaseAttachments(count: number) {
    // No new sends after shutdown. A late reply cannot refund twice.
    if (!this.#pendingAttachments) return;
    this.#pendingAttachments -= count;
    pendingAttachments -= count;
    if (!this.#identity) this.#stopWatchingChildIfIdle();
  }

  #release(keep: nsIContentParentKeepAlive) {
    // If Gecko cannot confirm release, do not admit another process on
    // the strength of an unproven cleanup.
    keep.invalidateKeepAlive();
    this.#reserved = false;
    reservedProcesses--;
  }

  async #stopActor(actor: JSProcessActorParent, cleanupErrors: unknown[]) {
    const id = this.#identity;
    if (!id?.proc.canSend) return;
    try {
      // Cancellation of the deadline is independent of the child's reply.
      // Report that error to deactivate without escalating a confirmed Stop.
      if (await within(actor.sendQuery("Stop"), 300, cleanupErrors) === true) {
        return;
      }
    } catch {
      if (!id.proc.canSend) return;
    }
    if (!await within(this.#dedicated(), 500) || !id.proc.canSend) {
      throw new Error("Window policy process ownership unproven");
    }
    const classes = Components.classes as typeof Components.classes & {
      "@mozilla.org/processtools-service;1": {
        getService(
          id: typeof Components.interfaces.nsIProcessToolsService,
        ): nsIProcessToolsService;
      };
    };
    const tools = classes["@mozilla.org/processtools-service;1"]
      .getService(Components.interfaces.nsIProcessToolsService);
    tools.kill(id.pid);
    await within(this.#exit.promise, 900);
  }

  async deactivate() {
    if (this.#retired) return;
    this.#retired = true;
    const actor = this.#actor;
    this.#actor = undefined;
    const timer = this.#timer;
    this.#timer = undefined;
    // A late heartbeat is already fenced. Even if its cancellation fails,
    // still stop the child and attempt each independent release exactly once.
    const errors: unknown[] = [];
    try {
      if (timer !== undefined) clearTimeout(timer);
    } catch (error) {
      errors.push(error);
    }
    try {
      if (actor) await this.#stopActor(actor, errors);
    } catch (error) {
      errors.push(error);
    }
    try {
      this.#stopWatching();
    } catch (error) {
      errors.push(error);
    }
    this.#identity = undefined;
    const keep = this.#keep;
    this.#keep = undefined;
    try {
      if (keep) this.#release(keep);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) {
      throw new AggregateError(errors, "Policy cleanup failed");
    }
  }
}
