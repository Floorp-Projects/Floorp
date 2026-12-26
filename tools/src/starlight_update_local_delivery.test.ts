// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  STARLIGHT_UPDATE_MAR_PATH,
  type StarlightUpdateFixture,
  startStarlightUpdateFixture,
} from "./starlight_update_fixture.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const syntheticMarBytes = Uint8Array.from(
  { length: 193 },
  (_, index) => (index * 31 + 17) % 256,
);
const syntheticMarSha512 =
  "67a2f4cf7fc1caa84e16fac52135e81837b8730bf1212f87586308841c1234b66b10200cfaa1986a73678d5128adca3a802aee934048fc2cadfcde7fad085628";

function syntheticUpdateXml(
  marUrl: string,
  size = syntheticMarBytes.length,
  hashValue = syntheticMarSha512,
): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<updates>
  <update type="minor" displayVersion="12.9.0-starlight-test" appVersion="148.0" platformVersion="148.0" buildID="20261201000000" appVersion2="12.9.0">
    <patch type="complete" URL="${marUrl}" size="${size}" hashFunction="sha512" hashValue="${hashValue}"/>
  </update>
</updates>
`;
}

interface SyntheticUpdatePatch {
  readonly url: string;
  readonly size: number;
  readonly hashFunction: string;
  readonly hashValue: string;
}

function parseSyntheticUpdatePatch(xml: string): SyntheticUpdatePatch {
  const patchMatch = /<patch\b([^>]*)>/.exec(xml);
  assert(patchMatch !== null, "synthetic update XML contains a patch element");
  const attributes = new Map<string, string>();
  for (const match of patchMatch[1].matchAll(/([A-Za-z]+)="([^"]*)"/g)) {
    attributes.set(match[1], match[2]);
  }
  const url = attributes.get("URL");
  const sizeText = attributes.get("size");
  const hashFunction = attributes.get("hashFunction");
  const hashValue = attributes.get("hashValue");
  assert(
    url !== undefined && sizeText !== undefined &&
      hashFunction !== undefined && hashValue !== undefined,
    "synthetic patch has URL, size, hashFunction, and hashValue",
  );
  const size = Number(sizeText);
  assert(
    Number.isSafeInteger(size) && size >= 0,
    "synthetic patch size is a non-negative safe integer",
  );
  return { url, size, hashFunction, hashValue };
}

async function fetchSyntheticUpdatePatch(
  fixture: StarlightUpdateFixture,
): Promise<SyntheticUpdatePatch> {
  const response = await fetch(fixture.updateXmlUrl);
  assertEquals(response.status, 200);
  const patch = parseSyntheticUpdatePatch(
    decoder.decode(await response.arrayBuffer()),
  );
  assertEquals(
    patch.url,
    fixture.marUrl,
    "delivered XML patch URL is the fixture MAR loopback URL",
  );
  return patch;
}

function startFixture(
  updateXml: (marUrl: string) => string = syntheticUpdateXml,
  chunkDelayMs = 25,
) {
  return startStarlightUpdateFixture({
    updateXml,
    marBytes: syntheticMarBytes,
    chunkBytes: 24,
    chunkDelayMs,
  });
}

function concatenate(
  first: Uint8Array,
  second: Uint8Array,
): Uint8Array {
  const result = new Uint8Array(first.length + second.length);
  result.set(first, 0);
  result.set(second, first.length);
  return result;
}

function assertBytesEqual(
  actual: Uint8Array,
  expected: Uint8Array,
  message: string,
): void {
  assertEquals(actual.length, expected.length, `${message}: length`);
  for (let index = 0; index < expected.length; index++) {
    assertEquals(actual[index], expected[index], `${message}: byte ${index}`);
  }
}

function digestAlgorithm(hashFunction: string): string {
  switch (hashFunction.toLowerCase()) {
    case "sha256":
      return "SHA-256";
    case "sha384":
      return "SHA-384";
    case "sha512":
      return "SHA-512";
    default:
      throw new Error(`unsupported hashFunction: ${hashFunction}`);
  }
}

async function digestHex(
  bytes: Uint8Array,
  hashFunction: string,
): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest(
    digestAlgorithm(hashFunction),
    copy,
  );
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function sha512Hex(bytes: Uint8Array): Promise<string> {
  return await digestHex(bytes, "sha512");
}

async function verifyMarAgainstPatch(
  bytes: Uint8Array,
  patch: SyntheticUpdatePatch,
): Promise<void> {
  if (bytes.length !== patch.size) {
    throw new Error(
      `MAR size mismatch: XML declares ${patch.size}, got ${bytes.length}`,
    );
  }
  const actualHash = await digestHex(bytes, patch.hashFunction);
  if (actualHash !== patch.hashValue.toLowerCase()) {
    throw new Error(
      `MAR hash mismatch: XML declares ${patch.hashValue}, got ${actualHash}`,
    );
  }
}

async function waitFor(
  condition: () => boolean,
  message: string,
): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

Deno.test("starlight update fixture serves exact XML only at the fixed loopback path", async () => {
  const fixture = startFixture();
  try {
    assert(fixture.baseUrl.startsWith("http://127.0.0.1:"));

    const response = await fetch(fixture.updateXmlUrl);
    assertEquals(response.status, 200);
    assertEquals(
      response.headers.get("content-type"),
      "application/xml; charset=utf-8",
    );
    const expectedXml = syntheticUpdateXml(fixture.marUrl);
    assertEquals(
      response.headers.get("content-length"),
      String(encoder.encode(expectedXml).length),
    );
    const xmlText = decoder.decode(await response.arrayBuffer());
    assertEquals(xmlText, expectedXml);
    assertEquals(parseSyntheticUpdatePatch(xmlText), {
      url: fixture.marUrl,
      size: syntheticMarBytes.length,
      hashFunction: "sha512",
      hashValue: syntheticMarSha512,
    });

    const rejectedPaths = [
      "/browser/stable/Linux/x86_64/update.xml",
      "/browser/daylight/Linux/x86_64/update.xml",
      "/browser/stable/Linux/x86_64/floorp-starlight-test.mar",
      "/browser/daylight/Linux/x86_64/floorp-starlight-test.mar",
      "/browser/starlight/Linux/x86_64/other.mar",
      "/browser/starlight/Linux/x86_64/../../../../etc/passwd",
    ];
    for (const path of rejectedPaths) {
      const rejected = await fetch(`${fixture.baseUrl}${path}`);
      assertEquals(rejected.status, 404, `unexpectedly exposed ${path}`);
      await rejected.body?.cancel();
    }
  } finally {
    await fixture.shutdown();
  }
});

Deno.test("starlight MAR transfer resumes after a real interrupted loopback download", async () => {
  const fixture = startFixture();
  try {
    const patch = await fetchSyntheticUpdatePatch(fixture);
    const controller = new AbortController();
    const interrupted = await fetch(patch.url, {
      signal: controller.signal,
    });
    assertEquals(interrupted.status, 200);
    assertEquals(
      interrupted.headers.get("content-type"),
      "application/octet-stream",
    );
    assertEquals(interrupted.headers.get("accept-ranges"), "bytes");
    assertEquals(
      interrupted.headers.get("content-length"),
      String(syntheticMarBytes.length),
    );
    assert(interrupted.body !== null, "MAR response has a body");

    const reader = interrupted.body.getReader();
    const firstRead = await reader.read();
    assert(!firstRead.done, "first MAR chunk arrives before interruption");
    const persistedPrefix = firstRead.value.slice();
    assert(persistedPrefix.length > 0, "interrupted prefix is not empty");
    assert(
      persistedPrefix.length < syntheticMarBytes.length,
      "interrupted prefix is smaller than the MAR",
    );

    controller.abort();
    await waitFor(
      () => fixture.marStreamCancellations >= 1,
      "server did not observe the interrupted MAR stream cancellation",
    );
    reader.releaseLock();

    const rangeHeader = `bytes=${persistedPrefix.length}-`;
    const resumed = await fetch(patch.url, {
      headers: { range: rangeHeader },
    });
    assertEquals(resumed.status, 206);
    assertEquals(
      resumed.headers.get("content-type"),
      "application/octet-stream",
    );
    assertEquals(
      resumed.headers.get("content-range"),
      `bytes ${persistedPrefix.length}-${
        syntheticMarBytes.length - 1
      }/${syntheticMarBytes.length}`,
    );
    assertEquals(
      resumed.headers.get("content-length"),
      String(syntheticMarBytes.length - persistedPrefix.length),
    );
    const resumedBytes = new Uint8Array(await resumed.arrayBuffer());
    const reconstructed = concatenate(persistedPrefix, resumedBytes);
    assertBytesEqual(
      reconstructed,
      syntheticMarBytes,
      "interrupted prefix plus ranged remainder reconstructs the MAR",
    );
    assertEquals(
      await sha512Hex(reconstructed),
      await sha512Hex(syntheticMarBytes),
      "reconstructed MAR SHA-512 matches",
    );
    await verifyMarAgainstPatch(reconstructed, patch);

    const marRanges = fixture.requests
      .filter((record) => record.path === STARLIGHT_UPDATE_MAR_PATH)
      .map((record) => record.range);
    assertEquals(marRanges.slice(0, 2), [null, rangeHeader]);
  } finally {
    await fixture.shutdown();
  }
});

Deno.test("starlight MAR range requests outside the byte stream are rejected with 416", async () => {
  const fixture = startFixture();
  try {
    const patch = await fetchSyntheticUpdatePatch(fixture);
    const response = await fetch(patch.url, {
      headers: { range: `bytes=${syntheticMarBytes.length}-` },
    });
    assertEquals(response.status, 416);
    assertEquals(
      response.headers.get("content-range"),
      `bytes */${syntheticMarBytes.length}`,
    );
    await response.body?.cancel();
  } finally {
    await fixture.shutdown();
  }
});

Deno.test("starlight MAR verification rejects incorrect delivered XML size or hashValue", async () => {
  const wrongHashValue = syntheticMarSha512.startsWith("0")
    ? `1${syntheticMarSha512.slice(1)}`
    : `0${syntheticMarSha512.slice(1)}`;
  const cases = [
    {
      updateXml: (marUrl: string) =>
        syntheticUpdateXml(marUrl, syntheticMarBytes.length + 1),
      message: "MAR size mismatch",
    },
    {
      updateXml: (marUrl: string) =>
        syntheticUpdateXml(
          marUrl,
          syntheticMarBytes.length,
          wrongHashValue,
        ),
      message: "MAR hash mismatch",
    },
  ];

  for (const testCase of cases) {
    const fixture = startFixture(testCase.updateXml, 0);
    try {
      const patch = await fetchSyntheticUpdatePatch(fixture);
      const response = await fetch(patch.url);
      assertEquals(response.status, 200);
      const marBytes = new Uint8Array(await response.arrayBuffer());
      await assertRejects(
        () => verifyMarAgainstPatch(marBytes, patch),
        Error,
        testCase.message,
      );
    } finally {
      await fixture.shutdown();
    }
  }
});
