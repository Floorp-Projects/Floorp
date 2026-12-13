// SPDX-License-Identifier: MPL-2.0

import { FINDBAR_PLACEMENT_DEFINITION as findbar } from "../../packages/findbar-placement/catalog.ts";
import { BACK_BUTTON_VISIBILITY_DEFINITION as back } from "../../packages/back-button-visibility/catalog.ts";

import { TAB_STRIP_WHEEL_GUARD_DEFINITION as wheel } from "../../packages/tab-strip-wheel-guard/catalog.ts";
import { FORWARD_BUTTON_VISIBILITY_DEFINITION as forward } from "../../packages/forward-button-visibility/catalog.ts";
import { MULTIROW_NEWTAB_DEFINITION as multirow } from "../../packages/multirow-newtab-placement/catalog.ts";
import { HUB_PANEL_MENU_DEFINITION as menu } from "../../packages/hub-panel-menu/catalog.ts";

// Bind the catalog to the assigned remote type, never to a Feature claim
// or payload provided over IPC. A mismatched digest cannot select a peer.
function assignedCatalog() {
  if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") return;
  const type = Services.appinfo.remoteType;
  if (
    /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(type) &&
    findbar.featureId === "findbar-placement"
  ) return findbar;
  if (
    /^webIsolated=https:\/\/fh-back-[a-f0-9-]{36}\.invalid$/.test(type) &&
    back.featureId === "back-button-visibility"
  ) return back;
  if (
    /^webIsolated=https:\/\/fh-wheel-[a-f0-9-]{36}\.invalid$/.test(type) &&
    wheel.featureId === "tab-strip-wheel-guard"
  ) return wheel;
  if (
    /^webIsolated=https:\/\/fh-forward-[a-f0-9-]{36}\.invalid$/.test(type) &&
    forward.featureId === "forward-button-visibility"
  ) return forward;
  if (
    /^webIsolated=https:\/\/fh-multirow-[a-f0-9-]{36}\.invalid$/.test(type) &&
    multirow.featureId === "multirow-newtab-placement"
  ) return multirow;
  if (
    /^webIsolated=https:\/\/fh-menu-[a-f0-9-]{36}\.invalid$/.test(type) &&
    menu.featureId === "hub-panel-menu"
  ) return menu;
}

function opaque(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.:{}-]{1,128}$/.test(value);
}

function parseContext(json: unknown, window: boolean) {
  if (typeof json === "string" && json.length <= 512) {
    const value: unknown = JSON.parse(json);
    if (
      value && typeof value === "object" &&
      Object.keys(value).length === (window ? 3 : 2) &&
      "epoch" in value && opaque(value.epoch) &&
      "generation" in value && typeof value.generation === "number" &&
      Number.isSafeInteger(value.generation) && value.generation > 0 &&
      (!window || ("windowId" in value && opaque(value.windowId)))
    ) {
      const { epoch, generation } = value;
      return window && "windowId" in value
        ? { epoch, generation, windowId: value.windowId }
        : { epoch, generation };
    }
  }
  throw new Error("invalid policy context");
}

// The pinned policy hooks are synchronous. Construct both broker callbacks in
// the null-principal compartment. Only primitive strings cross this boundary.
const activate = `context => {
  const feature = globalThis.__floorpM0;
  for (const hook of ["activate", "attachWindow", "health", "deactivate"]) {
    if (typeof feature?.[hook] !== "function") throw Error("invalid policy ABI");
  }
  let request;
  feature.activate(context, json => {
    if (request !== undefined || typeof json !== "string" || json.length > 256)
      throw Error("invalid policy registration");
    request = json;
    return JSON.stringify({ok: true});
  });
  return request;
}`;
const attach = `context => {
  __floorpM0.attachWindow(context, () => { throw Error("unexpected request"); });
}`;

function checkHealth(sandbox: Sandbox, version: string) {
  if (Cu.evalInSandbox("__floorpM0.health()", sandbox) !== version) {
    throw new Error("policy health failed");
  }
  return version;
}

// One child per generation. The parent owns publication, revocation and the
// deadline. There are no page listeners, parent calls or source-bearing messages.
export class NRWindowPolicyProcessChild extends JSProcessActorChild {
  #started = false;
  #retired = false;
  #active: {
    sandbox: Sandbox;
    epoch: string;
    generation: number;
    version: string;
  } | null = null;

  async receiveMessage({ name, data }: ReceiveMessageArgument) {
    if (!assignedCatalog()) throw new Error("policy process unavailable");
    if (name === "Stop" && data == null) {
      this.#retire(true);
      return true;
    }
    if (this.#retired) throw new Error("retired policy process");
    if (name === "Start" && !this.#started) {
      this.#started = true;
      return await this.#start(data);
    }
    const active = this.#active;
    if (active && name === "Health" && data == null) {
      return checkHealth(active.sandbox, active.version);
    }
    if (active && name === "Attach") {
      const context = parseContext(data, true);
      if (
        active.epoch !== context.epoch ||
        active.generation !== context.generation
      ) {
        throw new Error("stale policy window");
      }
      Cu.evalInSandbox(attach, active.sandbox)(JSON.stringify(context));
      return true;
    }
    throw new Error("invalid policy operation");
  }

  async #start(data: unknown) {
    if (
      !data || typeof data !== "object" || Object.keys(data).length !== 3 ||
      !("version" in data) || typeof data.version !== "string" ||
      !("digest" in data) || !("context" in data)
    ) throw new Error("invalid policy start");
    const context = parseContext(data.context, false);
    const { version } = data;
    const catalog = assignedCatalog();
    if (!catalog) throw new Error("unassigned policy");
    const fixture = catalog.featureId === "hub-panel-menu"
      ? (version === "hub-menu-v1" || version === "hub-menu-v2" ||
          version === "hub-menu-broken")
        ? catalog.fixtures[version]
        : null
      : (version === "v1" || version === "v2")
      ? catalog.fixtures[version]
      : null;
    if (!fixture) throw new Error("invalid policy start");
    const capability = catalog.featureId === "hub-panel-menu"
      ? "app-menu"
      : catalog.featureId;
    const { compatibility, digest, source } = fixture;
    if (
      fixture.version !== version ||
      data.digest !== digest || compatibility.hostSchema !== 2 ||
      compatibility.hostBuildId !== "m0-schema-2" ||
      !compatibility.runtimeBuildIds.includes(Services.appinfo.appBuildID) ||
      compatibility.capabilities.length !== 1 ||
      compatibility.capabilities[0] !== capability
    ) throw new Error("incompatible policy fixture");
    const bytes = new TextEncoder().encode(source).slice();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (
      hash.toHex() !== digest || this.#retired || catalog !== assignedCatalog()
    ) {
      throw new Error("policy activation rejected");
    }

    const principal = Services.scriptSecurityManager.createNullPrincipal({});
    const sandbox = Cu.Sandbox(principal, {
      freshCompartment: true,
      wantComponents: false,
      sandboxName: "floorp-" + catalog.featureId,
    });
    try {
      if (
        !principal.isNullPrincipal ||
        !Cu.evalInSandbox(
          `[typeof ChromeUtils, typeof Services, typeof Components,
          typeof Cu, typeof IOUtils, typeof window, typeof document, typeof fetch,
          typeof XMLHttpRequest].every(type => type === "undefined")`,
          sandbox,
        )
      ) throw new Error("unexpected policy globals");
      Cu.evalInSandbox(
        source,
        sandbox,
        "latest",
        "floorp-" + catalog.featureId + ":" + digest,
        1,
      );
      const request: unknown = Cu.evalInSandbox(activate, sandbox)(
        JSON.stringify(context),
      );
      if (typeof request !== "string") {
        throw new Error("missing policy registration");
      }
      const health = checkHealth(sandbox, version);
      const { processID: pid, remoteType } = Services.appinfo;
      this.#active = { ...context, sandbox, version };
      return { pid, remoteType, digest, request, health };
    } catch {
      Cu.nukeSandbox(sandbox);
      throw new Error("policy activation failed");
    }
  }

  #retire(cooperate: boolean) {
    this.#retired = true;
    const active = this.#active;
    this.#active = null;
    if (!active) return;
    try {
      if (cooperate) {
        Cu.evalInSandbox('__floorpM0.deactivate("stop")', active.sandbox);
      }
    } catch {
      // Cooperative shutdown is optional. Always destroy the compartment.
    } finally {
      Cu.nukeSandbox(active.sandbox);
    }
  }

  didDestroy() {
    this.#retire(false);
  }
}
