// SPDX-License-Identifier: MPL-2.0

import type { TemporaryWebPanelConfig } from "#modules/common/temporary-web-panel-types.ts";
import { applyQueryTemplate } from "./template.ts";
import { isHttpOrHttpsURLSpec } from "./input.ts";

interface SearchEngineLike {
  id?: string;
  identifier?: string;
  name: string;
  getSubmission(
    query: string,
    type?: string,
  ): { uri: nsIURI; postData?: unknown };
}

interface SearchServiceLike {
  init(): Promise<void>;
  getVisibleEngines(): Promise<SearchEngineLike[]>;
  getDefault(): Promise<SearchEngineLike>;
  getDefaultPrivate(): Promise<SearchEngineLike>;
}

function isPrivateBrowsingWindow(): boolean {
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  ) as {
    PrivateBrowsingUtils: {
      isWindowPrivate(window: Window): boolean;
    };
  };
  return PrivateBrowsingUtils.isWindowPrivate(
    globalThis as unknown as Window,
  );
}

function getSearchService(): SearchServiceLike {
  return (ChromeUtils.importESModule(
    "moz-src:///toolkit/components/search/SearchService.sys.mjs",
  ) as { SearchService: SearchServiceLike }).SearchService;
}

export interface ResolvedSearchTarget {
  url: string;
  postDataBody?: string;
}

export function extractSearchPostDataBody(
  postData: unknown,
): string | undefined {
  try {
    const mimeStream = postData as { data?: nsIInputStream } | null | undefined;
    const supportsString = mimeStream?.data?.QueryInterface?.(
      Ci.nsISupportsCString,
    ) as { data?: unknown } | undefined;
    return typeof supportsString?.data === "string"
      ? supportsString.data
      : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveSearchTarget(
  query: string,
  config: TemporaryWebPanelConfig,
): Promise<ResolvedSearchTarget | null> {
  if (!query.trim()) {
    return null;
  }

  if (config.query.mode === "custom") {
    try {
      const url = applyQueryTemplate(config.query.template, query);
      return isHttpOrHttpsURLSpec(url) ? { url } : null;
    } catch {
      return null;
    }
  }

  try {
    const search = getSearchService();
    await search.init();
    let engine = isPrivateBrowsingWindow()
      ? await search.getDefaultPrivate()
      : await search.getDefault();
    if (config.query.mode === "engine" && config.query.engineId) {
      const engines = await search.getVisibleEngines();
      engine = engines.find((candidate) =>
        candidate.id === config.query.engineId ||
        candidate.identifier === config.query.engineId
      ) ?? engine;
    }

    const submission = engine.getSubmission(query, "text/html");
    if (!isHttpOrHttpsURLSpec(submission.uri.spec)) {
      return null;
    }
    return {
      url: submission.uri.spec,
      postDataBody: extractSearchPostDataBody(submission.postData),
    };
  } catch (error) {
    console.error("[TemporaryWebPanel] Failed to resolve search target", error);
    return null;
  }
}
