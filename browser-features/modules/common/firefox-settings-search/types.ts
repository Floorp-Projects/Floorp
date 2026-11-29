export interface FirefoxSettingsSearchEntry {
  id: string;
  kind: "pane" | "group";
  title: string;
  paneId: string;
  paneTitle: string;
  groupId?: string;
  subcategory?: string;
  textContent: string;
  preview: string;
}

export interface FirefoxL10nMessage {
  value?: string | null;
  attributes?: Array<{ name: string; value: string }> | null;
}

export interface FirefoxLocalizationInstance {
  formatMessages(
    keys: Array<{ id: string }>,
  ): Promise<Array<FirefoxL10nMessage | null>>;
}

export type FirefoxLocalizationConstructor = new (
  resourceIds: string[],
) => FirefoxLocalizationInstance;
