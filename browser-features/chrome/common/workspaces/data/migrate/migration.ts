import { zFloorp11WorkspacesSchema } from "./old_type.ts";
import type { Floorp11Workspaces, WorkspaceDetail } from "./old_type.ts";
import type { TWorkspace, TWorkspaceID } from "../../utils/type.ts";
import { zWorkspace, zWorkspaceID } from "../../utils/type.ts";
import { WORKSPACE_DATA_PREF_NAME } from "../../utils/workspaces-static-names.ts";
import { isRight } from "fp-ts/Either";

// A valid store from another window is ready, too. Only the unchanged
// first-run destination may be replaced by an asynchronous PF11 import.
export function prepareWorkspaceMigration(
  canInitialize: () => boolean,
  prefs: Pick<
    typeof Services.prefs,
    | "PREF_INVALID"
    | "getPrefType"
    | "getStringPref"
    | "setStringPref"
    | "savePrefFile"
  > = Services.prefs,
) {
  const key = WORKSPACE_DATA_PREF_NAME;
  const read = () =>
    prefs.getPrefType(key) === prefs.PREF_INVALID
      ? null
      : prefs.getStringPref(key);
  if (!canInitialize()) return null;
  const before = read();
  const initial = JSON.stringify({
    defaultID: "00000000-0000-0000-0000-000000000000",
    data: [],
    order: [],
  });
  if (before !== null && before !== initial) return null;

  // A preference getter can synchronously invalidate this migration while
  // still returning the expected bytes. Recheck before each side effect.
  const matches = (value: string | null) =>
    canInitialize() && read() === value && canInitialize();

  return (
    defaultID: TWorkspaceID | null,
    data: ReadonlyMap<TWorkspaceID, TWorkspace>,
    order: readonly TWorkspaceID[],
  ): boolean => {
    if (!defaultID || !data.has(defaultID)) return false;
    for (const value of data.values()) {
      const { userContextId } = value;
      if (
        !zWorkspace.is(value) || !Number.isInteger(userContextId) ||
        userContextId < 0 || userContextId > 0xffffffff
      ) return false;
    }
    // Publish all fields together through the existing preference observer.
    const expected = JSON.stringify({ defaultID, data: [...data], order });
    if (!matches(before)) return false;
    prefs.setStringPref(key, expected);
    if (!matches(expected)) return false;
    prefs.savePrefFile(null as unknown as nsIFile);
    return matches(expected);
  };
}

export function migrateWorkspacesData(
  canInitialize: () => boolean,
): Promise<void> {
  const { SessionStore } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  );
  const { NetUtil } = ChromeUtils.importESModule(
    "resource://gre/modules/NetUtil.sys.mjs",
  );

  return SessionStore.promiseInitialized
    .then(() => {
      return new Promise<void>((resolve, reject) => {
        try {
          // An existing v4 store does not depend on access to PF11. Once
          // an import is needed, only a missing file means first run.
          console.debug("Workspaces migration: start");
          const commit = prepareWorkspaceMigration(canInitialize);
          if (!commit) {
            resolve();
            return;
          }
          const profDir = Services.dirsvc.get("ProfD", Ci.nsIFile);
          profDir.append("Workspaces");
          profDir.append("Workspaces.json");
          if (!profDir.exists()) {
            console.debug(
              "Workspaces migration: Workspaces.json not found, skipping migration",
            );
            resolve();
            return;
          }

          const { fileSize, lastModifiedTime } = profDir;
          const sourceUnchanged = () =>
            profDir.exists() && profDir.fileSize === fileSize &&
            profDir.lastModifiedTime === lastModifiedTime;
          const fileURI = Services.io.newFileURI(profDir);

          NetUtil.asyncFetch(
            { uri: fileURI, loadUsingSystemPrincipal: true },
            (inputStream: unknown, status: unknown) => {
              try {
                if (!Components.isSuccessCode(status as number)) {
                  console.error(
                    "Workspaces migration: failed to read file",
                    status,
                  );
                  reject(new Error("PF11 read failed"));
                  return;
                }
                const raw = NetUtil.readInputStreamToString(
                  inputStream as unknown as object,
                  (inputStream as { available: () => number }).available(),
                );
                console.debug(
                  "Workspaces migration: file read OK, bytes=",
                  raw.length,
                );
                let text: string = raw;
                try {
                  type MinimalUnicodeConverter = {
                    ConvertToUnicode: (s: string) => string;
                    Finish: () => string;
                    charset: string;
                  };
                  const converterFactory = (
                    Components.classes as unknown as Record<
                      string,
                      { createInstance: (iface: unknown) => unknown }
                    >
                  )["@mozilla.org/intl/scriptableunicodeconverter"];
                  const converter = converterFactory.createInstance(
                    Ci.nsIScriptableUnicodeConverter,
                  ) as MinimalUnicodeConverter;
                  converter.charset = "UTF-8";
                  text = converter.ConvertToUnicode(raw);
                  text += converter.Finish();
                  console.debug("Workspaces migration: unicode conversion OK");
                } catch (e: unknown) {
                  console.warn(
                    "Workspaces migration: unicode conversion failed",
                    e,
                  );
                }
                const normalizeLegacyPayload = (payload: unknown): unknown => {
                  if (
                    !payload ||
                    typeof payload !== "object" ||
                    !("windows" in payload)
                  ) {
                    return payload;
                  }
                  const root = payload as {
                    windows?: Record<string, unknown>;
                  };
                  if (!root.windows || typeof root.windows !== "object") {
                    return payload;
                  }

                  for (const windowEntry of Object.values(root.windows)) {
                    if (!windowEntry || typeof windowEntry !== "object") {
                      continue;
                    }
                    const records = windowEntry as Record<string, unknown>;
                    for (const detail of Object.values(records)) {
                      if (!detail || typeof detail !== "object") {
                        continue;
                      }
                      const record = detail as Record<string, unknown>;
                      const defaultWorkspaceValue = record["defaultWorkspace"];
                      if (typeof defaultWorkspaceValue === "string") {
                        if (
                          defaultWorkspaceValue === "true" ||
                          defaultWorkspaceValue === "false"
                        ) {
                          record["defaultWorkspace"] =
                            defaultWorkspaceValue === "true";
                        }
                      }
                      const privateValue =
                        record["isPrivateContainerWorkspace"];
                      if (typeof privateValue === "string") {
                        if (
                          privateValue === "true" ||
                          privateValue === "false"
                        ) {
                          record["isPrivateContainerWorkspace"] =
                            privateValue === "true";
                        }
                      }
                      const rawContextId = record["userContextId"];
                      if (typeof rawContextId === "string") {
                        const parsed = Number.parseInt(rawContextId, 10);
                        if (!Number.isNaN(parsed)) {
                          record["userContextId"] = parsed;
                        } else {
                          delete record["userContextId"];
                        }
                      }
                    }
                  }

                  return payload;
                };

                let oldData: Floorp11Workspaces;
                try {
                  const parseResult = zFloorp11WorkspacesSchema.decode(
                    normalizeLegacyPayload(JSON.parse(text)),
                  );
                  if (!isRight(parseResult)) {
                    throw new Error("Schema validation failed");
                  }
                  oldData = parseResult.right as unknown as Floorp11Workspaces;
                  console.debug(
                    "Workspaces migration: schema parsed OK, windows=",
                    Object.keys(oldData.windows ?? {}).length,
                  );
                } catch {
                  // A parse exception can contain fragments of the input.
                  console.error("Workspaces migration: invalid schema");
                  reject(new Error("Invalid PF11 data"));
                  return;
                }

                const usedWorkspaceIDs = new Set<TWorkspaceID>();
                for (
                  const win of Services.wm.getEnumerator(
                    "navigator:browser",
                  ) as unknown as Iterable<Window>
                ) {
                  try {
                    const tabs = (
                      win as unknown as { gBrowser: { tabs: unknown[] } }
                    ).gBrowser.tabs as unknown[];
                    for (const tab of tabs) {
                      const tabEl = tab as {
                        getAttribute(name: string): string | null;
                      };
                      const wsId: string =
                        tabEl.getAttribute("floorpWorkspaceId") ?? "";
                      const rawWsId = wsId.replace(/[{}]/g, "");
                      const wsParse = zWorkspaceID.decode(rawWsId);
                      if (isRight(wsParse)) {
                        usedWorkspaceIDs.add(wsParse.right);
                      }
                    }
                  } catch (e: unknown) {
                    console.error(
                      "Workspaces migration: error iterating windows",
                      e,
                    );
                  }
                }
                console.debug(
                  "Workspaces migration: usedWorkspaceIDs size=",
                  usedWorkspaceIDs.size,
                );

                const dataMap = new Map<TWorkspaceID, TWorkspace>();
                const orderList: TWorkspaceID[] = [];
                let defaultID: TWorkspaceID | null = null;
                let preferredDefaultFromPreferences: TWorkspaceID | null = null;
                let defaultPickedFromDetail = false;

                for (const winObj of Object.values(oldData.windows)) {
                  for (const [key, entry] of Object.entries(winObj)) {
                    if (key === "preferences") {
                      try {
                        const pref = entry as {
                          selectedWorkspaceId?: string;
                          defaultWorkspace?: string;
                        };
                        const candidateRaw = (
                          pref.selectedWorkspaceId ??
                            pref.defaultWorkspace ??
                            ""
                        ).replace(/[{}]/g, "");
                        if (candidateRaw) {
                          const idParse = zWorkspaceID.decode(candidateRaw);
                          if (
                            isRight(idParse) &&
                            usedWorkspaceIDs.has(idParse.right)
                          ) {
                            preferredDefaultFromPreferences = idParse.right;
                            console.debug(
                              "Workspaces migration: preferred default from preferences=",
                              preferredDefaultFromPreferences,
                            );
                          }
                        }
                      } catch (e: unknown) {
                        console.warn(
                          "Workspaces migration: invalid preferences entry",
                          e,
                        );
                      }
                      continue;
                    }
                    if (!("id" in entry)) {
                      console.warn(
                        "Workspaces migration: unexpected non-detail entry",
                        key,
                        entry,
                      );
                      continue;
                    }
                    const detail = entry as WorkspaceDetail;
                    const rawId = detail.id.replace(/[{}]/g, "");
                    const idParse = zWorkspaceID.decode(rawId);
                    if (!isRight(idParse)) {
                      console.warn(
                        "Workspaces migration: invalid workspace id",
                        detail.id,
                      );
                      continue;
                    }
                    const idParsed = idParse.right;
                    if (!usedWorkspaceIDs.has(idParsed)) continue;
                    if (!dataMap.has(idParsed)) {
                      dataMap.set(idParsed, {
                        name: detail.name,
                        icon: detail.icon ?? undefined,
                        userContextId: typeof detail.userContextId === "number"
                          ? detail.userContextId
                          : 0,
                        isSelected: null,
                        isDefault: detail.defaultWorkspace,
                      });
                      orderList.push(idParsed);
                      if (detail.defaultWorkspace && !defaultID) {
                        defaultID = idParsed;
                        defaultPickedFromDetail = true;
                      }
                    }
                  }
                }
                console.debug(
                  "Workspaces migration: migrated entries=",
                  dataMap.size,
                  "order size=",
                  orderList.length,
                );

                if (
                  !defaultID &&
                  preferredDefaultFromPreferences &&
                  dataMap.has(preferredDefaultFromPreferences)
                ) {
                  defaultID = preferredDefaultFromPreferences;
                  console.debug(
                    "Workspaces migration: default selected from preferences",
                  );
                }

                if (!defaultID && orderList.length > 0) {
                  defaultID = orderList[0];
                  console.debug(
                    "Workspaces migration: default selected by fallback (first order)",
                  );
                }
                if (
                  !sourceUnchanged() || !commit(defaultID, dataMap, orderList)
                ) {
                  resolve();
                  return;
                }
                console.debug(
                  "Workspaces migration: store updated (default from detail=",
                  defaultPickedFromDetail,
                  ") defaultID=",
                  defaultID,
                  "",
                );

                try {
                  if (!sourceUnchanged() || !canInitialize()) {
                    resolve();
                    return;
                  }
                  profDir.remove(false);
                  console.debug(
                    "Workspaces migration: removed old Workspaces.json",
                  );
                } catch (e: unknown) {
                  console.warn(
                    "Workspaces migration: failed to remove old Workspaces.json",
                    e,
                  );
                }
                resolve();
              } catch (e: unknown) {
                reject(e);
              }
            },
          );
        } catch (e: unknown) {
          reject(e);
        }
      });
    })
    .catch(() => {
      // Startup releases the document lease on rejection. Resolving here
      // would let the empty destination create a default over a failed read.
      throw new Error("Workspaces migration unavailable");
    });
}
