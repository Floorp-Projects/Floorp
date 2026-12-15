// SPDX-License-Identifier: MPL-2.0

import { strict as assert } from "node:assert";
import {
  compareMachineVersions,
  parseMachineVersion,
} from "../../browser-features/modules/common/channel-machine-version.ts";
import fixtures from "../fixtures/channel-machine-versions.json" with {
  type: "json",
};

interface Checker {
  checkForVersion2Updates(): Promise<{
    hasUpdate: boolean;
    updateType: string | null;
  }>;
  checkIfUpdatedOnStartup(): {
    isFirstRun: boolean;
    isUpdated: boolean;
    updateType: string | null;
    oldVersion: string | null;
    newVersion: string;
  };
}

let profileNumber = 0;

Deno.test("machine versions match the cross-repository parsing and ordering vectors", async (t) => {
  for (
    const { name, version, channel, base, sequence } of fixtures.parseCases
  ) {
    await t.step(name, () => {
      const parsed = parseMachineVersion(version);
      assert.deepEqual(
        parsed && {
          channel: parsed.channel,
          base: parsed.base.join("."),
          sequence: parsed.sequence,
        },
        channel && { channel, base, sequence },
      );
    });
  }
  for (const { name, local, remote, comparison } of fixtures.orderCases) {
    await t.step(name, () => {
      assert.equal(
        compareMachineVersions(
          parseMachineVersion(local),
          parseMachineVersion(remote),
        ).comparison,
        comparison,
      );
    });
  }
});

async function withChecker(
  run: (
    checker: Checker,
    constants: { version2: string; buildID2: string },
    prefs: Map<string, string>,
    remote: Map<string, string>,
  ) => void | Promise<void>,
  updateChannel = "release",
) {
  const constants = { version2: "", buildID2: "local-build" };
  const prefs = new Map<string, string>();
  const remote = new Map<string, string>();
  // The host has no Gecko module loader, profile service, or XML DOM.
  const gecko = {
    ChromeUtils: {
      importESModule(uri: string) {
        if (uri === "resource://noraneko/modules/NoranekoConstants.sys.mjs") {
          return { NoranekoConstants: constants };
        }
        if (uri === "resource://gre/modules/UpdateUtils.sys.mjs") {
          return {
            UpdateUtils: {
              getUpdateChannel(includePartners = true) {
                assert.equal(includePartners, false);
                return updateChannel;
              },
            },
          };
        }
        throw new Error(`Unexpected Gecko module: ${uri}`);
      },
    },
    Services: {
      prefs: {
        getStringPref: (key: string, fallback: string) =>
          prefs.get(key) ?? fallback,
        getIntPref: (_key: string, fallback: number) => fallback,
      },
    },
    DOMParser: class {
      parseFromString() {
        return {
          querySelector: (selector: string) =>
            selector === "update"
              ? { getAttribute: (key: string) => remote.get(key) ?? null }
              : null,
        };
      }
    },
    fetch: () => Promise.resolve(new Response("<updates/>")),
  };
  const descriptors = Object.keys(gecko).map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  try {
    for (const [key, value] of Object.entries(gecko)) {
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    const checker = await import(
      new URL(
        `../../browser-features/modules/modules/NoranekoUpdateChecker.sys.mts?profile=${++profileNumber}`,
        import.meta.url,
      ).href
    ) as Checker;
    await run(checker, constants, prefs, remote);
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

Deno.test("version2 checker accepts newer snapshots and blocks stale or foreign versions", async (t) => {
  for (
    const { name, local, remote: version, comparison } of fixtures.orderCases
  ) {
    const domain = parseMachineVersion(local)?.channel;
    const channel = domain === "daylight" || domain === "starlight"
      ? domain
      : "release";
    await t.step(
      name,
      () =>
        withChecker(async (checker, constants, _prefs, remote) => {
          constants.version2 = local;
          remote.set("appVersion", "162.0b1");
          remote.set("appVersion2", version);
          for (const remoteBuild of ["local-build", "remote-build"]) {
            remote.set("buildID2", remoteBuild);
            const status = await checker.checkForVersion2Updates();
            const stableFallback = local === "12.21.5" && version === local &&
              remoteBuild === "remote-build";
            assert.equal(status.hasUpdate, comparison === 1 || stableFallback);
          }
        }, channel),
    );
  }
});

Deno.test("same-base remote snapshot respins are patch updates", async () => {
  for (
    const [channel, base] of [
      ["daylight", "12.21.5"],
      ["starlight", "0.1.0"],
    ]
  ) {
    await withChecker(async (checker, constants, _prefs, remote) => {
      constants.version2 = `${base}-${channel}.9`;
      remote.set("appVersion2", `${base}-${channel}.10`);
      const status = await checker.checkForVersion2Updates();
      assert.equal(status.hasUpdate, true);
      assert.equal(status.updateType, "patch");
    }, channel);
  }
});

Deno.test("Daylight reports the base update type when the sequence resets", async () => {
  await withChecker(async (checker, constants, prefs, remote) => {
    const previousVersion = "12.21.5-daylight.65535";
    prefs.set("floorp.startup.oldVersion2", previousVersion);
    for (
      const [version, type] of [
        ["13.0.0-daylight.1", "major"],
        ["12.22.0-daylight.1", "minor"],
        ["12.21.6-daylight.1", "patch"],
      ]
    ) {
      constants.version2 = previousVersion;
      remote.set("appVersion2", version);
      const status = await checker.checkForVersion2Updates();
      assert.equal(status.hasUpdate, true);
      assert.equal(status.updateType, type);

      constants.version2 = version;
      const startup = checker.checkIfUpdatedOnStartup();
      assert.equal(startup.isUpdated, true);
      assert.equal(startup.updateType, type);
    }
  }, "daylight");
});

Deno.test("version2 checker rejects upgrades outside the effective Gecko channel", async (t) => {
  for (
    const [channel, localVersion, remoteVersion] of [
      ["release", "12.21.5-daylight.9", "12.21.5-daylight.10"],
      ["beta", "12.21.5-daylight.9", "12.21.5-daylight.10"],
      ["starlight", "12.21.5-daylight.9", "12.21.5-daylight.10"],
      ["daylight", "0.1.0-starlight.9", "0.1.0-starlight.10"],
      ["daylight", "12.21.5", "12.21.6"],
      ["starlight", "12.21.5", "12.21.6"],
    ]
  ) {
    await t.step(
      `${channel} with ${localVersion}`,
      () =>
        withChecker(async (checker, constants, _prefs, remote) => {
          constants.version2 = localVersion;
          remote.set("appVersion2", remoteVersion);
          remote.set("buildID2", "remote-build");
          const status = await checker.checkForVersion2Updates();
          assert.equal(status.hasUpdate, false);
          assert.equal(status.updateType, null);
        }, channel),
    );
  }
});

Deno.test("version2 checker preserves legacy numeric beta upgrades", async () => {
  await withChecker(async (checker, constants, _prefs, remote) => {
    constants.version2 = "12.21.5";
    remote.set("appVersion2", "12.21.6");
    const status = await checker.checkForVersion2Updates();
    assert.equal(status.hasUpdate, true);
    assert.equal(status.updateType, "patch");
  }, "beta");
});

Deno.test("version2 checker preserves Stable BuildID2 fallback", async () => {
  await withChecker(async (checker, constants, _prefs, remote) => {
    constants.version2 = "12.21";
    remote.set("appVersion2", "12.21.0");
    remote.set("buildID2", "local-build");
    assert.equal((await checker.checkForVersion2Updates()).hasUpdate, false);
    remote.set("buildID2", "");
    assert.equal((await checker.checkForVersion2Updates()).hasUpdate, false);
    constants.buildID2 = "";
    remote.set("buildID2", "remote-build");
    const status = await checker.checkForVersion2Updates();
    assert.equal(status.hasUpdate, true);
    assert.equal(status.updateType, null);
  });
});

Deno.test("version2 checker blocks numeric BuildID2 fallback outside release", async () => {
  await withChecker(async (checker, constants, _prefs, remote) => {
    constants.version2 = "12.21.5";
    remote.set("appVersion2", "12.21.5");
    remote.set("buildID2", "remote-build");
    assert.equal((await checker.checkForVersion2Updates()).hasUpdate, false);
  }, "beta");
});

Deno.test("version2 checker preserves numeric BuildID2 fallback for default Runtime builds", async () => {
  await withChecker(async (checker, constants, _prefs, remote) => {
    constants.version2 = "12.21.5";
    remote.set("appVersion2", "12.21.5");
    remote.set("buildID2", "remote-build");
    assert.equal((await checker.checkForVersion2Updates()).hasUpdate, true);
  }, "default");
});

Deno.test("version2 checker preserves Stable version change classification", async () => {
  await withChecker(async (checker, constants, _prefs, remote) => {
    constants.version2 = "12.21.5";
    for (
      const [version, type] of [
        ["13.0.0", "major"],
        ["12.22.0", "minor"],
        ["12.21.6", "patch"],
      ]
    ) {
      remote.set("appVersion2", version);
      const status = await checker.checkForVersion2Updates();
      assert.equal(status.updateType, type);
    }
  });
});

Deno.test("startup classifies same-base snapshots as patch updates", async () => {
  await withChecker((checker, constants, prefs) => {
    prefs.set("floorp.startup.oldVersion2", "0.1.0-starlight.9");
    constants.version2 = "0.1.0-starlight.10";
    assert.deepEqual(checker.checkIfUpdatedOnStartup(), {
      isFirstRun: false,
      isUpdated: true,
      updateType: "patch",
      oldVersion: "0.1.0-starlight.9",
      newVersion: "0.1.0-starlight.10",
    });
    prefs.set("floorp.startup.oldVersion2", "12.21.5-daylight.9");
    assert.equal(checker.checkIfUpdatedOnStartup().isUpdated, false);
  });
});

Deno.test("startup preserves legacy pref migration and first-run behavior", async () => {
  await withChecker((checker, constants, prefs) => {
    constants.version2 = "12.21.5";
    assert.deepEqual(checker.checkIfUpdatedOnStartup(), {
      isFirstRun: true,
      isUpdated: false,
      updateType: null,
      oldVersion: null,
      newVersion: "12.21.5",
    });
    prefs.set("floorp.startup.oldVersion", "12.21.4 (Gecko 162.0)");
    assert.deepEqual(checker.checkIfUpdatedOnStartup(), {
      isFirstRun: false,
      isUpdated: true,
      updateType: "minor",
      oldVersion: null,
      newVersion: "12.21.5",
    });
    prefs.set("floorp.startup.oldVersion2", "12.21.5");
    assert.equal(checker.checkIfUpdatedOnStartup().isUpdated, false);
  });
});

Deno.test("malformed saved machine version does not trigger legacy migration", async () => {
  await withChecker((checker, constants, prefs) => {
    constants.version2 = "12.21.5";
    prefs.set("floorp.startup.oldVersion", "12.21.4 (Gecko 162.0)");
    prefs.set("floorp.startup.oldVersion2", "12.21.4-extra");
    assert.deepEqual(checker.checkIfUpdatedOnStartup(), {
      isFirstRun: false,
      isUpdated: false,
      updateType: null,
      oldVersion: "12.21.4-extra",
      newVersion: "12.21.5",
    });
  });
});
