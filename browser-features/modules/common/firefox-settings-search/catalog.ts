// SPDX-License-Identifier: MPL-2.0
import { FIREFOX_SETTINGS_SEARCH_DATA } from "./catalog-data.ts";
import type {
  FirefoxL10nMessage,
  FirefoxLocalizationConstructor,
  FirefoxSettingsSearchEntry,
} from "./types.ts";

const FIREFOX_PREFERENCES_L10N_RESOURCES = [
  "branding/brand.ftl",
  "browser/browser.ftl",
  "browser/preferences/fonts.ftl",
  "browser/preferences/moreFromMozilla.ftl",
  "browser/preferences/preferences.ftl",
  "toolkit/branding/brandings.ftl",
  "toolkit/firefoxlabs/features.ftl",
  "toolkit/global/mozPageHeader.ftl",
  "preview/smartTabGroups.ftl",
  "preview/privacyPreferences.ftl",
  "browser/ipProtection.ftl",
  "browser/aiFeatures.ftl",
  "browser/aboutDialog.ftl",
  "browser/backupSettings.ftl",
  "browser/genai.ftl",
  "browser/search.ftl",
  "browser/preferences/browserIcon.ftl",
  "browser/preferences/clearSiteData.ftl",
  "browser/preferences/colors.ftl",
  "browser/preferences/connection.ftl",
  "browser/preferences/formAutofill.ftl",
  "browser/preferences/languages.ftl",
  "browser/preferences/permissions.ftl",
  "browser/preferences/selectBookmark.ftl",
  "browser/preferences/siteDataSettings.ftl",
  "browser/sanitize.ftl",
  "browser/translations.ftl",
  "preview/enUS-searchFeatures.ftl",
  "security/certificates/certManager.ftl",
  "security/certificates/deviceManager.ftl",
  "toolkit/updates/history.ftl",
  "toolkit/global/profileSelection.ftl",
];

const ATTRIBUTE_PRIORITY = [
  "label",
  "heading",
  "aria-label",
  "title",
  "description",
  "message",
];

type VisibilityRule = {
  prefName: string;
  visibleWhen: boolean;
  defaultValue: boolean;
};

const PANE_VISIBILITY_PREFS: Record<string, VisibilityRule> = {
  ai: {
    prefName: "browser.preferences.aiControls",
    visibleWhen: true,
    defaultValue: false,
  },
  experimental: {
    prefName: "browser.preferences.experimental.hidden",
    visibleWhen: false,
    defaultValue: false,
  },
};

const GROUP_VISIBILITY_PREFS: Record<string, VisibilityRule> = {
  "permissionsData:notificationsEntry": {
    prefName: "browser.preferences.notifications-section.enabled",
    visibleWhen: true,
    defaultValue: false,
  },
};

/**
 * Checks whether a preference-backed visibility rule is currently satisfied.
 *
 * @param rule Boolean preference visibility rule.
 * @returns Whether the controlled UI should appear.
 */
function visibilityRuleMatches(rule: VisibilityRule): boolean {
  const services = (globalThis as {
    Services?: {
      prefs?: {
        getBoolPref(prefName: string, defaultValue?: boolean): boolean;
      };
    };
  }).Services;
  try {
    const value = services?.prefs?.getBoolPref(
      rule.prefName,
      rule.defaultValue,
    );
    return value === undefined || value === rule.visibleWhen;
  } catch {
    return true;
  }
}

/**
 * Checks whether a Firefox preferences pane is exposed in the current runtime.
 *
 * @param paneId Firefox preferences pane identifier.
 * @returns Whether the pane should appear in search results.
 */
function isVisiblePane(paneId: string): boolean {
  const rule = PANE_VISIBILITY_PREFS[paneId];
  return !rule || visibilityRuleMatches(rule);
}

/**
 * Checks whether a Firefox preferences group is exposed in the current runtime.
 *
 * @param paneId Firefox preferences pane identifier.
 * @param groupId Firefox preferences group identifier.
 * @returns Whether the group should appear in search results.
 */
function isVisibleGroup(paneId: string, groupId: string): boolean {
  const rule = GROUP_VISIBILITY_PREFS[`${paneId}:${groupId}`];
  return !rule || visibilityRuleMatches(rule);
}

/**
 * Extracts the most useful display text from a localized Fluent message.
 *
 * @param message Resolved Fluent message, or null when unavailable.
 * @returns Trimmed message text, or an empty string when no text exists.
 */
function messageText(message: FirefoxL10nMessage | null): string {
  if (!message) return "";
  if (typeof message.value === "string" && message.value.trim()) {
    return message.value.trim();
  }
  const attributes = message.attributes ?? [];
  for (const name of ATTRIBUTE_PRIORITY) {
    const attribute = attributes.find((entry) =>
      entry.name === name && entry.value.trim()
    );
    if (attribute) return attribute.value.trim();
  }
  return attributes.find((entry) => entry.value.trim())?.value.trim() ?? "";
}

/**
 * Removes empty and duplicate strings while preserving their original order.
 *
 * @param values Candidate localized strings.
 * @returns Ordered unique non-empty strings.
 */
function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

/**
 * Resolves the generated Firefox settings catalog into localized search entries.
 *
 * Entries whose primary titles cannot be localized are omitted so internal
 * Fluent identifiers never appear in user-facing search results.
 *
 * @param LocalizationCtor Window-exposed Firefox Localization constructor.
 * @returns Localized pane and group entries visible in the current runtime.
 */
async function resolveCatalog(
  LocalizationCtor: FirefoxLocalizationConstructor,
): Promise<FirefoxSettingsSearchEntry[]> {
  const l10n = new LocalizationCtor(FIREFOX_PREFERENCES_L10N_RESOURCES);
  const ids = new Set<string>();
  for (const pane of FIREFOX_SETTINGS_SEARCH_DATA.panes) {
    ids.add(pane.l10nId);
    for (const group of pane.groups) {
      for (const id of group.textL10nIds) ids.add(id);
    }
  }

  const orderedIds = [...ids];
  const messages = await l10n.formatMessages(
    orderedIds.map((id) => ({ id })),
  );
  const textById = new Map<string, string>();
  orderedIds.forEach((id, index) => {
    const text = messageText(messages[index]);
    if (text) textById.set(id, text);
  });

  const entries: FirefoxSettingsSearchEntry[] = [];
  for (const pane of FIREFOX_SETTINGS_SEARCH_DATA.panes) {
    if (!isVisiblePane(pane.id)) continue;
    const paneTitle = textById.get(pane.l10nId);
    if (!paneTitle) continue;
    const visibleGroups = pane.groups.filter((group) =>
      isVisibleGroup(pane.id, group.id)
    );
    const groupTitles = visibleGroups.map((group) =>
      textById.get(group.l10nId) ?? ""
    );

    entries.push({
      id: `firefox-settings:pane:${pane.id}`,
      kind: "pane",
      title: paneTitle,
      paneId: pane.id,
      paneTitle,
      textContent: uniqueStrings(groupTitles).join(" "),
      preview: uniqueStrings(groupTitles).slice(0, 3).join(" / "),
    });

    for (const group of visibleGroups) {
      const groupTitle = textById.get(group.l10nId);
      if (!groupTitle) continue;
      const itemTexts = group.textL10nIds
        .filter((id) => id !== group.l10nId)
        .map((id) => textById.get(id) ?? "")
        .filter(Boolean);
      entries.push({
        id: `firefox-settings:group:${pane.id}:${group.id}`,
        kind: "group",
        title: groupTitle,
        paneId: pane.id,
        paneTitle,
        groupId: group.id,
        ...("subcategory" in group && typeof group.subcategory === "string"
          ? { subcategory: group.subcategory }
          : {}),
        textContent: uniqueStrings([...itemTexts, paneTitle]).join(" "),
        preview: uniqueStrings(itemTexts).slice(0, 3).join(" / "),
      });
    }
  }
  return entries;
}

/**
 * Returns the localized Firefox settings catalog for Floorp Hub search.
 *
 * The catalog is intentionally resolved on every call so browser locale and
 * feature-gate changes are reflected without requiring a browser restart.
 *
 * @param LocalizationCtor Window-exposed Firefox Localization constructor.
 * @returns Localized Firefox settings entries available for search.
 */
export function getFirefoxSettingsSearchCatalog(
  LocalizationCtor: FirefoxLocalizationConstructor,
): Promise<FirefoxSettingsSearchEntry[]> {
  return resolveCatalog(LocalizationCtor);
}
