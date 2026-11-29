import type { ReactNode } from "react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, ExternalLink } from "lucide-react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/common/card.tsx";
import { cn } from "@/lib/utils.ts";
import {
  CONTEXT_MENU_SETTINGS_ROUTE,
  useContextMenuAvailability,
} from "@/lib/experiments/context-menu-availability.tsx";
import {
  buildFirefoxSettingsSearchDocuments,
  buildSearchDocuments,
  normalizeSearchText,
  type SettingsSearchDocument,
} from "@/lib/search/index.tsx";
import { rpc } from "@/lib/rpc/rpc.ts";

/** Ranked settings search result with display metadata. */
interface SearchResult {
  /** Source document being presented. */
  document: SettingsSearchDocument;
  /** Preview or contextual snippet shown in the card. */
  snippet: string;
  /** Whether the strongest match came from the title or body text. */
  matchSource: "title" | "body" | null;
  /** Relative ranking score used for sorting. */
  score: number;
}

/**
 * Reads the current settings search query from the route.
 *
 * @returns Trimmed search query, or an empty string when absent.
 */
function useSearchQuery() {
  const location = useLocation();
  return useMemo(() => {
    const params = new URLSearchParams(location.search);
    return params.get("q")?.trim() ?? "";
  }, [location.search]);
}

/**
 * Escapes user input before using it in a regular expression.
 *
 * @param value Raw user input.
 * @returns Input safe to embed in a RegExp pattern.
 */
function escapeRegExp(value: string) {
  return value.replace(/[-/^$*+?.()|[\]{}]/g, "\\$&");
}

/**
 * Highlights query matches inside localized result text.
 *
 * @param text Text to render.
 * @param query Search query to highlight.
 * @returns React nodes with matching ranges wrapped in `mark` elements.
 */
function highlightText(text: string, query: string): ReactNode {
  if (!query) return text;
  const pattern = escapeRegExp(query);
  if (!pattern) {
    return text;
  }
  const regex = new RegExp(pattern, "ig");
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const [matched] = match;
    const matchStart = match.index;
    if (matchStart > lastIndex) {
      parts.push(text.slice(lastIndex, matchStart));
    }
    parts.push(
      <mark
        key={`${matchStart}-`}
        className="rounded bg-primary/20 px-1 py-0.5 text-base-content"
      >
        {matched}
      </mark>,
    );
    lastIndex = matchStart + matched.length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts.length ? parts : text;
}

/**
 * Extracts a compact result snippet around the first query match.
 *
 * @param text Searchable body text.
 * @param query Search query to center in the snippet.
 * @returns Snippet bounded to a user-readable length.
 */
function extractSnippet(text: string, query: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (!query) {
    return trimmed.length > 160 ? `${trimmed.slice(0, 160).trim()}…` : trimmed;
  }
  const regex = new RegExp(escapeRegExp(query), "i");
  const match = regex.exec(trimmed);
  if (!match) {
    return trimmed.length > 160 ? `${trimmed.slice(0, 160).trim()}…` : trimmed;
  }
  const start = Math.max(0, match.index - 80);
  const end = Math.min(trimmed.length, match.index + match[0].length + 100);
  const snippet = trimmed.slice(start, end).trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < trimmed.length ? "…" : "";
  return `${prefix}${snippet}${suffix}`;
}

/**
 * Matches and ranks settings search documents for a query.
 *
 * @param documents Floorp and Firefox settings search documents.
 * @param query Raw user search query.
 * @returns Ranked search results with display snippets.
 */
function buildSearchResults(
  documents: SettingsSearchDocument[],
  query: string,
): SearchResult[] {
  const normalizedQuery = normalizeSearchText(query);

  if (!normalizedQuery) {
    return documents
      .slice()
      .sort((a, b) => b.priority - a.priority)
      .slice(0, 8)
      .map((document, index) => ({
        document,
        snippet: document.preview,
        matchSource: null,
        score: index,
      }));
  }

  const results: SearchResult[] = [];

  for (const document of documents) {
    const titleIndex = document.normalizedTitle.indexOf(normalizedQuery);
    const textIndex = document.normalizedText.indexOf(normalizedQuery);

    if (titleIndex === -1 && textIndex === -1) {
      continue;
    }

    const matchSource: "title" | "body" =
      titleIndex !== -1 && (titleIndex <= textIndex || textIndex === -1)
        ? "title"
        : "body";

    const snippet = matchSource === "body"
      ? extractSnippet(document.textContent, query) || document.preview
      : document.preview;

    const baseScore = matchSource === "title" ? 0 : 1000;
    const position = matchSource === "title" ? titleIndex : textIndex;
    const priorityScore = document.priority * -20;
    const score = baseScore + (position === -1 ? 0 : position) + priorityScore;

    results.push({
      document,
      snippet: snippet || document.preview,
      matchSource,
      score,
    });
  }

  return results.sort((a, b) =>
    a.score - b.score ||
    b.document.priority - a.document.priority ||
    a.document.title.localeCompare(b.document.title)
  );
}

/**
 * Renders the unified Floorp Hub and Firefox settings search page.
 *
 * @returns Settings search page element.
 */
export default function SearchPage() {
  const { t, i18n } = useTranslation();
  const query = useSearchQuery();
  const contextMenuAvailable = useContextMenuAvailability() === "available";

  const floorpDocuments = useMemo(
    () => buildSearchDocuments(i18n),
    [i18n, i18n.language],
  );
  const [firefoxDocuments, setFirefoxDocuments] = useState<
    SettingsSearchDocument[]
  >([]);

  useEffect(() => {
    let cancelled = false;
    rpc.getFirefoxSettingsSearchCatalog()
      .then((entries) => {
        if (!cancelled) {
          setFirefoxDocuments(buildFirefoxSettingsSearchDocuments(entries));
        }
      })
      .catch((error) => {
        console.error(
          "[SettingsSearch] Failed to load Firefox settings",
          error,
        );
      });
    return () => {
      cancelled = true;
    };
  }, [i18n.language]);

  const documents = useMemo(
    () => [...floorpDocuments, ...firefoxDocuments],
    [floorpDocuments, firefoxDocuments],
  );

  const rankedResults = useMemo(
    () =>
      buildSearchResults(
        documents.filter((document) =>
          contextMenuAvailable ||
          document.source === "firefox" ||
          document.route.split("?")[0] !== CONTEXT_MENU_SETTINGS_ROUTE
        ),
        query,
      ),
    [contextMenuAvailable, documents, query],
  );
  const floorpResults = rankedResults.filter((result) =>
    result.document.source !== "firefox"
  );
  const firefoxResults = rankedResults.filter((result) =>
    result.document.source === "firefox"
  );
  const results = [...floorpResults, ...firefoxResults];

  const hasQuery = normalizeSearchText(query).length > 0;

  return (
    <div className="floorp-settings-page">
      <div className="floorp-page-header">
        <h1 className="floorp-page-heading">{t("pages.search.title")}</h1>
        {hasQuery
          ? (
            <>
              <p className="text-sm text-base-content/80">
                {t("pages.search.resultsFor", { query })}
              </p>
              <p className="text-xs text-base-content/60 mt-1">
                {t("pages.search.searchResultsDescription", { query })}
              </p>
            </>
          )
          : (
            <p className="text-sm text-base-content/70">
              {t("header.searchPlaceholder")}
            </p>
          )}
      </div>

      <div className="space-y-3">
        {results.length === 0 && hasQuery
          ? (
            <div className="pl-6 text-sm text-base-content/70">
              {t("pages.search.noResults")}
            </div>
          )
          : (
            <div className="grid gap-3">
              {results.map((result, index) => {
                const { document, matchSource, snippet } = result;
                const Icon = document.icon;
                const openLabel = t("pages.search.open", {
                  title: document.title,
                });
                const ActionIcon = document.source === "firefox"
                  ? ExternalLink
                  : ArrowRight;

                const card = (
                  <Card className="transition-colors group-hover:border-primary/40 group-hover:bg-base-200/60">
                    <CardHeader className="flex flex-row items-center gap-3">
                      {Icon
                        ? (
                          <Icon
                            className="size-5 text-primary/80"
                            aria-hidden
                          />
                        )
                        : null}
                      <CardTitle
                        as="h3"
                        className="flex-1 text-base md:text-lg"
                      >
                        {highlightText(document.title, hasQuery ? query : "")}
                      </CardTitle>
                      {document.categoryTitle &&
                        document.categoryTitle !== document.title && (
                        <span className="rounded-full border border-base-content/15 px-2 py-0.5 text-xs text-base-content/60">
                          {document.categoryTitle}
                        </span>
                      )}
                      <ActionIcon
                        className="size-4 text-base-content/60"
                        aria-hidden
                      />
                    </CardHeader>
                    {(snippet || (!hasQuery && document.preview)) && (
                      <CardContent className="space-y-2 text-sm text-base-content/70">
                        {hasQuery && matchSource === "body"
                          ? (
                            <div className="space-y-1">
                              <p className="text-xs font-medium uppercase tracking-wide text-base-content/50">
                                {t("pages.search.matchedText")}
                              </p>
                              <p className="text-sm text-base-content/80">
                                {highlightText(snippet, query)}
                              </p>
                            </div>
                          )
                          : snippet
                          ? (
                            <p>
                              {highlightText(snippet, hasQuery ? query : "")}
                            </p>
                          )
                          : null}
                      </CardContent>
                    )}
                  </Card>
                );

                const heading = document.source === "firefox" &&
                    index === floorpResults.length
                  ? (
                    <h2 className="mt-4 border-b border-base-content/10 pb-2 text-sm font-semibold uppercase tracking-wide text-base-content/60">
                      {t("pages.search.firefoxSettingsSection")}
                    </h2>
                  )
                  : null;

                const openFirefoxSettings = () => {
                  const target = document.firefoxSettings;
                  if (!target) return;
                  rpc.openFirefoxSettings(target.paneId, target.groupId).catch(
                    (error) => {
                      console.error(
                        "[SettingsSearch] Failed to open Firefox settings",
                        error,
                      );
                    },
                  );
                };

                const resultCard = document.firefoxSettings
                  ? (
                    <div className="group relative rounded-lg">
                      {card}
                      <button
                        type="button"
                        aria-label={t("pages.search.openFirefoxSettings", {
                          title: document.title,
                        })}
                        className={cn(
                          "absolute inset-0 cursor-pointer rounded-lg focus:outline-none focus-visible:ring-2",
                          "focus-visible:ring-primary/60 focus-visible:ring-offset-2",
                        )}
                        onClick={openFirefoxSettings}
                      />
                    </div>
                  )
                  : (
                    <Link
                      to={document.route}
                      aria-label={openLabel}
                      className={cn(
                        "group block focus:outline-none focus-visible:ring-2",
                        "focus-visible:ring-primary/60 focus-visible:ring-offset-2 rounded-lg",
                      )}
                    >
                      {card}
                    </Link>
                  );

                return (
                  <Fragment key={document.id}>
                    {heading}
                    {resultCard}
                  </Fragment>
                );
              })}
            </div>
          )}

        {!hasQuery && results.length > 0 && (
          <p className="pl-6 text-xs text-base-content/50">
            {t("pages.search.results")}
          </p>
        )}
      </div>
    </div>
  );
}
