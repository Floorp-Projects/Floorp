// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  applyQueryTemplate,
  applyUrlTemplate,
  validateHttpInputTemplate,
  validateInputTemplate,
} from "../temporary/template.ts";
import { classifyClipboardText, fixupUrlInput } from "../temporary/input.ts";
import { TemporaryWebPanelRegistryStore } from "#modules/common/temporary-web-panel-types.ts";

function testUrlTemplateRawAndEncoded(): void {
  assertEquals(
    applyUrlTemplate(
      "https://web.archive.org/web/*/{url}",
      "https://example.com/a b",
    ),
    "https://web.archive.org/web/*/https://example.com/a b",
    "raw URL token should not be encoded",
  );
  assertEquals(
    applyUrlTemplate(
      "https://example.test/?u={urlEncoded}",
      "https://example.com/a b",
    ),
    "https://example.test/?u=https%3A%2F%2Fexample.com%2Fa%20b",
    "encoded URL token should use encodeURIComponent",
  );
  assertEquals(
    applyUrlTemplate("", "https://example.com/"),
    "https://example.com/",
    "empty template should return the input",
  );
  assertEquals(
    applyUrlTemplate(
      "https://example.test/?u={url}",
      "https://example.com/?x=$&{urlEncoded}$`",
    ),
    "https://example.test/?u=https://example.com/?x=$&{urlEncoded}$`",
    "raw input must be inserted literally without replacement patterns or reprocessing",
  );
  assertEquals(
    applyQueryTemplate(
      "https://example.test/?q={query}",
      "{queryEncoded} $& $`",
    ),
    "https://example.test/?q={queryEncoded} $& $`",
    "raw query input must not be treated as another template token",
  );
}

function testTemplateValidation(): void {
  assertEquals(
    validateInputTemplate("https://example.test/", "{url}", "{urlEncoded}"),
    "missing-token",
    "template without a token should be rejected",
  );
  assertEquals(
    validateInputTemplate("https://example.test/{url", "{url}", "{urlEncoded}"),
    "unclosed-token",
    "unclosed token should be rejected",
  );
  assertEquals(
    validateInputTemplate(
      "https://example.test/{input}",
      "{url}",
      "{urlEncoded}",
    ),
    "unknown-token",
    "unknown token should be rejected",
  );
  assertEquals(
    validateHttpInputTemplate(
      "not-a-url-{url}",
      "https://example.com/",
      "{url}",
      "{urlEncoded}",
    ),
    "invalid-url",
    "template whose result is not a URL should be rejected",
  );
  assertEquals(
    validateHttpInputTemplate(
      "ftp://example.test/{urlEncoded}",
      "https://example.com/",
      "{url}",
      "{urlEncoded}",
    ),
    "invalid-url",
    "template whose result is not http or https should be rejected",
  );
  assertEquals(
    validateHttpInputTemplate(
      "https://web.archive.org/web/*/{url}",
      "https://example.com/",
      "{url}",
      "{urlEncoded}",
    ),
    null,
    "valid http template should be accepted",
  );
  assertEquals(
    applyQueryTemplate(
      "https://example.test/?q={queryEncoded}",
      " Floorp ブラウザー ",
    ),
    "https://example.test/?q=%20Floorp%20%E3%83%96%E3%83%A9%E3%82%A6%E3%82%B6%E3%83%BC%20",
    "query template should only encode the marked token",
  );
}

function testClipboardClassification(): void {
  const example = classifyClipboardText(" example.com ");
  assertEquals(example.kind, "url", "example.com should be treated as a URL");
  assert(
    example.kind === "url" && example.value.includes("example.com"),
    "fixed URL should keep the host",
  );

  const localhost = fixupUrlInput("localhost:3000");
  assertEquals(
    localhost,
    "http://localhost:3000/",
    "localhost host:port input should become an http URL",
  );

  const plainText = classifyClipboardText(" Floorp   ブラウザー ");
  assertEquals(
    plainText.kind,
    "text",
    "plain text should be classified as text",
  );
  assertEquals(
    plainText.kind === "text" ? plainText.value : "",
    "Floorp ブラウザー",
    "plain text should become a collapsed search query",
  );
  assertEquals(
    classifyClipboardText("   ").kind,
    "empty",
    "whitespace-only clipboard text should be empty",
  );
}

function testRegistryStore(): void {
  const removedBrowserIds: number[][] = [];
  const registry = new TemporaryWebPanelRegistryStore((browserIds) => {
    removedBrowserIds.push(browserIds);
  });
  const owner = {};
  const instance = {
    id: "temporary-test",
    url: "https://example.com/",
    width: 0,
    userContextId: 0,
    source: "link" as const,
    createdAt: 1,
  };
  registry.register(instance, owner);
  registry.registerBrowserId(instance.id, 42);
  assertEquals(
    registry.get(instance.id)?.url,
    instance.url,
    "registered instance should be readable",
  );
  assertEquals(
    registry.getPanelIdForBrowserId(42),
    instance.id,
    "browserId reverse lookup should work",
  );
  registry.update(instance.id, { width: 500 });
  assertEquals(
    registry.get(instance.id)?.width,
    500,
    "instance should be updateable",
  );

  let closedPanelId = "";
  const unsubscribe = registry.onCloseRequest((panelId) => {
    closedPanelId = panelId;
  });
  registry.notifyCloseRequested(instance.id);
  assertEquals(closedPanelId, instance.id, "close listener should fire");
  unsubscribe();

  registry.removeForOwner(owner);
  assertEquals(
    registry.get(instance.id),
    null,
    "owner cleanup should remove instance",
  );
  assertEquals(
    registry.getPanelIdForBrowserId(42),
    null,
    "owner cleanup should remove browserId mapping",
  );
  assertEquals(
    removedBrowserIds.length,
    1,
    "browserId removal should be published exactly once",
  );
  assertEquals(
    removedBrowserIds[0]?.length,
    1,
    "browserId removal publication should contain one id",
  );
  assertEquals(
    removedBrowserIds[0]?.[0],
    42,
    "browserId removal publication should contain the removed id",
  );
}

export async function runAllTests(): Promise<void> {
  await runTests("temporaryWebPanelInput.test.ts", [
    { name: "URL template raw and encoded", fn: testUrlTemplateRawAndEncoded },
    { name: "template validation", fn: testTemplateValidation },
    { name: "clipboard classification", fn: testClipboardClassification },
    { name: "temporary registry store", fn: testRegistryStore },
  ]);
}
