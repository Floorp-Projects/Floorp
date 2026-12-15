import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  patchAppliesToCurrentPlatform,
  reverseCachedPatches,
} from "./patcher.ts";

Deno.test("patchAppliesToCurrentPlatform accepts generic patch files", () => {
  assertEquals(
    patchAppliesToCurrentPlatform("browser-modules-BrowserGlue.sys.patch"),
    true,
  );
});

Deno.test("patchAppliesToCurrentPlatform accepts unified patch files on all platforms", () => {
  assertEquals(
    patchAppliesToCurrentPlatform(
      "browser-chrome-browser-content-browser-browser-init.patch",
    ),
    true,
  );
  assertEquals(
    patchAppliesToCurrentPlatform(
      "browser-chrome-browser-content-browser-aboutDialog.patch",
    ),
    true,
  );
});

Deno.test("patchAppliesToCurrentPlatform filters platform-specific patch files", () => {
  const platform = Deno.build.os === "darwin"
    ? "darwin"
    : Deno.build.os === "windows"
    ? "windows"
    : "linux";

  assertEquals(
    patchAppliesToCurrentPlatform(
      "browser-chrome-browser-content-browser-browser-init.windows.patch",
    ),
    platform === "windows",
  );
});

Deno.test("interrupted Runtime reversal retries only patches still installed", () => {
  const cache = Deno.makeTempDirSync();
  try {
    const patches = ["panel.patch", "startup.patch", "window.patch"];
    for (const name of patches) {
      Deno.writeTextFileSync(cache + "/" + name, name);
    }
    const calls: string[] = [];
    const run = (cmd: string, args: string[] = []) => {
      assertEquals(cmd, "git");
      assert(args.includes("-R") && !args.includes("--reject"));
      calls.push(Deno.readTextFileSync(args.at(-1)!));
      const success = calls.length !== 2;
      return { success, code: success ? 0 : 1, stdout: "", stderr: "fixture" };
    };
    assertThrows(
      () => reverseCachedPatches(cache, run),
      Error,
      "Reverse Patch Failed",
    );
    assertEquals(
      Array.from(Deno.readDirSync(cache), (entry) => entry.name).sort(),
      patches.slice(0, 2),
    );
    reverseCachedPatches(cache, run);
    assertEquals(calls, [
      "window.patch",
      "startup.patch",
      "startup.patch",
      "panel.patch",
    ]);
    assertEquals(Array.from(Deno.readDirSync(cache)), []);
  } finally {
    Deno.removeSync(cache, { recursive: true });
  }
});
