import { assertEquals } from "@std/assert";
import { selectDailyDebugRelease } from "./daily_debug_release.ts";

const bundleNames = [
  "windows-x86_64-artifacts.zip",
  "linux-x86_64-artifacts.zip",
  "linux-aarch64-artifacts.zip",
  "mac-universal-artifacts.zip",
  "firefox-pr-tests-linux-x86_64.tar",
];

function release(tag: string) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: true,
    assets: bundleNames.map((name) => ({
      name,
      state: "uploaded",
      size: 3,
      digest: "sha256:" + "a".repeat(64),
    })),
  };
}

Deno.test("latest daily Debug skips unrelated, draft and incomplete releases", () => {
  const selected = selectDailyDebugRelease([
    release("daily-debug-9"),
    release("daily-29"),
    { ...release("daily-debug-16"), draft: true },
    { ...release("daily-debug-15"), prerelease: false },
    { ...release("daily-debug-14"), assets: [] },
    release("daily-debug-10"),
    release("daily-debug-10-2"),
  ]);
  assertEquals(selected?.tag, "daily-debug-10-2");
  assertEquals(
    selected?.assets["linux-x86_64-artifacts.zip"].downloadUrl,
    "https://github.com/Floorp-Projects/Floorp-Runtime/releases/download/daily-debug-10-2/linux-x86_64-artifacts.zip",
  );
});
