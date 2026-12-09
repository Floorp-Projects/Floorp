import { assertEquals, assertThrows } from "@std/assert";
import * as path from "@std/path";
import {
  applyPatchesToTree,
  patchAppliesToCurrentPlatform,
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

const EXAMPLE_PATCH = `--- a/moz-src/example.txt
+++ b/moz-src/example.txt
@@ -1 +1 @@
-before
+after
`;

Deno.test("applyPatchesToTree applies patches into an explicit runtime tree", async () => {
  const root = await Deno.makeTempDir();
  try {
    const patchesDir = path.join(root, "patches");
    const targetDir = path.join(root, "runtime");
    const appliedPatchesDir = path.join(root, "applied_patches");
    await Deno.mkdir(path.join(targetDir, "moz-src"), { recursive: true });
    await Deno.writeTextFile(
      path.join(targetDir, "moz-src", "example.txt"),
      "before\n",
    );
    await Deno.mkdir(patchesDir, { recursive: true });
    await Deno.writeTextFile(
      path.join(patchesDir, "example.patch"),
      EXAMPLE_PATCH,
    );

    let appliedToTargetDir = false;
    applyPatchesToTree({
      targetDir,
      appliedPatchesDir,
      patchesDir,
      runCommand: (_command, args) => {
        const commandArgs = args ?? [];
        assertEquals(commandArgs.slice(0, 2), ["-c", "core.longpaths=true"]);
        appliedToTargetDir = commandArgs.includes("--directory") &&
          commandArgs.includes(targetDir);
        Deno.writeTextFileSync(
          path.join(targetDir, "moz-src", "example.txt"),
          "after\n",
        );
        return { stdout: "", stderr: "", success: true, code: 0 };
      },
    });

    assertEquals(appliedToTargetDir, true);
    assertEquals(
      await Deno.readTextFile(path.join(targetDir, "moz-src", "example.txt")),
      "after\n",
    );
    assertEquals(
      await Deno.readTextFile(path.join(appliedPatchesDir, "example.patch")),
      EXAMPLE_PATCH,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("applyPatchesToTree applies the same patch snapshot with real Git", async () => {
  const root = await Deno.makeTempDir();
  try {
    const patchesDir = path.join(root, "patches");
    const targetDir = path.join(root, "runtime");
    const appliedPatchesDir = path.join(root, "applied_patches");
    await Deno.mkdir(path.join(targetDir, "moz-src"), { recursive: true });
    await Deno.writeTextFile(
      path.join(targetDir, "moz-src", "example.txt"),
      "before\n",
    );
    await Deno.mkdir(patchesDir, { recursive: true });
    await Deno.writeTextFile(
      path.join(patchesDir, "example.patch"),
      EXAMPLE_PATCH,
    );

    applyPatchesToTree({
      targetDir,
      appliedPatchesDir,
      patchesDir,
      runCommand: (command, args, cwd) => {
        const output = new Deno.Command(command, {
          args,
          cwd,
          stdout: "piped",
          stderr: "piped",
        }).outputSync();
        return {
          stdout: new TextDecoder().decode(output.stdout),
          stderr: new TextDecoder().decode(output.stderr),
          success: output.code === 0,
          code: output.code,
        };
      },
    });

    assertEquals(
      await Deno.readTextFile(path.join(targetDir, "moz-src", "example.txt")),
      "after\n",
    );
    assertEquals(
      await Deno.readTextFile(path.join(appliedPatchesDir, "example.patch")),
      EXAMPLE_PATCH,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("applyPatchesToTree rejects when a patch target is missing", async () => {
  const root = await Deno.makeTempDir();
  try {
    const patchesDir = path.join(root, "patches");
    const targetDir = path.join(root, "runtime");
    const appliedPatchesDir = path.join(root, "applied_patches");
    await Deno.mkdir(targetDir, { recursive: true });
    await Deno.mkdir(patchesDir, { recursive: true });
    await Deno.writeTextFile(
      path.join(patchesDir, "example.patch"),
      EXAMPLE_PATCH,
    );

    assertThrows(
      () =>
        applyPatchesToTree({
          targetDir,
          appliedPatchesDir,
          patchesDir,
          runCommand: () => ({
            stdout: "",
            stderr: "missing patch target",
            success: false,
            code: 1,
          }),
        }),
      Error,
      "Patch failed: aborted",
    );
    assertThrows(() =>
      Deno.statSync(path.join(appliedPatchesDir, "example.patch"))
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
