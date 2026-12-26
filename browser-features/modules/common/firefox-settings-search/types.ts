// SPDX-License-Identifier: MPL-2.0
/** Localized Firefox settings entry exposed to Floorp Hub search. */
export interface FirefoxSettingsSearchEntry {
  /** Stable search result identifier. */
  id: string;
  /** Whether the entry opens a top-level pane or a group within that pane. */
  kind: "pane" | "group";
  /** Localized title shown in search results. */
  title: string;
  /** Firefox preferences pane identifier passed to `openPreferences`. */
  paneId: string;
  /** Localized title of the containing preferences pane. */
  paneTitle: string;
  /** Firefox preferences group identifier for deep links, when available. */
  groupId?: string;
  /** Optional Firefox preferences subcategory identifier. */
  subcategory?: string;
  /** Searchable localized text for the entry. */
  textContent: string;
  /** Short localized preview shown below the result title. */
  preview: string;
}

/** Shape of a Fluent message resolved by Firefox's Localization API. */
export interface FirefoxL10nMessage {
  /** Message value, when the Fluent message stores text directly. */
  value?: string | null;
  /** Localized message attributes such as `label` or `heading`. */
  attributes?: Array<{ name: string; value: string }> | null;
}

/** Minimal instance surface of Firefox's Localization API used by the catalog. */
export interface FirefoxLocalizationInstance {
  /**
   * Resolves Fluent messages by identifier.
   *
   * @param keys Fluent message identifiers to resolve.
   * @returns Resolved messages in the same order as `keys`.
   */
  formatMessages(
    keys: Array<{ id: string }>,
  ): Promise<Array<FirefoxL10nMessage | null>>;
}

/** Constructor surface of the window-exposed Firefox Localization class. */
export type FirefoxLocalizationConstructor = new (
  resourceIds: string[],
) => FirefoxLocalizationInstance;
