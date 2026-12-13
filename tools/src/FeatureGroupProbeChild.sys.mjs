// SPDX-License-Identifier: MPL-2.0
/// <reference types="jsr:@types/gecko" />

// Only the test profile registers this actor. The process type selects the
// fixed v1 fixtures. No code, URI or policy is accepted from a message.
/** @typedef {import("../../browser-features/modules/modules/feature-host/FeatureHostTypes.ts").PinnedFixture<"v1">} Fixture */
/** @typedef {{featureId: keyof typeof pinned, fixtures: {v1: Fixture}}} Catalog */
const base = "resource://noraneko/modules/feature-host/";
/** @type {{ FINDBAR_PLACEMENT_DEFINITION: Catalog }} */
const { FINDBAR_PLACEMENT_DEFINITION: findbar } = ChromeUtils.importESModule(
  base + "FindbarPlacement.sys.mjs",
);
/** @type {{ BACK_BUTTON_VISIBILITY_DEFINITION: Catalog }} */
const { BACK_BUTTON_VISIBILITY_DEFINITION: back } = ChromeUtils.importESModule(
  base + "BackButtonVisibility.sys.mjs",
);
const pinned = {
  "findbar-placement":
    "f542ff80d495453f68309af8bff77508737468dbb982ab91e5d300d3f99de655",
  "back-button-visibility":
    "7d3e7042898888a070808b7f17e609150e301afb7451dbc8830c8b47baa02846",
};

/** @param {Catalog} catalog */
async function verify(catalog) {
  const fixture = catalog.fixtures.v1;
  const bytes = new TextEncoder().encode(fixture.source).slice();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const { compatibility, digest } = fixture;
  if (
    hash.toHex() !== digest || digest !== pinned[catalog.featureId] ||
    fixture.version !== "v1" || compatibility.hostSchema !== 2 ||
    compatibility.hostBuildId !== "m0-schema-2" ||
    !compatibility.runtimeBuildIds.includes(Services.appinfo.appBuildID) ||
    compatibility.capabilities.length !== 1 ||
    compatibility.capabilities[0] !== catalog.featureId
  ) {
    throw new Error("only pinned v1 fixtures are eligible");
  }
  return fixture.source;
}

export class FeatureGroupProbeChild extends JSProcessActorChild {
  /** @type {Sandbox[]} */
  #sandboxes = [];
  #started = false;
  #retired = false;

  /** @param {ReceiveMessageArgument} message */
  async receiveMessage({ name, data }) {
    const kind =
      /^webIsolated=https:\/\/fh-group-(shared|find|back)-[a-f0-9-]{36}\.invalid$/
        .exec(
          Services.appinfo.remoteType,
        )?.[1];
    if (!kind || data != null || this.#retired) {
      throw new Error("not a group test process");
    }
    if (name === "Activate" && !this.#started) {
      this.#started = true;
      const policies = kind === "shared"
        ? [findbar, back]
        : [kind === "find" ? findbar : back];
      /** @type {string[]} */
      const sources = await Promise.all(policies.map(verify));
      if (this.#retired) throw new Error("retired group");
      const requests = sources.map((source) => this.#activate(source));
      return { pid: Services.appinfo.processID, isolated: true, requests };
    }
    if (name === "Health" && this.#sandboxes.length) {
      for (const sandbox of this.#sandboxes) {
        if (Cu.evalInSandbox("__floorpM0.health()", sandbox) !== "v1") {
          throw new Error("unexpected health");
        }
      }
      return this.#sandboxes.length;
    }
    if (name === "Stop") {
      try {
        for (const sandbox of this.#sandboxes) {
          Cu.evalInSandbox("__floorpM0.deactivate()", sandbox);
        }
      } finally {
        this.didDestroy();
      }
      return true;
    }
    throw new Error("invalid operation");
  }

  /** @param {string} source */
  #activate(source) {
    const sandbox = Cu.Sandbox(
      Services.scriptSecurityManager.createNullPrincipal({}),
      {
        wantComponents: false,
        freshCompartment: true,
        sandboxName: "feature-group-test",
      },
    );
    const principal = Cu.getObjectPrincipal(sandbox);
    if (
      !principal.isNullPrincipal ||
      this.#sandboxes.some((existing) =>
        principal.equals(Cu.getObjectPrincipal(existing))
      )
    ) {
      throw new Error("distinct null principals required");
    }
    this.#sandboxes.push(sandbox);
    if (
      !Cu.evalInSandbox(
        `[typeof ChromeUtils, typeof Services, typeof Components, typeof Cu,
      typeof document, typeof window, typeof fetch, typeof IOUtils, typeof XMLHttpRequest,
      typeof __floorpM0].every(t=>t==="undefined")`,
        sandbox,
      )
    ) throw new Error("unexpected globals");
    Cu.evalInSandbox(source, sandbox);
    const request = Cu.evalInSandbox(
      `(() => {
      let registration;
      __floorpM0.activate('{"epoch":"test","generation":1}', json=>{
        if (registration!==undefined || typeof json!=="string" || json.length>256) throw Error("invalid registration");
        registration=json;
        return '{"ok":true}';
      });
      __floorpM0.attachWindow('{"epoch":"test","generation":1,"windowId":"test"}',()=>{throw Error("unexpected request")});
      return registration;
    })()`,
      sandbox,
    );
    if (typeof request !== "string") throw new Error("missing registration");
    return request;
  }

  didDestroy() {
    this.#retired = true;
    for (const sandbox of this.#sandboxes.splice(0)) Cu.nukeSandbox(sandbox);
  }
}
