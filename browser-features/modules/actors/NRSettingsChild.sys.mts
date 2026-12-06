import { createBirpc } from "birpc";
import type {
  NRContextMenuSettingsFunctions,
  NRSettingsAtomicPreferenceFunctions,
  NRSettingsParentFunctions,
  PrefCompareAndSetResult,
  PrefGetParams,
  PrefReadResult,
  PrefSetParams,
} from "../common/defines.ts";
import type { ContextMenuCatalogSnapshot } from "#features-chrome/common/context-menu/types.ts";
import type { NotesStorageFunctions } from "../common/notes-storage-types.ts";
import { HUB_DEV_PAGES } from "#libs/shared/dev-ports/defines.ts";
import { launchDevPorts } from "../common/dev-port-offset.ts";

/** Launch-local dev port resolver (FDH Gate 2 task 2-B): resolves the
 * table names to the ports this launch actually uses (offset-aware). */
const launchDevPort = launchDevPorts();

type SettingsPageParentFunctions =
  & NRSettingsParentFunctions
  & NRSettingsAtomicPreferenceFunctions
  & NRContextMenuSettingsFunctions
  & NotesStorageFunctions;

export class NRSettingsChild extends JSWindowActorChild {
  private static readonly MAX_INSTALL_ATTEMPTS = 200;
  private static readonly INSTALL_RETRY_DELAY_MS = 50;

  rpc: ReturnType<typeof createBirpc> | null = null;
  constructor() {
    super();
  }

  private installPageApi(): boolean {
    const document = this.document;
    const window = this.contentWindow;
    if (
      !document ||
      !window ||
      !(
        launchDevPort.isTrustedPort(document.location.port, HUB_DEV_PAGES) ||
        document.location.href.startsWith("chrome://noraneko-settings/") ||
        document.location.href.split(/[?#]/)[0] === "about:hub"
      )
    ) {
      return false;
    }

    const page = window as unknown as Record<string, unknown>;
    if (typeof page.NRSPing !== "function") {
      Cu.exportFunction(this.NRSPing.bind(this), window, {
        defineAs: "NRSPing",
      });
    }
    if (typeof page.NRSettingsSend !== "function") {
      Cu.exportFunction(this.NRSettingsSend.bind(this), window, {
        defineAs: "NRSettingsSend",
      });
    }
    if (typeof page.NRSettingsRegisterReceiveCallback !== "function") {
      Cu.exportFunction(
        this.NRSettingsRegisterReceiveCallback.bind(this),
        window,
        {
          defineAs: "NRSettingsRegisterReceiveCallback",
        },
      );
    }
    if (typeof page.NROpenExternalLink !== "function") {
      Cu.exportFunction(this.NROpenExternalLink.bind(this), window, {
        defineAs: "NROpenExternalLink",
      });
    }
    return true;
  }

  private retryInstallPageApi(attempt = 0): void {
    if (
      this.installPageApi() ||
      attempt >= NRSettingsChild.MAX_INSTALL_ATTEMPTS
    ) {
      return;
    }
    this.contentWindow?.setTimeout(
      () => this.retryInstallPageApi(attempt + 1),
      NRSettingsChild.INSTALL_RETRY_DELAY_MS,
    );
  }

  actorCreated() {
    console.debug("NRSettingsChild created!");
    this.retryInstallPageApi();
  }
  NRSPing() {
    return true;
  }

  NROpenExternalLink(url: string): void {
    if (typeof url !== "string") {
      return;
    }
    try {
      if (!/^https?:$/i.test(new URL(url).protocol)) return;
    } catch {
      return;
    }
    this.sendQuery("openExternalLink", { url }).catch((error) =>
      console.error("[noraneko] NROpenExternalLink failed", error)
    );
  }

  sendToPage: ((data: string) => void) | null = null;

  NRSettingsSend(data: string) {
    if (this.sendToPage) {
      this.sendToPage(data);
    }
  }

  NRSettingsRegisterReceiveCallback(callback: (data: string) => void) {
    this.rpc = createBirpc<
      Record<PropertyKey, never>,
      SettingsPageParentFunctions
    >(
      {
        getNotesSnapshot: () => this.sendQuery("getNotesSnapshot"),
        readNotesSyncState: (snapshot) =>
          this.sendQuery("readNotesSyncState", { snapshot }),
        writeNotesPref: (value, context, baseValue) =>
          this.sendQuery("writeNotesPref", { value, context, baseValue }),
        getContextMenuCatalog: (): Promise<ContextMenuCatalogSnapshot> => {
          return this.NRSGetContextMenuCatalog();
        },
        getContextMenuCatalogRevision: (): Promise<number> => {
          return this.NRSGetContextMenuCatalogRevision();
        },
        getWebAppLifecycleSettings: () => {
          return this.sendQuery("getWebAppLifecycleSettings");
        },
        getFirefoxSettingsSearchCatalog: () => {
          return this.sendQuery("getFirefoxSettingsSearchCatalog");
        },
        openFirefoxSettings: (paneId: string, groupId?: string) => {
          return this.sendQuery("openFirefoxSettings", { paneId, groupId });
        },
        getBoolPref: (prefName: string): Promise<boolean | null> => {
          return this.NRSPrefGet({ prefName, prefType: "boolean" });
        },
        getIntPref: (prefName: string): Promise<number | null> => {
          return this.NRSPrefGet({ prefName, prefType: "number" });
        },
        getStringPref: (prefName: string): Promise<string | null> => {
          return this.NRSPrefGet({ prefName, prefType: "string" });
        },
        getBoolPrefState: (
          prefName: string,
        ): Promise<PrefReadResult<boolean>> => {
          return this.sendQuery("getBoolPrefState", {
            name: prefName,
          }) as Promise<PrefReadResult<boolean>>;
        },
        getStringPrefState: (
          prefName: string,
        ): Promise<PrefReadResult<string>> => {
          return this.sendQuery("getStringPrefState", {
            name: prefName,
          }) as Promise<PrefReadResult<string>>;
        },
        setBoolPref: (prefName: string, prefValue: boolean): Promise<void> => {
          return this.NRSPrefSet({ prefName, prefValue, prefType: "boolean" });
        },
        setIntPref: (prefName: string, prefValue: number): Promise<void> => {
          return this.NRSPrefSet({ prefName, prefValue, prefType: "number" });
        },
        setStringPref: (prefName: string, prefValue: string): Promise<void> => {
          return this.NRSPrefSet({ prefName, prefValue, prefType: "string" });
        },
        compareAndSetBoolPref: (
          prefName: string,
          expectedValue: boolean | null,
          prefValue: boolean,
        ): Promise<PrefCompareAndSetResult<boolean>> => {
          return this.sendQuery("compareAndSetBoolPref", {
            name: prefName,
            expectedValue,
            prefValue,
          }) as Promise<PrefCompareAndSetResult<boolean>>;
        },
        compareAndSetStringPref: (
          prefName: string,
          expectedValue: string | null,
          prefValue: string,
        ): Promise<PrefCompareAndSetResult<string>> => {
          return this.sendQuery("compareAndSetStringPref", {
            name: prefName,
            expectedValue,
            prefValue,
          }) as Promise<PrefCompareAndSetResult<string>>;
        },
      },
      {
        post: (data) => callback(data),
        on: (callback) => {
          this.sendToPage = callback;
        },
        // these are required when using WebSocket
        serialize: (v) => JSON.stringify(v),
        deserialize: (v) => JSON.parse(v),
      },
    );
  }

  async NRSGetContextMenuCatalog(): Promise<ContextMenuCatalogSnapshot> {
    try {
      return await this.sendQuery(
        "getContextMenuCatalog",
      ) as ContextMenuCatalogSnapshot;
    } catch (error) {
      console.error(
        "[ContextMenuCatalog] Failed to read the catalog through NRSettings:",
        error,
      );
      throw error;
    }
  }

  async NRSGetContextMenuCatalogRevision(): Promise<number> {
    return await this.sendQuery("getContextMenuCatalogRevision") as number;
  }

  async NRSPrefGet(params: {
    prefName: string;
    prefType: "boolean";
  }): Promise<boolean | null>;
  async NRSPrefGet(params: {
    prefName: string;
    prefType: "number";
  }): Promise<number | null>;
  async NRSPrefGet(params: {
    prefName: string;
    prefType: "string";
  }): Promise<string | null>;
  async NRSPrefGet(
    params: PrefGetParams,
  ): Promise<boolean | number | string | null> {
    try {
      let funcName;
      switch (params.prefType) {
        case "boolean":
          funcName = "getBoolPref";
          break;
        case "number":
          funcName = "getIntPref";
          break;
        case "string":
          funcName = "getStringPref";
          break;
        default:
          throw new Error("Invalid pref type");
      }
      return await this.sendQuery(funcName, {
        name: params.prefName,
      });
    } catch (error) {
      console.error("Error in NRSPrefGet:", error);
      // Keep the legacy preference-read bridge fail-soft. Existing settings
      // pages use null to select defaults or an unavailable state. New settings
      // that need typed failures use the explicit preference-state methods.
      return null;
    }
  }

  async NRSPrefSet(params: PrefSetParams) {
    try {
      let funcName;
      switch (params.prefType) {
        case "boolean":
          funcName = "setBoolPref";
          break;
        case "number":
          funcName = "setIntPref";
          break;
        case "string":
          funcName = "setStringPref";
          break;
        default:
          throw new Error("Invalid pref type");
      }
      return await this.sendQuery(funcName, {
        name: params.prefName,
        prefValue: params.prefValue,
      });
    } catch (error) {
      console.error("Error in NRSPrefSet:", error);
      // Keep the legacy preference-write bridge fail-soft. Several existing
      // settings pages intentionally fire-and-forget these writes, so changing
      // this compatibility API to reject would create unhandled promises. New
      // settings that need actionable failures use the typed atomic methods.
      return null;
    }
  }
  handleEvent(_event: Event): void {
    // actorCreated can run before the final document URL is available. Retry
    // after the document insertion/DOMContentLoaded events so HTTP-loaded
    // settings pages always receive their RPC bridge.
    this.retryInstallPageApi();
  }
}
