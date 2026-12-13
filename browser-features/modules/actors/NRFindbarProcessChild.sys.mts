// SPDX-License-Identifier: MPL-2.0

import { FINDBAR_PLACEMENT_DEFINITION as catalog } from "../../packages/findbar-placement/catalog.ts";

const dedicatedType = /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/;

function admitted() {
  return (import.meta.env.MODE === "dev" || import.meta.env.MODE === "test") &&
    dedicatedType.test(Services.appinfo.remoteType);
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
  throw new Error("invalid Findbar context");
}

// The pinned Findbar hooks are synchronous. Construct both broker callbacks in
// the null-principal compartment. Only primitive strings cross this boundary.
const activate = `context => {
  const feature = globalThis.__floorpM0;
  for (const hook of ["activate", "attachWindow", "health", "deactivate"]) {
    if (typeof feature?.[hook] !== "function") throw Error("invalid Findbar ABI");
  }
  let request;
  feature.activate(context, json => {
    if (request !== undefined || typeof json !== "string" || json.length > 256)
      throw Error("invalid Findbar registration");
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
    throw new Error("Findbar health failed");
  }
  return version;
}

// One child per generation. The parent owns publication, revocation and the
// deadline. There are no page listeners, parent calls or source-bearing messages.
export class NRFindbarProcessChild extends JSProcessActorChild {
  #started = false;
  #retired = false;
  #active: {
    sandbox: Sandbox;
    epoch: string;
    generation: number;
    version: string;
  } | null = null;

  async receiveMessage({ name, data }: ReceiveMessageArgument) {
    if (!admitted()) throw new Error("Findbar process unavailable");
    if (name === "Stop" && data == null) {
      this.#retire(true);
      return true;
    }
    if (this.#retired) throw new Error("retired Findbar process");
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
        throw new Error("stale Findbar window");
      }
      Cu.evalInSandbox(attach, active.sandbox)(JSON.stringify(context));
      return true;
    }
    throw new Error("invalid Findbar operation");
  }

  async #start(data: unknown) {
    if (
      !data || typeof data !== "object" || Object.keys(data).length !== 3 ||
      !("version" in data) ||
      (data.version !== "v1" && data.version !== "v2") ||
      !("digest" in data) || !("context" in data)
    ) throw new Error("invalid Findbar start");
    const context = parseContext(data.context, false);
    const { version } = data;
    const fixture = catalog.fixtures[version];
    const { compatibility, digest, source } = fixture;
    if (
      catalog.featureId !== "findbar-placement" ||
      fixture.version !== version ||
      data.digest !== digest || compatibility.hostSchema !== 2 ||
      compatibility.hostBuildId !== "m0-schema-2" ||
      !compatibility.runtimeBuildIds.includes(Services.appinfo.appBuildID) ||
      compatibility.capabilities.length !== 1 ||
      compatibility.capabilities[0] !== catalog.featureId
    ) throw new Error("incompatible Findbar fixture");
    const bytes = new TextEncoder().encode(source).slice();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (hash.toHex() !== digest || this.#retired || !admitted()) {
      throw new Error("Findbar activation rejected");
    }

    const principal = Services.scriptSecurityManager.createNullPrincipal({});
    const sandbox = Cu.Sandbox(principal, {
      freshCompartment: true,
      wantComponents: false,
      sandboxName: "floorp-findbar",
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
      ) throw new Error("unexpected Findbar globals");
      Cu.evalInSandbox(
        source,
        sandbox,
        "latest",
        "floorp-findbar:" + digest,
        1,
      );
      const request: unknown = Cu.evalInSandbox(activate, sandbox)(
        JSON.stringify(context),
      );
      if (typeof request !== "string") {
        throw new Error("missing Findbar registration");
      }
      const health = checkHealth(sandbox, version);
      const { processID: pid, remoteType } = Services.appinfo;
      this.#active = { ...context, sandbox, version };
      return { pid, remoteType, digest, request, health };
    } catch {
      Cu.nukeSandbox(sandbox);
      throw new Error("Findbar activation failed");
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
