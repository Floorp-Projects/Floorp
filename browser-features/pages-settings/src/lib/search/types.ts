import type { LucideIcon } from "lucide-react";

/** Static definition for an individual searchable Floorp Hub field. */
export interface SettingFieldDefinition {
  /** Stable field identifier used by deep links and search results. */
  id: string;
  /** Floorp Hub route containing the field. */
  route: string;
  /** Translation key for the field title. */
  titleKey: string;
  /** Optional translation key for the field description. */
  descriptionKey?: string;
}

/** Static definition for a searchable Floorp Hub section. */
export interface SectionDefinition {
  /** Stable section identifier. */
  id: string;
  /** Floorp Hub route for the section. */
  route: string;
  /** Translation key for the section title. */
  titleKey: string;
  /** Optional translation key for the section description. */
  descriptionKey?: string;
  /** Optional icon shown with the search result. */
  icon?: LucideIcon;
  /** Sorting priority used when no search query is present. */
  priority: number;
  /** Translation resource key indexed as section body text. */
  textKey: string;
}

/** Normalized document consumed by the Floorp Hub settings search UI. */
export interface SettingsSearchDocument {
  /** Stable search document identifier. */
  id: string;
  /** Internal route or external settings target descriptor. */
  route: string;
  /** Localized title shown in the result. */
  title: string;
  /** Optional icon shown with the result. */
  icon?: LucideIcon;
  /** Sorting priority used when no search query is present. */
  priority: number;
  /** Searchable localized body text. */
  textContent: string;
  /** Short preview shown below the title. */
  preview: string;
  /** Normalized title used for matching. */
  normalizedTitle: string;
  /** Normalized body text used for matching. */
  normalizedText: string;
  /** Localized category label shown for item-level results. */
  categoryTitle?: string;
  /** Whether the document belongs to Floorp Hub or Firefox settings. */
  source?: "floorp" | "firefox";
  /** Firefox preferences target for external settings results. */
  firefoxSettings?: {
    /** Firefox preferences pane identifier. */
    paneId: string;
    /** Optional Firefox preferences group identifier. */
    groupId?: string;
  };
}
