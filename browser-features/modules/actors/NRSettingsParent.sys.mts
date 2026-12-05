// Open a URL in a new tab from the browser window. A plain <a target="_blank">
// click inside a system-principal about page (about:hub) opens about:blank, so
// the page routes external links here instead. See Floorp issue #2787.
function openExternalLinkInBrowser(
  actor: NRSettingsParent,
  url: string,
): boolean {
  try {
    const uri = Services.io.newURI(url);
    if (!uri.schemeIs("http") && !uri.schemeIs("https")) {
      return false;
    }
    const browser = actor.browsingContext?.top?.embedderElement;
    // `ownerGlobal` is not defined on the <browser> element in this build, so
    // walk to the chrome window through its document instead.
    const win = browser?.ownerDocument?.defaultView as
      | (Window & {
        openTrustedLinkIn?: (
          url: string,
          where: string,
          options: {
            triggeringPrincipal: unknown;
            relatedToCurrent: boolean;
            allowInheritPrincipal: boolean;
          },
        ) => void;
      })
      | undefined;
    if (!win || typeof win.openTrustedLinkIn !== "function") {
      return false;
    }
    win.openTrustedLinkIn(uri.spec, "tab", {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      relatedToCurrent: true,
      // Never let the new content tab inherit the system principal.
      allowInheritPrincipal: false,
    });
    return true;
  } catch (error) {
    console.error("[noraneko] openExternalLinkInBrowser failed", error);
    return false;
  }
}

//TODO: make reject when the name is invalid
import type { ContextMenuCatalogSnapshot } from "#features-chrome/common/context-menu/types.ts";
import type {
  NotesPreferenceSnapshot,
  NotesStorageService,
  NotesSyncContext,
} from "../common/notes-storage-types.ts";
import { HUB_DEV_PAGES } from "#libs/shared/dev-ports/defines.ts";
import { launchDevPorts } from "../common/dev-port-offset.ts";
import { getFirefoxSettingsSearchCatalog } from "../common/firefox-settings-search/catalog.ts";
import type { FirefoxLocalizationConstructor } from "../common/firefox-settings-search/types.ts";

/** Launch-local dev port resolver (FDH Gate 2 task 2-B): resolves the
 * table names to the ports this launch actually uses (offset-aware). */
const launchDevPort = launchDevPorts();

interface ContextMenuCatalogServiceModule {
  ContextMenuCatalogService: {
    refresh(): ContextMenuCatalogSnapshot;
    getRevision(): number;
  };
}

const { ContextMenuCatalogService } = ChromeUtils.importESModule(
  "resource://noraneko/modules/context-menu/ContextMenuCatalogService.sys.mjs",
) as ContextMenuCatalogServiceModule;

const { FloorpNotesStorage } = ChromeUtils.importESModule(
  "resource://noraneko/modules/notes/FloorpNotesStorage.sys.mjs",
) as { FloorpNotesStorage: NotesStorageService };

/** Browser-window surface used by Firefox preferences search actions. */
type FirefoxBrowserWindow = Window & {
  Localization?: FirefoxLocalizationConstructor;
  openPreferences?: (
    paneId?: string,
    extraArgs?: { urlParams?: Record<string, string> },
  ) => void;
};

/**
 * Resolves the top-level browser window associated with a settings actor.
 *
 * @param actor Settings parent actor requesting the window.
 * @returns The associated browser window, or null when unavailable.
 */
function browserWindowForActor(
  actor: NRSettingsParent,
): FirefoxBrowserWindow | null {
  const topChromeWindow = actor.browsingContext?.topChromeWindow as
    | FirefoxBrowserWindow
    | undefined;
  if (topChromeWindow) return topChromeWindow;
  const browser = actor.browsingContext?.top?.embedderElement;
  return (browser?.ownerDocument?.defaultView as
    | FirefoxBrowserWindow
    | undefined) ??
    null;
}

/**
 * Validates a pane or group identifier before passing it to Firefox preferences.
 *
 * @param value Untrusted actor message value.
 * @returns Whether the value is a safe preferences target identifier.
 */
function validFirefoxSettingsTargetPart(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);
}

export class NRSettingsParent extends JSWindowActorParent {
  constructor() {
    super();
  }
  // deno-lint-ignore require-await
  async receiveMessage(
    message: { name: string; data?: unknown },
  ): Promise<unknown> {
    const data = message.data as Record<string, unknown> | undefined;
    switch (message.name) {
      case "getNotesSnapshot":
        return FloorpNotesStorage.getSnapshot();
      case "readNotesSyncState":
        return FloorpNotesStorage.readSyncState(
          data?.snapshot as NotesPreferenceSnapshot,
        );
      case "writeNotesPref":
        if (typeof data?.value !== "string") {
          throw new TypeError("Invalid Notes value");
        }
        return FloorpNotesStorage.writeLocal(
          data.value,
          data.context as NotesSyncContext | undefined,
          data.baseValue as string | null | undefined,
        );
      case "getContextMenuCatalog":
        return ContextMenuCatalogService.refresh();
      case "getContextMenuCatalogRevision":
        return ContextMenuCatalogService.getRevision();
      case "openExternalLink": {
        const url = data && typeof data.url === "string" ? data.url : null;
        const context = this.browsingContext;
        const manager = this.manager;
        const uri = manager?.documentURI;
        const isSettingsPage = !!uri && (
          (uri.schemeIs("chrome") && uri.host === "noraneko-settings") ||
          uri.spec.split(/[?#]/)[0] === "about:hub" ||
          (uri.schemeIs("http") &&
            (uri.host === "localhost" || uri.host === "127.0.0.1") &&
            launchDevPort.isTrustedPort(uri.port, HUB_DEV_PAGES))
        );
        if (
          url && isSettingsPage && context && !context.parent &&
          context.currentWindowGlobal === manager
        ) {
          openExternalLinkInBrowser(this, url);
        }
        break;
      }
      case "getWebAppLifecycleSettings": {
        const { NativeAppRuntime } = ChromeUtils.importESModule(
          "resource://noraneko/modules/pwa/NativeAppRuntime.sys.mjs",
        );
        const { AppLifecycle } = ChromeUtils.importESModule(
          "resource://noraneko/modules/pwa/AppLifecycle.sys.mjs",
        );
        NativeAppRuntime.isAvailable();
        return AppLifecycle.getSettings();
      }
      case "getFirefoxSettingsSearchCatalog": {
        const win = browserWindowForActor(this);
        if (!win?.Localization) return [];
        return getFirefoxSettingsSearchCatalog(win.Localization);
      }
      case "openFirefoxSettings": {
        const paneId = validFirefoxSettingsTargetPart(data?.paneId)
          ? data.paneId
          : null;
        const groupId = validFirefoxSettingsTargetPart(data?.groupId)
          ? data.groupId
          : undefined;
        const win = browserWindowForActor(this);
        if (!paneId || typeof win?.openPreferences !== "function") {
          return false;
        }
        win.openPreferences(paneId, {
          urlParams: groupId ? { floorpSettingGroup: groupId } : undefined,
        });
        return true;
      }
      case "getBoolPref": {
        const name = data && typeof data.name === "string" ? data.name : null;
        if (!name) return null;
        if (Services.prefs.getPrefType(name) != Services.prefs.PREF_BOOL) {
          return null;
        }
        return Services.prefs.getBoolPref(name);
      }
      case "getIntPref": {
        const name = data && typeof data.name === "string" ? data.name : null;
        if (!name) return null;
        if (Services.prefs.getPrefType(name) != Services.prefs.PREF_INT) {
          return null;
        }
        return Services.prefs.getIntPref(name);
      }
      case "getStringPref": {
        const name = data && typeof data.name === "string" ? data.name : null;
        if (!name) return null;
        if (name === "floorp.browser.note.memos") {
          return FloorpNotesStorage.getSnapshot().value;
        }
        if (Services.prefs.getPrefType(name) != Services.prefs.PREF_STRING) {
          return null;
        }
        return Services.prefs.getStringPref(name);
      }
      case "getBoolPrefState": {
        const name = data && typeof data.name === "string" ? data.name : null;
        if (!name) throw new TypeError("Invalid boolean preference read");
        const currentType = Services.prefs.getPrefType(name);
        return {
          value: currentType === Services.prefs.PREF_BOOL
            ? Services.prefs.getBoolPref(name)
            : null,
          typeMismatch: currentType !== Services.prefs.PREF_INVALID &&
            currentType !== Services.prefs.PREF_BOOL,
        };
      }
      case "getStringPrefState": {
        const name = data && typeof data.name === "string" ? data.name : null;
        if (!name) throw new TypeError("Invalid string preference read");
        const currentType = Services.prefs.getPrefType(name);
        return {
          value: currentType === Services.prefs.PREF_STRING
            ? Services.prefs.getStringPref(name)
            : null,
          typeMismatch: currentType !== Services.prefs.PREF_INVALID &&
            currentType !== Services.prefs.PREF_STRING,
        };
      }
      case "setBoolPref": {
        {
          const name = data && typeof data.name === "string" ? data.name : null;
          const val = data && typeof data.prefValue === "boolean"
            ? data.prefValue
            : null;
          if (!name || val === null) return null;
          Services.prefs.setBoolPref(name, val);
        }
        break;
      }
      case "setIntPref": {
        {
          const name = data && typeof data.name === "string" ? data.name : null;
          const val = data && typeof data.prefValue === "number"
            ? data.prefValue
            : null;
          if (!name || val === null) return null;
          Services.prefs.setIntPref(name, val);
        }
        break;
      }
      case "setStringPref": {
        {
          const name = data && typeof data.name === "string" ? data.name : null;
          const val = data && typeof data.prefValue === "string"
            ? data.prefValue
            : null;
          if (!name || val === null) return null;
          if (name === "floorp.browser.note.memos") {
            FloorpNotesStorage.writeLocal(val);
          } else Services.prefs.setStringPref(name, val);
        }
        break;
      }
      case "compareAndSetBoolPref": {
        const name = data && typeof data.name === "string" ? data.name : null;
        const expectedValue = data?.expectedValue;
        const prefValue = data?.prefValue;
        if (
          !name ||
          (expectedValue !== null && typeof expectedValue !== "boolean") ||
          typeof prefValue !== "boolean"
        ) {
          throw new TypeError("Invalid boolean preference comparison");
        }
        const currentType = Services.prefs.getPrefType(name);
        if (
          currentType !== Services.prefs.PREF_INVALID &&
          currentType !== Services.prefs.PREF_BOOL
        ) {
          return { updated: false, currentValue: null, typeMismatch: true };
        }
        const currentValue = currentType === Services.prefs.PREF_BOOL
          ? Services.prefs.getBoolPref(name)
          : null;
        if (currentValue !== expectedValue) {
          return { updated: false, currentValue };
        }
        Services.prefs.setBoolPref(name, prefValue);
        return { updated: true, currentValue: prefValue };
      }
      case "compareAndSetStringPref": {
        const name = data && typeof data.name === "string" ? data.name : null;
        const expectedValue = data?.expectedValue;
        const prefValue = data?.prefValue;
        if (
          !name ||
          (expectedValue !== null && typeof expectedValue !== "string") ||
          typeof prefValue !== "string"
        ) {
          throw new TypeError("Invalid string preference comparison");
        }
        const currentType = Services.prefs.getPrefType(name);
        if (
          currentType !== Services.prefs.PREF_INVALID &&
          currentType !== Services.prefs.PREF_STRING
        ) {
          return { updated: false, currentValue: null, typeMismatch: true };
        }
        const currentValue = currentType === Services.prefs.PREF_STRING
          ? Services.prefs.getStringPref(name)
          : null;
        if (currentValue !== expectedValue) {
          return { updated: false, currentValue };
        }
        Services.prefs.setStringPref(name, prefValue);
        return { updated: true, currentValue: prefValue };
      }
    }
  }
}
