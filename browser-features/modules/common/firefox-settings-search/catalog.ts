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

const PANE_VISIBILITY_PREFS: Record<
  string,
  { prefName: string; visibleWhen: boolean; defaultValue: boolean }
> = {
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

function isVisiblePane(paneId: string): boolean {
  const rule = PANE_VISIBILITY_PREFS[paneId];
  if (!rule) return true;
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

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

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
    const groupTitles = pane.groups.map((group) =>
      textById.get(group.l10nId) ?? ""
    );

    entries.push({
      id: `firefox-settings:pane:${pane.id}`,
      kind: "pane",
      title: paneTitle,
      paneId: pane.id,
      paneTitle,
      textContent: uniqueStrings([paneTitle, ...groupTitles]).join(" "),
      preview: uniqueStrings(groupTitles).slice(0, 3).join(" / ") || paneTitle,
    });

    for (const group of pane.groups) {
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
        textContent: uniqueStrings([groupTitle, paneTitle, ...itemTexts]).join(
          " ",
        ),
        preview: uniqueStrings(itemTexts).slice(0, 3).join(" / ") ||
          paneTitle,
      });
    }
  }
  return entries;
}

export function getFirefoxSettingsSearchCatalog(
  LocalizationCtor: FirefoxLocalizationConstructor,
): Promise<FirefoxSettingsSearchEntry[]> {
  return resolveCatalog(LocalizationCtor);
}
