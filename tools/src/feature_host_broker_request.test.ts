// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertThrows } from "@std/assert";
import { decodeBrokerRequest } from "../../browser-features/modules/modules/feature-host/BrokerRequest.ts";

Deno.test("broker contract errors identify the correction without disclosing the request or suggesting a timer", () => {
  const marker = JSON.stringify({ type: "marker", windowId: "private-value" });
  for (
    const [input, source, code] of [
      [null, null, "INVALID_ARGUMENT"],
      ["invalid private-value", null, "INVALID_ARGUMENT"],
      ["[]", null, "INVALID_ARGUMENT"],
      ["あ".repeat(2731), null, "QUOTA_EXCEEDED"],
      ["x".repeat(8193), null, "QUOTA_EXCEEDED"],
      [marker, null, "PERMISSION_DENIED"],
      [marker, "other", "PERMISSION_DENIED"],
      ['{"type":"register"}', "private-value", "PERMISSION_DENIED"],
    ] as const
  ) {
    const error = assertThrows(() => decodeBrokerRequest(input, source), Error);
    assertEquals({ ...error }, { code, retryable: false });
    assertEquals(error.message.includes("private-value"), false);
    assertEquals("retryAfterMs" in error, false);
  }
  assertEquals(
    decodeBrokerRequest(marker, "private-value"),
    JSON.parse(marker),
  );
});

Deno.test("broker accepts exactly 8192 UTF-8 bytes and rejects one byte more", () => {
  const encoder = new TextEncoder();
  for (const text of ["a".repeat(8100), "あ".repeat(2700), "🍀".repeat(2025)]) {
    const request = { type: "hub.register", descriptor: { text } };
    const json = JSON.stringify(request);
    const boundary = json + " ".repeat(8192 - encoder.encode(json).length);
    assertEquals(encoder.encode(boundary).length, 8192);
    assertEquals(decodeBrokerRequest(boundary), request);
    assertThrows(
      () => decodeBrokerRequest(boundary + " "),
      Error,
      "broker request too large",
    );
  }
});

Deno.test("oversized broker requests are bounded before encoding and parsing", () => {
  const encode = TextEncoder.prototype.encode;
  const parse = JSON.parse;
  let longest = 0;
  let parsed = 0;
  try {
    TextEncoder.prototype.encode = function (value = "") {
      longest = Math.max(longest, value.length);
      return encode.call(this, value);
    };
    JSON.parse = () => {
      parsed++;
      throw new Error("unexpected decode");
    };
    for (const input of ["x".repeat(1_000_000), "あ".repeat(2731)]) {
      assertThrows(
        () => decodeBrokerRequest(input),
        Error,
        "broker request too large",
      );
    }
  } finally {
    TextEncoder.prototype.encode = encode;
    JSON.parse = parse;
  }
  assertEquals(parsed, 0);
  assertEquals(longest > 8192, false);
});

Deno.test("the broker never inspects or coerces non-string inputs", () => {
  let reads = 0;
  const object = new Proxy({}, {
    get() {
      reads++;
      return () => '{"type":"marker","windowId":"fake"}';
    },
  });
  for (const input of [object, null, undefined, 1, true, Symbol(), []]) {
    assertThrows(
      () => decodeBrokerRequest(input),
      Error,
      "invalid broker request",
    );
  }
  assertEquals(reads, 0);
});

Deno.test("the broker rejects malformed JSON and non-record values", () => {
  for (const input of ["", "{", "{}{}", "undefined"]) {
    assertThrows(
      () => decodeBrokerRequest(input),
      Error,
      "invalid broker JSON",
    );
  }
  for (const input of ["null", "true", "3", '"text"', "[]"]) {
    assertThrows(
      () => decodeBrokerRequest(input),
      Error,
      "invalid broker request",
    );
  }
});
