// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { privateCandidateVersion } from "./experimental_candidate.ts";
import {
  bindStarlightRoute,
  createStarlightFullMar,
  createStarlightReceipt,
  generatePrecomplete,
  parseApprovedStarlightPinBytes,
  parseStarlightCandidateApproval,
  parseStarlightCandidatePin,
  probeStarlightUpdater,
  STARLIGHT_APPROVAL_SCHEMA,
  STARLIGHT_DRAFT_UPDATE_XML,
  STARLIGHT_PACKAGE,
  STARLIGHT_RECEIPT,
  STARLIGHT_UNSIGNED_MAR,
  starlightDraftUpdateXml,
  validateStarlightInputNames,
  validateStarlightPrecomplete,
  validateStarlightReceipt,
  validateStarlightUpdateSettings,
  validateUnsignedStarlightMarHeader,
  verifyStarlightCandidateDirectory,
  verifyStarlightCandidateDirectoryStatic,
} from "./starlight_candidate.ts";

const runtime = "a".repeat(40);
const floorp = "b".repeat(40);
const buildId = "20261209142318";
const buildId2 = "019afa12-3456-7123-8123-0123456789ab";
const feedUrl = "https://private-updates.example.test/starlight/Linux/x86_64/";
const patchUrl = feedUrl + "floorp-starlight-linux-x86_64-full.mar";
const archive = { id: 1432, digest: `sha256:${"a".repeat(64)}` };
const observation = { id: 1463, digest: `sha256:${"b".repeat(64)}` };

function filePin(seed: string, size: number) {
  return { sha256: seed.repeat(64), size };
}

const pinValue = {
  schema: "starlight-linux-candidate-pin-v1",
  floorpSha: floorp,
  runtimeSha: runtime,
  runtimeRunId: 844,
  runtimeRunAttempt: 1,
  train: "release",
  flavor: "starlight",
  target: "Linux/x86_64",
  buildId,
  buildId2,
  geckoVersion: "162.0",
  snapshotSequence: "25",
  archive,
  observation,
  update: {
    feedUrlPrefix: feedUrl,
    patchUrl,
  },
  marTools: {
    mar: filePin("c", 123),
    commonSh: filePin("d", 456),
    makeFullUpdateSh: filePin("e", 789),
  },
};

const source = {
  schema_version: 1,
  runtime_commit: runtime,
  upstream: {
    repository: "mozilla-firefox/firefox",
    tracking_ref: "refs/heads/release",
    version: "162.0",
    commit: "c".repeat(40),
    tree: "d".repeat(40),
  },
};

function pin() {
  return parseStarlightCandidatePin(structuredClone(pinValue), floorp);
}

Deno.test("Starlight candidate pin requires an explicit private update route and pinned MAR tools", () => {
  const parsed = pin();
  assertEquals(parsed.flavor, "starlight");
  assertEquals(parsed.update.feedUrlPrefix, feedUrl);
  assertEquals(parsed.update.patchUrl, patchUrl);
  assertEquals(parsed.marTools.makeFullUpdateSh.size, 789);
  assertEquals(
    privateCandidateVersion(parsed, "12.21.6").machineVersion,
    "0.1.0-starlight.25",
  );
});

async function digestBytes(
  bytes: Uint8Array<ArrayBuffer>,
  algorithm: "SHA-256" | "SHA-512",
) {
  const digest = new Uint8Array(await crypto.subtle.digest(algorithm, bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

Deno.test("approved Starlight pin bytes require the caller's exact SHA-256", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(pinValue));
  const approved = await digestBytes(bytes, "SHA-256");
  assertEquals(
    parseApprovedStarlightPinBytes(bytes, approved, floorp).snapshotSequence,
    "25",
  );
  const mismatched = (approved[0] === "0" ? "1" : "0") + approved.slice(1);
  for (const approval of [undefined, "", mismatched, "0".repeat(64)]) {
    assertThrows(() => parseApprovedStarlightPinBytes(bytes, approval, floorp));
  }
});

const validApprovalValue = {
  schema: STARLIGHT_APPROVAL_SCHEMA,
  receipt: filePin("a", 10),
  artifacts: {
    package: filePin("b", 20),
    unsignedMar: { ...filePin("c", 30), sha512: "ab".repeat(64) },
    draftUpdateXml: filePin("d", 40),
  },
};

Deno.test("Starlight candidate approval requires complete exact artifact pins", () => {
  assertEquals(parseStarlightCandidateApproval(validApprovalValue), {
    receipt: validApprovalValue.receipt,
    artifacts: validApprovalValue.artifacts,
  });
  const missingPackage = structuredClone(validApprovalValue) as {
    artifacts: Record<string, unknown>;
  };
  delete missingPackage.artifacts.package;
  for (
    const changed of [
      undefined,
      null,
      {},
      { ...validApprovalValue, schema: "starlight-linux-candidate-v1" },
      { ...validApprovalValue, receipt: undefined },
      { ...validApprovalValue, artifacts: undefined },
      missingPackage,
      { ...validApprovalValue, extra: true },
      {
        ...validApprovalValue,
        receipt: { ...validApprovalValue.receipt, sha256: "0".repeat(64) },
      },
      {
        ...validApprovalValue,
        artifacts: {
          ...validApprovalValue.artifacts,
          unsignedMar: {
            ...validApprovalValue.artifacts.unsignedMar,
            sha512: "0".repeat(128),
          },
        },
      },
    ]
  ) {
    assertThrows(() => parseStarlightCandidateApproval(changed));
  }
});

Deno.test("Starlight candidate pin rejects unset, foreign, or mutable update and tool inputs", () => {
  for (
    const changed of [
      { update: undefined },
      { update: { ...pinValue.update, feedUrlPrefix: feedUrl.slice(0, -1) } },
      {
        update: {
          ...pinValue.update,
          feedUrlPrefix: feedUrl.replace("https:", "http:"),
        },
      },
      {
        update: {
          ...pinValue.update,
          patchUrl: patchUrl + "#fragment",
        },
      },
      {
        update: {
          ...pinValue.update,
          patchUrl: patchUrl + "?token=abc",
        },
      },
      {
        update: {
          ...pinValue.update,
          patchUrl:
            "https://other-private.example.test/starlight/Linux/x86_64/floorp-starlight-linux-x86_64-full.mar",
        },
      },
      {
        update: {
          ...pinValue.update,
          patchUrl: feedUrl + "not-a-mar.txt",
        },
      },
      {
        update: {
          ...pinValue.update,
          patchUrl: patchUrl.replace(
            "private-updates.example.test",
            "user@private-updates.example.test",
          ),
        },
      },
      {
        update: {
          feedUrlPrefix:
            "https://updates.floorp.app/browser/daylight/Linux/x86_64/",
          patchUrl:
            "https://updates.floorp.app/browser/daylight/Linux/x86_64/floorp-daylight-linux-x86_64-full.mar",
        },
      },
      {
        update: {
          feedUrlPrefix:
            "https://updates.floorp.app/browser/beta/Linux/x86_64/",
          patchUrl:
            "https://github.com/Floorp-Projects/Floorp/releases/download/beta/floorp-linux-x86_64-full.mar",
        },
      },
      {
        update: {
          feedUrlPrefix:
            "https://updates.floorp.app/browser/starlight/Linux/x86_64/",
          patchUrl:
            "https://updates.floorp.app/browser/starlight/Linux/x86_64/floorp-starlight-linux-x86_64-full.mar",
        },
      },
      { marTools: { ...pinValue.marTools, mar: undefined } },
      { marTools: { ...pinValue.marTools, mar: filePin("0", 123) } },
      { schema: "experimental-v2-validation" },
      { flavor: "daylight" },
      { target: "Linux/aarch64" },
    ]
  ) {
    assertThrows(() =>
      parseStarlightCandidatePin({ ...pinValue, ...changed }, floorp)
    );
  }
});

Deno.test("Starlight input inventory is exact and includes byte-pinned MAR tools", () => {
  validateStarlightInputNames([
    "archive.json",
    "archive.zip",
    "mar-tools",
    "observation.json",
    "observation.zip",
    "pin.json",
    "run.json",
  ]);
  for (
    const names of [
      [
        "archive.json",
        "archive.zip",
        "observation.json",
        "observation.zip",
        "pin.json",
        "run.json",
      ],
      [
        "archive.json",
        "archive.zip",
        "mar-tools",
        "observation.json",
        "observation.zip",
        "pin.json",
        "run.json",
        "extra",
      ],
      [
        "archive.json",
        "archive.zip",
        "mar-tools",
        "observation.json",
        "observation.zip",
        "pin.json",
      ],
    ]
  ) {
    assertThrows(() => validateStarlightInputNames(names));
  }
});

const updateSlot =
  'case "NORA_UPDATE_HOST": replacement = ` REPLACE_THIS_NORA_UPDATE_HOST_TARGET_PLACEHOLDER `.trim(); break;';

Deno.test("Starlight update route binds only the explicit private Linux x86_64 feed", () => {
  const bound = bindStarlightRoute(updateSlot, feedUrl);
  assertEquals(bindStarlightRoute(bound, feedUrl), bound);
  assertEquals(
    bound.includes("REPLACE_THIS_NORA_UPDATE_HOST_TARGET_PLACEHOLDER"),
    false,
  );
  const format = new Function(
    "Services",
    'switch ("NORA_UPDATE_HOST") {' + bound + "}",
  );
  const appinfo = {
    OS: "Linux",
    XPCOMABI: "x86_64-gcc3",
  };
  assertEquals(
    format.call({ UpdateChannel: "starlight" }, { appinfo }),
    feedUrl,
  );
  for (
    const [channel, target] of [
      ["starlight", "Linux/aarch64"],
      ["daylight", "Linux/x86_64"],
      ["release", "Linux/x86_64"],
    ]
  ) {
    const [OS, arch] = target.split("/");
    assertThrows(() =>
      format.call({ UpdateChannel: channel }, {
        appinfo: { OS, XPCOMABI: arch + "-gcc3" },
      })
    );
  }
});

Deno.test("Starlight update route rejects missing, ambiguous, or foreign routing", () => {
  for (
    const source of [
      "",
      updateSlot + updateSlot,
      updateSlot + "updates.floorp.app/browser/daylight/",
      updateSlot + "updates.floorp.app/browser/beta/",
      updateSlot + "qualification-daylight",
      updateSlot.replace("PLACEHOLDER", "OTHER"),
    ]
  ) {
    assertThrows(() => bindStarlightRoute(source, feedUrl));
  }
  assertThrows(() => bindStarlightRoute(updateSlot, feedUrl.slice(0, -1)));
});

Deno.test("Starlight update settings require exactly the floorp-starlight MAR channel", () => {
  validateStarlightUpdateSettings(
    "[Settings]\nACCEPTED_MAR_CHANNEL_IDS=floorp-starlight\n",
  );
  for (
    const text of [
      "",
      "[Settings]\n",
      "[Settings]\nACCEPTED_MAR_CHANNEL_IDS=floorp\n",
      "[Settings]\nACCEPTED_MAR_CHANNEL_IDS=starlight\n",
      "[Settings]\nACCEPTED_MAR_CHANNEL_IDS=floorp-starlight,floorp\n",
      "[Settings]\nACCEPTED_MAR_CHANNEL_IDS=floorp-starlight\nACCEPTED_MAR_CHANNEL_IDS=floorp-starlight\n",
      "[Settings]\nACCEPTED_MAR_CHANNEL_IDS=floorp-starlight\n[Settings]\n",
      "[Other]\nACCEPTED_MAR_CHANNEL_IDS=floorp-starlight\n",
    ]
  ) {
    assertThrows(() => validateStarlightUpdateSettings(text));
  }
});

async function writeFixture(
  root: string,
  relative: string,
  text: string,
  mode?: number,
) {
  const file = root + "/" + relative;
  await Deno.mkdir(file.split("/").slice(0, -1).join("/"), { recursive: true });
  await Deno.writeTextFile(file, text);
  if (mode !== undefined) await Deno.chmod(file, mode);
}

Deno.test("precomplete regeneration includes injected Starlight files without update channel settings", async () => {
  const root = await Deno.makeTempDir();
  try {
    await writeFixture(root, "browser/buildid2", buildId2);
    await writeFixture(
      root,
      "browser/defaults/preferences/channel-prefs.js",
      "pref",
    );
    await writeFixture(root, "distribution/policies.json", "{}");
    await writeFixture(
      root,
      "noraneko-candidate/noraneko.manifest",
      "manifest",
    );
    await writeFixture(root, "update-settings.ini", "[Settings]\n");
    await writeFixture(root, "z-last", "z");
    await generatePrecomplete(root);
    const text = await Deno.readTextFile(root + "/precomplete");
    assert(text.includes('remove "starlight-version.json"') === false);
    await writeFixture(root, "starlight-version.json", "{}");
    await generatePrecomplete(root);
    const complete = await Deno.readTextFile(root + "/precomplete");
    validateStarlightPrecomplete(complete);
    for (
      const required of [
        'remove "noraneko-candidate/noraneko.manifest"',
        'remove "browser/buildid2"',
        'remove "starlight-version.json"',
      ]
    ) {
      assert(complete.includes(required), required);
    }
    for (
      const forbidden of [
        "channel-prefs.js",
        "update-settings.ini",
        "distribution/",
      ]
    ) {
      assertEquals(complete.includes(forbidden), false, forbidden);
    }
    const missingManifest = complete.replace(
      'remove "noraneko-candidate/noraneko.manifest"\n',
      "",
    );
    assertThrows(() => validateStarlightPrecomplete(missingManifest));
    assertThrows(() =>
      validateStarlightPrecomplete(complete + 'remove "update-settings.ini"\n')
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

function marHeader({
  channel = "floorp-starlight",
  version = "162.0",
  size = 200,
  signatures = 0,
} = {}) {
  const bytes = new Uint8Array(128);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("MAR1"), 0);
  view.setUint32(4, 170);
  view.setBigUint64(8, BigInt(size));
  view.setUint32(16, signatures);
  view.setUint32(20, 1);
  view.setUint32(24, 104);
  view.setUint32(28, 1);
  bytes.set(new TextEncoder().encode(`${channel}\0${version}\0`), 32);
  return bytes;
}

Deno.test("unsigned Starlight MAR headers bind product, Gecko version, size, and unsigned shape", () => {
  validateUnsignedStarlightMarHeader(marHeader(), 200, "162.0");
  for (
    const [header, length, version] of [
      [marHeader({ channel: "floorp-daylight" }), 200, "162.0"],
      [marHeader({ version: "163.0" }), 200, "162.0"],
      [marHeader({ signatures: 1 }), 200, "162.0"],
      [marHeader(), 201, "162.0"],
      [marHeader().subarray(0, 127), 200, "162.0"],
    ] as const
  ) {
    assertThrows(() =>
      validateUnsignedStarlightMarHeader(header, length, version)
    );
  }
});

const packageArchive = {
  filename: STARLIGHT_PACKAGE,
  sha256: "f".repeat(64),
  size: 4321,
};
const unsignedMar = {
  filename: STARLIGHT_UNSIGNED_MAR,
  sha256: "e".repeat(64),
  sha512: "ab".repeat(64),
  size: 200,
};

Deno.test("Starlight receipt and draft XML bind channel, version, artifact identity, and non-publication state", () => {
  const parsed = pin();
  const version = privateCandidateVersion(parsed, "12.21.6");
  const receipt = createStarlightReceipt(
    parsed,
    source,
    "12.21.6",
    packageArchive,
    unsignedMar,
  );
  assertEquals(receipt.channel, "starlight");
  assertEquals(receipt.version.machineVersion, "0.1.0-starlight.25");
  assertEquals(receipt.publicationAuthorized, false);
  assertEquals(receipt.updateWriterEligible, false);
  assertEquals(STARLIGHT_PACKAGE.includes("private"), true);
  assertEquals(receipt.trust.signedMarVerified, false);
  assertEquals(receipt.trust.updateApplicationVerified, false);
  assertEquals(receipt.artifacts.package, packageArchive);
  assertEquals(receipt.artifacts.unsignedMar, unsignedMar);
  validateStarlightReceipt(
    receipt,
    parsed,
    "12.21.6",
    packageArchive,
    unsignedMar,
  );

  const xml = starlightDraftUpdateXml(parsed, version, unsignedMar);
  assert(xml.includes('appVersion="162.0"'));
  assert(xml.includes('appVersion2="0.1.0-starlight.25"'));
  assert(xml.includes(`buildID2="${buildId2}"`));
  assert(xml.includes(`URL="${patchUrl}"`));
  assert(xml.includes(`hashValue="${unsignedMar.sha512}"`));

  const wrongUpstream = structuredClone(receipt);
  if (
    typeof wrongUpstream.runtime.upstream === "object" &&
    wrongUpstream.runtime.upstream !== null
  ) {
    (wrongUpstream.runtime.upstream as Record<string, unknown>).repository =
      "evil/example";
  }
  for (
    const changed of [
      wrongUpstream,
      { ...receipt, publicationAuthorized: true },
      { ...receipt, updateWriterEligible: true },
      { ...receipt, channel: "daylight" },
      {
        ...receipt,
        version: { ...receipt.version, machineVersion: "12.21.6-daylight.25" },
      },
      {
        ...receipt,
        artifacts: {
          ...receipt.artifacts,
          unsignedMar: { ...unsignedMar, sha256: "0".repeat(64) },
        },
      },
    ]
  ) {
    assertThrows(() =>
      validateStarlightReceipt(
        changed,
        parsed,
        "12.21.6",
        packageArchive,
        unsignedMar,
      )
    );
  }
});

async function digestFile(file: string, algorithm: "SHA-256" | "SHA-512") {
  const bytes = await Deno.readFile(file);
  const digest = new Uint8Array(await crypto.subtle.digest(algorithm, bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

async function makeMarFixture(file: string, size = 128) {
  await Deno.writeFile(file, marHeader({ size }));
  return {
    filename: STARLIGHT_UNSIGNED_MAR,
    sha256: await digestFile(file, "SHA-256"),
    sha512: await digestFile(file, "SHA-512"),
    size,
  };
}

async function makeProduct(
  root: string,
  version: ReturnType<typeof privateCandidateVersion>,
  mutate?: (app: string) => Promise<void>,
) {
  const app = root + "/floorp";
  await Deno.mkdir(app, { recursive: true });
  await writeFixture(
    app,
    "application.ini",
    `[App]\nName=Floorp\nVendor=Ablaze\nProfile=Floorp-Starlight\nRemotingName=floorp-starlight\nBuildID=${buildId}\nVersion=162.0\n[AppUpdate]\nURL=https://%NORA_UPDATE_HOST%update.xml\n`,
  );
  await writeFixture(
    app,
    "modules/UpdateUtils.sys.mjs",
    bindStarlightRoute(updateSlot, feedUrl),
  );
  await writeFixture(
    app,
    "update-settings.ini",
    "[Settings]\nACCEPTED_MAR_CHANNEL_IDS=floorp-starlight\n",
  );
  await writeFixture(
    app,
    "updater",
    '#!/bin/sh\nif [ "$1" = --floorp-snapshot-mar-channel ]; then printf "Floorp snapshot MAR: \'floorp-starlight\'\\n"; exit 0; fi\nexit 1\n',
    0o755,
  );
  await writeFixture(app, "floorp", "#!/bin/sh\nexit 0\n", 0o755);
  await writeFixture(app, "browser/buildid2", buildId2);
  await writeFixture(app, "noraneko-candidate/noraneko.manifest", "manifest");
  await writeFixture(app, "starlight-version.json", JSON.stringify(version));
  await generatePrecomplete(app);
  if (mutate) await mutate(app);
  return app;
}

async function makeCandidate(
  root: string,
  mutate?: (app: string) => Promise<void>,
) {
  const parsed = pin();
  const version = privateCandidateVersion(parsed, "12.21.6");
  const tree = await Deno.makeTempDir({ prefix: "starlight-test-tree-" });
  try {
    await makeProduct(tree, version, mutate);
    const packageFile = root + "/" + STARLIGHT_PACKAGE;
    const tar = await new Deno.Command("tar", {
      args: ["-cJf", packageFile, "-C", tree, "floorp"],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(tar.success, true, new TextDecoder().decode(tar.stderr));
  } finally {
    await Deno.remove(tree, { recursive: true });
  }
  const packageFile = root + "/" + STARLIGHT_PACKAGE;
  const packageIdentity = {
    filename: STARLIGHT_PACKAGE,
    sha256: await digestFile(packageFile, "SHA-256"),
    size: (await Deno.stat(packageFile)).size,
  };
  const marFile = root + "/" + STARLIGHT_UNSIGNED_MAR;
  const marIdentity = await makeMarFixture(marFile);
  const receipt = createStarlightReceipt(
    parsed,
    source,
    "12.21.6",
    packageIdentity,
    marIdentity,
  );
  await Deno.writeTextFile(
    root + "/" + STARLIGHT_DRAFT_UPDATE_XML,
    starlightDraftUpdateXml(parsed, version, marIdentity),
  );
  await Deno.writeTextFile(
    root + "/" + STARLIGHT_RECEIPT,
    JSON.stringify(receipt, null, 2) + "\n",
  );
  return { parsed, version, packageIdentity, marIdentity, receipt };
}

async function approvalFilePin(file: string) {
  return {
    sha256: await digestFile(file, "SHA-256"),
    size: (await Deno.stat(file)).size,
  };
}

async function candidateApproval(root: string) {
  const marFile = root + "/" + STARLIGHT_UNSIGNED_MAR;
  return {
    schema: STARLIGHT_APPROVAL_SCHEMA,
    receipt: await approvalFilePin(root + "/" + STARLIGHT_RECEIPT),
    artifacts: {
      package: await approvalFilePin(root + "/" + STARLIGHT_PACKAGE),
      unsignedMar: {
        ...await approvalFilePin(marFile),
        sha512: await digestFile(marFile, "SHA-512"),
      },
      draftUpdateXml: await approvalFilePin(
        root + "/" + STARLIGHT_DRAFT_UPDATE_XML,
      ),
    },
  };
}

function flippedDigest(digest: string) {
  return (digest[0] === "0" ? "1" : "0") + digest.slice(1);
}

const canRunTar = Deno.build.os === "linux" &&
  (await Deno.permissions.query({ name: "run", command: "tar" })).state ===
    "granted";

Deno.test({
  name:
    "verification accepts only the exact private Starlight artifact set and product identity",
  ignore: !canRunTar,
  async fn() {
    const root = await Deno.makeTempDir();
    try {
      const candidate = root + "/candidate";
      await Deno.mkdir(candidate);
      const { receipt } = await makeCandidate(candidate);
      const approval = await candidateApproval(candidate);
      const verified = await verifyStarlightCandidateDirectory(
        candidate,
        structuredClone(pinValue),
        floorp,
        "12.21.6",
        approval,
        { prove: () => Promise.resolve() },
      );
      assertEquals(verified, receipt);
      await assertRejects(() =>
        verifyStarlightCandidateDirectory(
          candidate,
          { ...structuredClone(pinValue), snapshotSequence: "26" },
          floorp,
          "12.21.6",
          approval,
          { prove: () => Promise.resolve() },
        )
      );

      await Deno.writeTextFile(
        candidate + "/" + STARLIGHT_RECEIPT,
        JSON.stringify({ ...receipt, publicationAuthorized: true }, null, 2) +
          "\n",
      );
      await assertRejects(() =>
        verifyStarlightCandidateDirectory(
          candidate,
          structuredClone(pinValue),
          floorp,
          "12.21.6",
          approval,
          {
            prove: () => Promise.resolve(),
          },
        )
      );
      await Deno.writeTextFile(
        candidate + "/" + STARLIGHT_RECEIPT,
        JSON.stringify(receipt, null, 2) + "\n",
      );
      await Deno.writeTextFile(candidate + "/extra", "unexpected");
      await assertRejects(() =>
        verifyStarlightCandidateDirectory(
          candidate,
          structuredClone(pinValue),
          floorp,
          "12.21.6",
          approval,
          {
            prove: () => Promise.resolve(),
          },
        )
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test("Starlight updater probe runs with the product library path", async () => {
  const root = await Deno.makeTempDir();
  try {
    const app = root + "/floorp";
    await Deno.mkdir(app, { recursive: true });
    await writeFixture(
      app,
      "updater",
      '#!/bin/sh\nif [ "$LD_LIBRARY_PATH" != "' + app + '" ]; then\n' +
        'echo "missing product library path" >&2\nexit 1\nfi\n' +
        'if [ "$1" = --floorp-snapshot-mar-channel ]; then ' +
        "printf \"Floorp snapshot MAR: 'floorp-starlight'\\n\"; exit 0; fi\n" +
        "exit 1\n",
      0o755,
    );
    await probeStarlightUpdater(app);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test({
  name: "approved verification executes the updater probe and app proof once",
  ignore: !canRunTar,
  async fn() {
    const root = await Deno.makeTempDir();
    try {
      await makeCandidate(root);
      const approval = await candidateApproval(root);
      let probes = 0;
      let proofs = 0;
      await verifyStarlightCandidateDirectory(
        root,
        structuredClone(pinValue),
        floorp,
        "12.21.6",
        approval,
        {
          probe: async (app) => {
            probes += 1;
            await probeStarlightUpdater(app);
          },
          prove: () => {
            proofs += 1;
            return Promise.resolve();
          },
        },
      );
      assertEquals({ probes, proofs }, { probes: 1, proofs: 1 });
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "verification rejects a self-consistent unapproved candidate before any execution",
  ignore: !canRunTar,
  async fn() {
    const root = await Deno.makeTempDir();
    try {
      const approvedCandidate = root + "/approved";
      const unapprovedCandidate = root + "/unapproved";
      await Deno.mkdir(approvedCandidate);
      await Deno.mkdir(unapprovedCandidate);
      await makeCandidate(approvedCandidate);
      const approval = await candidateApproval(approvedCandidate);
      await makeCandidate(unapprovedCandidate, async (app) => {
        await writeFixture(
          app,
          "updater",
          '#!/bin/sh\nif [ "$1" = --floorp-snapshot-mar-channel ]; then\n' +
            `echo ran >> '${root}/updater-ran'\n` +
            "printf \"Floorp snapshot MAR: 'floorp-starlight'\\n\"\n" +
            "exit 0\nfi\nexit 1\n",
          0o755,
        );
      });
      let probes = 0;
      let proofs = 0;
      await assertRejects(() =>
        verifyStarlightCandidateDirectory(
          unapprovedCandidate,
          structuredClone(pinValue),
          floorp,
          "12.21.6",
          approval,
          {
            probe: () => {
              probes += 1;
              return Promise.resolve();
            },
            prove: () => {
              proofs += 1;
              return Promise.resolve();
            },
          },
        )
      );
      assertEquals({ probes, proofs }, { probes: 0, proofs: 0 });
      await assertRejects(
        () => Deno.lstat(root + "/updater-ran"),
        Deno.errors.NotFound,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "missing or mismatched approval pins fail closed before probe or app execution",
  ignore: !canRunTar,
  async fn() {
    const root = await Deno.makeTempDir();
    try {
      await makeCandidate(root);
      const approval = await candidateApproval(root);
      const missingPackage = structuredClone(approval) as {
        artifacts: Record<string, unknown>;
      };
      delete missingPackage.artifacts.package;
      const wrongReceipt = structuredClone(approval);
      wrongReceipt.receipt.sha256 = flippedDigest(wrongReceipt.receipt.sha256);
      const wrongPackage = structuredClone(approval);
      wrongPackage.artifacts.package.sha256 = flippedDigest(
        wrongPackage.artifacts.package.sha256,
      );
      const wrongMar = structuredClone(approval);
      wrongMar.artifacts.unsignedMar.sha256 = flippedDigest(
        wrongMar.artifacts.unsignedMar.sha256,
      );
      wrongMar.artifacts.unsignedMar.sha512 = flippedDigest(
        wrongMar.artifacts.unsignedMar.sha512,
      );
      const wrongXml = structuredClone(approval);
      wrongXml.artifacts.draftUpdateXml.sha256 = flippedDigest(
        wrongXml.artifacts.draftUpdateXml.sha256,
      );
      for (
        const candidateApprovalValue of [
          undefined,
          null,
          {},
          missingPackage,
          wrongReceipt,
          wrongPackage,
          wrongMar,
          wrongXml,
        ]
      ) {
        let probes = 0;
        let proofs = 0;
        await assertRejects(() =>
          verifyStarlightCandidateDirectory(
            root,
            structuredClone(pinValue),
            floorp,
            "12.21.6",
            candidateApprovalValue,
            {
              probe: () => {
                probes += 1;
                return Promise.resolve();
              },
              prove: () => {
                proofs += 1;
                return Promise.resolve();
              },
            },
          )
        );
        assertEquals({ probes, proofs }, { probes: 0, proofs: 0 });
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "static verification validates the fixture without executing the updater",
  ignore: !canRunTar,
  async fn() {
    const root = await Deno.makeTempDir();
    try {
      await makeCandidate(root, async (app) => {
        await writeFixture(
          app,
          "updater",
          '#!/bin/sh\nif [ "$1" = --floorp-snapshot-mar-channel ]; then\n' +
            `echo ran >> '${root}/updater-ran'\n` +
            "printf \"Floorp snapshot MAR: 'floorp-starlight'\\n\"\n" +
            "exit 0\nfi\nexit 1\n",
          0o755,
        );
      });
      const approval = await candidateApproval(root);
      const verified = await verifyStarlightCandidateDirectoryStatic(
        root,
        structuredClone(pinValue),
        floorp,
        "12.21.6",
        approval,
      );
      assertEquals(verified.channel, "starlight");
      await assertRejects(
        () => Deno.lstat(root + "/updater-ran"),
        Deno.errors.NotFound,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "verification rejects update-disabled, wrong-channel, and wrong-version packaged trees",
  ignore: !canRunTar,
  async fn() {
    for (
      const mutate of [
        async (app: string) => {
          await writeFixture(
            app,
            "distribution/policies.json",
            JSON.stringify({ policies: { DisableAppUpdate: true } }),
          );
        },
        async (app: string) => {
          await writeFixture(
            app,
            "update-settings.ini",
            "[Settings]\nACCEPTED_MAR_CHANNEL_IDS=floorp-daylight\n",
          );
        },
        async (app: string) => {
          await writeFixture(
            app,
            "starlight-version.json",
            JSON.stringify({ flavor: "daylight" }),
          );
        },
        async (app: string) => {
          await writeFixture(app, "updater", "#!/bin/sh\nexit 1\n", 0o755);
        },
        async (app: string) => {
          await writeFixture(app, "unlisted-file", "not in precomplete");
        },
        async (app: string) => {
          await writeFixture(app, "distribution/allowlist.json", "{}");
        },
      ]
    ) {
      const root = await Deno.makeTempDir();
      try {
        await makeCandidate(root, mutate);
        const approval = await candidateApproval(root);
        await assertRejects(() =>
          verifyStarlightCandidateDirectory(
            root,
            structuredClone(pinValue),
            floorp,
            "12.21.6",
            approval,
            {
              prove: () => Promise.resolve(),
            },
          )
        );
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    }
  },
});

Deno.test({
  name:
    "MAR creation uses byte-pinned tools and validates the unsigned Starlight header",
  ignore: !canRunTar,
  async fn() {
    const root = await Deno.makeTempDir();
    try {
      const tools = root + "/input-tools";
      await Deno.mkdir(tools);
      const fixture = root + "/fixture.mar";
      const expected = await makeMarFixture(fixture);
      await writeFixture(tools, "mar", "#!/bin/sh\nexit 0\n", 0o755);
      await writeFixture(tools, "common.sh", "# common\n");
      await writeFixture(
        tools,
        "make_full_update.sh",
        `#!/bin/sh\necho ran >> '${root}/mar-tool-ran'\ncp '${fixture}' "$2"\n`,
      );
      const toolPin = {
        mar: {
          sha256: await digestFile(tools + "/mar", "SHA-256"),
          size: (await Deno.stat(tools + "/mar")).size,
        },
        commonSh: {
          sha256: await digestFile(tools + "/common.sh", "SHA-256"),
          size: (await Deno.stat(tools + "/common.sh")).size,
        },
        makeFullUpdateSh: {
          sha256: await digestFile(tools + "/make_full_update.sh", "SHA-256"),
          size: (await Deno.stat(tools + "/make_full_update.sh")).size,
        },
      };
      const app = root + "/app";
      await Deno.mkdir(app);
      await writeFixture(app, "application.ini", "fixture");
      await writeFixture(app, "precomplete", 'remove "application.ini"\n');
      const output = root + "/" + STARLIGHT_UNSIGNED_MAR;
      const workspace = root + "/work";
      await Deno.mkdir(workspace);
      const result = await createStarlightFullMar({
        app,
        toolsDirectory: tools,
        toolsPin: toolPin,
        output,
        geckoVersion: "162.0",
        workspace,
      });
      assertEquals(result, expected);
      await Deno.remove(root + "/mar-tool-ran");

      await writeFixture(tools, "common.sh", "# changed\n");
      const changedOutputRoot = root + "/changed-output";
      await Deno.mkdir(changedOutputRoot);
      await assertRejects(() =>
        createStarlightFullMar({
          app,
          toolsDirectory: tools,
          toolsPin: toolPin,
          output: changedOutputRoot + "/" + STARLIGHT_UNSIGNED_MAR,
          geckoVersion: "162.0",
          workspace,
        })
      );
      await assertRejects(
        () => Deno.lstat(root + "/mar-tool-ran"),
        Deno.errors.NotFound,
      );

      await writeFixture(tools, "common.sh", "# common\n");
      const incompleteApp = root + "/incomplete-app";
      const incompleteWork = root + "/incomplete-work";
      await Deno.mkdir(incompleteApp);
      await Deno.mkdir(incompleteWork);
      await writeFixture(incompleteApp, "application.ini", "fixture");
      await Deno.remove(output);
      await assertRejects(() =>
        createStarlightFullMar({
          app: incompleteApp,
          toolsDirectory: tools,
          toolsPin: toolPin,
          output,
          geckoVersion: "162.0",
          workspace: incompleteWork,
        })
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});
