// SPDX-License-Identifier: MPL-2.0

import { assert } from "@std/assert";
import { FIREFOX_SETTINGS_SEARCH_DATA } from "../../browser-features/modules/common/firefox-settings-search/catalog-data.ts";
import { loadRuntimeLock } from "./runtime_lock.ts";

const catalogPath =
  "browser-features/modules/common/firefox-settings-search/catalog-data.ts";

Deno.test("Firefox settings search catalog matches the locked Runtime", async () => {
  const lock = await loadRuntimeLock();
  const generated = await Deno.readTextFile(catalogPath);
  assert(
    generated.includes(
      `Floorp-Runtime ${lock.source.ref} (${lock.source.commit})`,
    ),
    "catalog-data.ts does not match floorp-runtime.lock.json; run deno task firefox-settings-search:generate",
  );
});

Deno.test("Firefox settings search catalog has safe unique targets", () => {
  const entryIds = new Set<string>();
  let groupCount = 0;
  for (const pane of FIREFOX_SETTINGS_SEARCH_DATA.panes) {
    assert(/^[A-Za-z0-9_-]+$/.test(pane.id), `unsafe pane id: ${pane.id}`);
    assert(pane.l10nId.length > 0, `missing pane l10nId: ${pane.id}`);
    for (const group of pane.groups) {
      groupCount += 1;
      assert(/^[A-Za-z0-9_-]+$/.test(group.id), `unsafe group id: ${group.id}`);
      assert(group.l10nId.length > 0, `missing group l10nId: ${group.id}`);
      assert((group.textL10nIds as readonly string[]).includes(group.l10nId));
      const entryId = `${pane.id}:${group.id}`;
      assert(!entryIds.has(entryId), `duplicate target: ${entryId}`);
      entryIds.add(entryId);
    }
  }
  assert(groupCount > 0, "catalog has no groups");
  for (const paneId of ["home", "ai", "experimental"]) {
    assert(
      FIREFOX_SETTINGS_SEARCH_DATA.panes.some((pane) => pane.id === paneId),
      `missing major settings category: ${paneId}`,
    );
  }
  for (
    const target of [
      "search:firefoxSuggest",
      "permissionsData:dataCollection",
      "passwordsAutofill:payments",
      "passwordsAutofill:addresses",
      "passwordsAutofill:personalInfo",
    ]
  ) {
    assert(entryIds.has(target), `missing extracted settings group: ${target}`);
  }
});
