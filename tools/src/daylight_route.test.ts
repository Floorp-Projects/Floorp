// SPDX-License-Identifier: MPL-2.0
import { strict as assert } from "node:assert";
import { bindDaylightRoute } from "./daylight_route.ts";

const slot =
  'case "NORA_UPDATE_HOST": replacement = ` REPLACE_THIS_NORA_UPDATE_HOST_TARGET_PLACEHOLDER `.trim(); break;';

Deno.test("Daylight shares the Updates origin and selects the process architecture", () => {
  const branch = bindDaylightRoute(slot);
  assert.equal(bindDaylightRoute(branch), branch);
  // Only execute the local fixture, never a downloaded module.
  const format = new Function(
    "Services",
    'switch ("NORA_UPDATE_HOST") {' + branch + "}",
  );
  const targets = [
    "Linux/x86_64",
    "Linux/aarch64",
    "WINNT/x86_64",
    "Darwin/x86_64",
    "Darwin/aarch64",
  ];
  for (
    const target of [
      ...targets,
      "Android/aarch64",
      "WINNT/aarch64",
      "Linux/x86",
    ]
  ) {
    const [OS, arch] = target.split("/");
    const appinfo = {
      OS,
      XPCOMABI: arch + (OS === "WINNT" ? "-msvc" : "-gcc3"),
    };
    for (const UpdateChannel of ["daylight", "release", "beta", "starlight"]) {
      const invoke = () => format.call({ UpdateChannel }, { appinfo });
      if (UpdateChannel === "daylight" && targets.includes(target)) {
        assert.equal(
          invoke(),
          "updates.floorp.app/browser/daylight/" + target + "/",
        );
      } else {
        assert.throws(invoke, /Unexpected Daylight/);
      }
    }
  }
});

Deno.test("reject missing, mixed, ambiguous or already redirected slots", () => {
  for (
    const other of [
      "",
      slot + slot,
      slot.replace("PLACEHOLDER", "OTHER"),
      slot + "browser/stable/",
      slot + "qualification-daylight",
      slot + "releases/download/beta/",
      slot + "updates.floorp.app/browser/daylight/",
    ]
  ) {
    assert.throws(() => bindDaylightRoute(other));
  }
});
