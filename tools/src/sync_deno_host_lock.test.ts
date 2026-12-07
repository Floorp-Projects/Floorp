// SPDX-License-Identifier: MPL-2.0
//
// Unit tests for tools/src/sync_deno_host_lock.ts (run via `deno task test:host`).
//
// Verifies JSR-only lockfile projection (filtering out `npm:` specifiers),
// rejection of missing or non-`jsr:@std/` host imports, formatted file output
// in a temporary directory, and exact parity with the committed
// tools/qa3/deno-host-imports.json and tools/qa3/deno-host.lock files.

import { assertEquals, assertThrows } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import {
  buildDenoHostArtifacts,
  syncDenoHostLock,
} from "./sync_deno_host_lock.ts";

Deno.test("buildDenoHostArtifacts filters npm specifiers and keeps jsr entries", () => {
  const repoConfig = {
    imports: {
      "@std/assert": "jsr:@std/assert@^1.0.0",
      "@std/cli": "jsr:@std/cli@^1.0.25",
      "@std/fs": "jsr:@std/fs@^1.0.20",
      "@std/path": "jsr:@std/path@^1.1.4",
      "vite": "npm:vite@^7.3.0",
    },
  };
  const repoLock = {
    version: "5",
    specifiers: {
      "jsr:@std/assert@*": "1.0.19",
      "npm:vite@^7.3.0": "7.3.3",
    },
    jsr: {
      "@std/assert@1.0.19": { integrity: "abc" },
    },
    npm: {
      "vite@7.3.3": { integrity: "sha512-xyz" },
    },
  };

  const result = buildDenoHostArtifacts(repoConfig, repoLock);
  assertEquals(result, {
    hostImports: {
      imports: {
        "@std/assert": "jsr:@std/assert@^1.0.0",
        "@std/cli": "jsr:@std/cli@^1.0.25",
        "@std/fs": "jsr:@std/fs@^1.0.20",
        "@std/path": "jsr:@std/path@^1.1.4",
      },
    },
    hostLock: {
      version: "5",
      specifiers: {
        "jsr:@std/assert@*": "1.0.19",
      },
      jsr: {
        "@std/assert@1.0.19": { integrity: "abc" },
      },
    },
  });
});

Deno.test("buildDenoHostArtifacts rejects missing or non-jsr std imports", () => {
  const validLock = { version: "5", specifiers: {}, jsr: {} };

  assertThrows(
    () =>
      buildDenoHostArtifacts(
        {
          imports: {
            "@std/assert": "npm:assert",
            "@std/cli": "jsr:@std/cli@^1.0.25",
            "@std/fs": "jsr:@std/fs@^1.0.20",
            "@std/path": "jsr:@std/path@^1.1.4",
          },
        },
        validLock,
      ),
    Error,
    "jsr:@std/",
  );

  assertThrows(
    () =>
      buildDenoHostArtifacts(
        {
          imports: {
            "@std/assert": "jsr:@std/assert@^1.0.0",
          },
        },
        validLock,
      ),
    Error,
    "@std/cli",
  );
});

Deno.test("syncDenoHostLock writes formatted QA3 host files in a temp repo", async () => {
  const tempRoot = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tempRoot, "tools", "qa3"), { recursive: true });
    await Deno.writeTextFile(
      join(tempRoot, "deno.json"),
      JSON.stringify({
        imports: {
          "@std/assert": "jsr:@std/assert@^1.0.0",
          "@std/cli": "jsr:@std/cli@^1.0.25",
          "@std/fs": "jsr:@std/fs@^1.0.20",
          "@std/path": "jsr:@std/path@^1.1.4",
          "fflate": "npm:fflate@^0.8.3",
        },
      }),
    );
    await Deno.writeTextFile(
      join(tempRoot, "deno.lock"),
      JSON.stringify({
        version: "5",
        specifiers: {
          "jsr:@std/assert@1": "1.0.19",
          "npm:fflate@^0.8.3": "0.8.3",
        },
        jsr: {
          "@std/assert@1.0.19": { integrity: "deadbeef" },
        },
        npm: {
          "fflate@0.8.3": { integrity: "sha512-ignored" },
        },
      }),
    );

    await syncDenoHostLock(tempRoot);

    const writtenImports = await Deno.readTextFile(
      join(tempRoot, "tools", "qa3", "deno-host-imports.json"),
    );
    const writtenLock = await Deno.readTextFile(
      join(tempRoot, "tools", "qa3", "deno-host.lock"),
    );

    assertEquals(writtenImports.endsWith("\n"), true);
    assertEquals(writtenLock.endsWith("\n"), true);
    assertEquals(JSON.parse(writtenImports), {
      imports: {
        "@std/assert": "jsr:@std/assert@^1.0.0",
        "@std/cli": "jsr:@std/cli@^1.0.25",
        "@std/fs": "jsr:@std/fs@^1.0.20",
        "@std/path": "jsr:@std/path@^1.1.4",
      },
    });
    assertEquals(JSON.parse(writtenLock), {
      version: "5",
      specifiers: {
        "jsr:@std/assert@1": "1.0.19",
      },
      jsr: {
        "@std/assert@1.0.19": { integrity: "deadbeef" },
      },
    });
  } finally {
    await Deno.remove(tempRoot, { recursive: true });
  }
});

Deno.test("buildDenoHostArtifacts matches committed repository QA3 host files", async () => {
  const repoRoot = fromFileUrl(new URL("../../", import.meta.url));
  const [rawConfig, rawLock, rawHostImports, rawHostLock] = await Promise.all([
    Deno.readTextFile(join(repoRoot, "deno.json")),
    Deno.readTextFile(join(repoRoot, "deno.lock")),
    Deno.readTextFile(join(repoRoot, "tools", "qa3", "deno-host-imports.json")),
    Deno.readTextFile(join(repoRoot, "tools", "qa3", "deno-host.lock")),
  ]);

  const artifacts = buildDenoHostArtifacts(
    JSON.parse(rawConfig),
    JSON.parse(rawLock),
  );
  assertEquals(
    `${JSON.stringify(artifacts.hostImports, null, 2)}\n`,
    rawHostImports,
  );
  assertEquals(
    `${JSON.stringify(artifacts.hostLock, null, 2)}\n`,
    rawHostLock,
  );
});
