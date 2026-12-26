import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { DatabaseSync } from "node:sqlite";

const MANAGER_PATCH =
  ".github/patches/floorp-runtime/custom-app-icons-manager.patch";
const BROWSER_ICON_PATCH =
  ".github/patches/floorp-runtime/custom-app-icons-browser-icon.patch";
const APPEARANCE_PATCH =
  ".github/patches/floorp-runtime/custom-app-icons-appearance.patch";

async function addedLines(path: string): Promise<string> {
  return (await Deno.readTextFile(path))
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .join("\n");
}

Deno.test("issue 3264 manager patch preserves selection and never auto-persists disabled", async () => {
  const added = await addedLines(MANAGER_PATCH);

  assert(
    !added.includes("Services.prefs.setBoolPref(PREF_ENABLED, false);"),
    "the shortcut-unavailable path must not recreate the persisted false state",
  );
  assertStringIncludes(
    added,
    "async revert({ preserveSelection = false } = {})",
  );
  assertStringIncludes(
    added,
    "await revertIconOperation({ preserveSelection: true });",
  );
  assertStringIncludes(
    added,
    "preserving custom icon state",
    "temporary shortcut unavailability must be non-destructive",
  );
  assertStringIncludes(
    added,
    "preserving saved state",
    "unknown catalog ids must survive rollback or older-build use",
  );
  assertStringIncludes(
    added,
    "Services.prefs.getBoolPref(PREF_ENABLED, false)",
    "runtime window observers must respect the explicit disabled state",
  );
  assertStringIncludes(
    added,
    "enqueueIconOperation",
    "apply/revert/reconcile operations must be serialized against rapid toggles",
  );
  assertStringIncludes(
    added,
    "const revertIconOperation = CustomIconManager.revert.bind(CustomIconManager);",
    "the internal disabled-state revert must use the bound unqueued operation",
  );
  assertStringIncludes(
    added,
    "isRuntimeIconCurrent",
    "deferred image decoding must not apply stale icon, enabled, or OS-scheme state",
  );
  assertStringIncludes(
    added,
    'Services.prefs.getStringPref(PREF_ICON_ID, "") === id',
    "a decode that finishes after another selection must not overwrite the newer icon",
  );
  assertStringIncludes(
    added,
    "restoreSavedIconOperation",
    "queued restoration must resolve the saved id only after earlier operations finish",
  );
  assertStringIncludes(
    added,
    "await applyIconOperation(id, { persistSelection: false });",
    "queued restoration must use the unqueued apply body without overwriting the synced selection",
  );
  assertStringIncludes(
    added,
    "await maybeCreatePerUserStartMenuShortcutOperation({",
    "explicit application must create the missing per-user Start Menu shortcut through the unqueued internal helper",
  );
  assertStringIncludes(
    added,
    "CustomIconManager.maybeCreatePerUserStartMenuShortcut = function(...args)",
    "startup shortcut creation must be serialized with apply and revert",
  );
  assertStringIncludes(
    added,
    "shortcutIconFile = iconFile;",
    "a shortcut created during recovery must use the selected profile ICO rather than the executable default",
  );
  assertStringIncludes(
    added,
    "shortcutWritePathsEqual",
    "a shortcut created after a zero-target write must be detected by comparing target coverage",
  );
  assertStringIncludes(
    added,
    "shortcutCoverageFromPaths",
    "shortcut replacement at the same path must be detected by content coverage rather than path equality alone",
  );
  assertStringIncludes(
    added,
    "let needsShortcutRepair =",
    "remote reconciliation must decide whether this process's last shortcut write needs repair",
  );
  assertStringIncludes(
    added,
    "revertRuntimeWindowsIcon();",
    "an unknown synced id must not leave a stale custom icon on open windows",
  );
  assertStringIncludes(
    added,
    "await applyIconOperation(id, { persistSelection: false });",
    "shortcut repair and restoration must not overwrite newer synced selections",
  );
  assertStringIncludes(
    added,
    'gShortcutIconState === "custom" && gShortcutIconId !== id',
    "a remote icon change must repair shortcuts when this process wrote a different icon",
  );
  assertStringIncludes(
    added,
    "Object.hasOwn(ICON_CATALOG, id)",
    "synced ids must not resolve inherited Object properties as catalog entries",
  );
  assertStringIncludes(
    added,
    "iconId: id,",
    "apply must tell shortcut creation which custom icon is being written",
  );
  assertStringIncludes(
    added,
    "defaultCoverageChanged",
    "shortcut creation must not publish completion before the full shortcut batch; later target changes must repair Default writes",
  );
  assertStringIncludes(
    added,
    "customCoverageChanged",
    "later-created shortcuts must repair an otherwise complete custom write",
  );
  assertStringIncludes(
    added,
    "recordShortcutWrite",
    "shortcut writes must record complete, default, and partial outcomes separately",
  );
  assertStringIncludes(
    added,
    'gShortcutIconState = "mixed";',
    "partial shortcut writes must not be mistaken for complete state",
  );
  assertStringIncludes(
    added,
    "setShortcutsIcon([shortcut], iconPath, 0)",
    "native batch writes must be split per shortcut so partial failures are visible",
  );
  assertStringIncludes(
    added,
    'gShortcutIconState === "mixed"',
    "mixed shortcut state must be repaired by later reconciliation",
  );
  assertStringIncludes(
    added,
    "writeResult.failed ||",
    "failed shortcut writes must remain repairable even when no target succeeds",
  );
  assertStringIncludes(
    added,
    "if (!isIconWriteCurrent() || (shortcutIconId && !isWriteCurrent)) {",
    "standalone custom Start Menu creation must leave an incomplete repair marker, while an enclosing batch retains ownership for its final outcome",
  );
  assert(
    !added.includes(
      '(gShortcutIconState === "unknown" && state?.paths.length)',
    ),
    "default startup without a Floorp write record must not rewrite shortcuts users customized through Windows",
  );
  assertStringIncludes(
    added,
    "!isIconWriteCurrent() ||",
    "a shortcut created before a newer synced state arrives must remain incomplete/repairable",
  );
  assertStringIncludes(
    added,
    "isWriteCurrent",
    "creation and per-shortcut writes must revalidate the state that triggered them",
  );
  assertStringIncludes(
    added,
    "writeResult.aborted",
    "aborted partial writes must remain incomplete rather than being recorded as complete",
  );
  assertStringIncludes(
    added,
    "return { updated: 0, failed: 1 };",
    "enumeration failure must be retryable unlike a successful empty enumeration",
  );
  assertStringIncludes(
    added,
    "creationIncomplete = await maybeCreatePerUserStartMenuShortcutOperation({",
    "apply must observe whether required Start Menu creation completed",
  );
  assertStringIncludes(
    added,
    "creationIncomplete,",
    "creation failure must not be masked by a successful write to another shortcut, and cleanly superseded writes must restore the prior physical state",
  );
  assertStringIncludes(
    added,
    "if (customIconPreparationFailed) {",
    "a transient custom ICO failure must not create a Default Start Menu shortcut",
  );
  assertStringIncludes(
    added,
    "creation will be retried",
    "custom ICO preparation failure must leave creation retryable",
  );
  assertStringIncludes(
    added,
    "if (isRevertCurrent()) {",
    "a stale automatic Default operation must not reset newer live window state",
  );
  assertStringIncludes(
    added,
    "!Services.prefs.getBoolPref(PREF_ENABLED, false) ||",
    "automatic preservation reverts must remain valid for disabled/default states but stale for enabled custom selections",
  );
  assertStringIncludes(
    added,
    "let missingRequiredStartMenu =",
    "reconciliation must repair a required Start Menu shadow even when process-local shortcut state is unknown",
  );
  assertStringIncludes(
    added,
    'SHORTCUT_WRITE_STATE_FILE = "shortcut-write-state.json"',
    "shortcut write completion must persist across restart in install-local state rather than selectable-profile shared prefs",
  );
  assertStringIncludes(
    added,
    "await loadPersistedShortcutIconState();",
    "startup reconciliation must load the persisted physical shortcut write state",
  );
  assertStringIncludes(
    added,
    "IOUtils.writeJSON",
    "physical shortcut write state must be stored atomically as one JSON record rather than torn across multiple shared prefs",
  );
  assertStringIncludes(
    added,
    "floorp-custom-icons-${installId}",
    "shortcut ICO files and write state must live in a stable per-user per-install location outside deletable profiles",
  );
  assertStringIncludes(
    added,
    'Services.dirsvc.get("DefProfLRt", Ci.nsIFile)',
    "physical shortcut state must be machine-local rather than roaming with the user profile",
  );
  assertStringIncludes(
    added,
    "parseShortcutIconLocation",
    "legacy resource-based Floorp shortcut writes must be distinguishable from foreign Windows shortcut customization",
  );
  assertStringIncludes(
    added,
    "floorpOwnedIcons",
    "startup reconciliation must recognize legacy executable-resource and install-local ICO shortcuts as Floorp-owned",
  );
  assertStringIncludes(
    added,
    "unclassifiedIcons",
    "unreadable shortcut metadata must not disable legacy recovery when no foreign customization is visible",
  );
  assertStringIncludes(
    added,
    "missingRecordLegacyFloorpWrite",
    "disabled startup must restore legacy Floorp shortcuts without overwriting visible foreign customization",
  );
  assertStringIncludes(
    added,
    "classifyShortcutIcon",
    "shortcut writes must classify current icon ownership before rewriting a shortcut",
  );
  assertStringIncludes(
    added,
    "result.preserved++",
    "foreign or unreadable shortcut customizations must be preserved during later coverage repairs",
  );
  assertStringIncludes(
    added,
    "preserveForeign: !persistSelection",
    "an explicit icon picker selection may replace foreign shortcut customization",
  );
  assertStringIncludes(
    added,
    "preserveForeign: preserveSelection",
    "an explicit Default choice may replace foreign customization while automatic preservation reverts cannot",
  );
  assertStringIncludes(
    added,
    "let leasePreviousState = await persistShortcutWriteLease(id);",
    "custom application must revalidate the triggering selection after the asynchronous write lease is acquired",
  );
  assertStringIncludes(
    added,
    "let leasePreviousState = await persistShortcutWriteLease(null);",
    "default application must revalidate the triggering selection after the asynchronous write lease is acquired",
  );
  assertStringIncludes(
    added,
    "releaseShortcutWriteLease",
    "an operation superseded before any shortcut write must not turn the previous complete state into a false partial-write state",
  );
  assertStringIncludes(
    added,
    "invalidateIfOwnershipLost",
    "a superseded native write that may have changed a shortcut must invalidate any completed cross-process write record",
  );
  assertStringIncludes(
    added,
    "SHORTCUT_WRITE_EPOCH_FILE",
    "completion records must carry a publication epoch so an overwritten mixed marker cannot certify stale shortcut bytes",
  );
  assertStringIncludes(
    added,
    "advanceShortcutWriteEpoch",
    "uncertain physical writes must advance the publication epoch before recording mixed state",
  );
  assertStringIncludes(
    added,
    "creationState.wrote",
    "a successful Start Menu creation must remain recoverable even when the later shortcut batch is superseded before its first write",
  );
  assertStringIncludes(
    added,
    "CreateMutexW",
    "cross-process shortcut write state read-modify-write transitions must use an OS-backed named mutex",
  );
  assertStringIncludes(
    added,
    "WaitForSingleObject",
    "the cross-process mutex must wait for live owners instead of stealing their lock after a timeout",
  );
  assertStringIncludes(
    added,
    "ReleaseMutex",
    "the cross-process mutex must be released after each critical section",
  );
  assertStringIncludes(
    added,
    "enqueueShortcutWriteStateCriticalSection",
    "same-process async critical sections must also be serialized because Windows mutex ownership is thread-based",
  );
  assertStringIncludes(
    added,
    "IOUtils.move(temporary.path, file.path)",
    "install-local ICO replacement must encode to a temporary file and move it into place rather than truncating the previous icon first",
  );
  assertStringIncludes(
    added,
    "iconCoverage",
    "completion coverage must include ICO integrity so a corrupted install-local icon is repaired instead of certified forever",
  );
  assertStringIncludes(
    added,
    'new TextDecoder("utf-16le", { fatal: true })',
    "malformed UTF-16 shell-link strings must fail closed instead of becoming replacement-character paths",
  );
  assertStringIncludes(
    added,
    "SHORTCUT_STRING_DATA_MAX_CHARS",
    "overlong MS-SHLLINK StringData must fail closed instead of being trusted as ownership evidence",
  );
  assertStringIncludes(
    added,
    "LEGACY_FLOORP_ICON_RESOURCE_MIN",
    "executable negative resource references must be limited to the known legacy Floorp/upstream resource id range",
  );
  assertStringIncludes(
    added,
    "writeMixedShortcutWriteStateLocked",
    "mixed outcomes must advance the publication epoch inside the cross-process state critical section",
  );
  assertStringIncludes(
    added,
    'leasePreviousState?.state == "writing"',
    "a batch that superseded a foreign active writer must remain recoverable as mixed rather than certify completion while that writer can still land",
  );
  assertStringIncludes(
    added,
    "Reading the shortcut write epoch failed",
    "a corrupt or unreadable write epoch must fail closed instead of being treated as the initial empty epoch",
  );
  assertStringIncludes(
    added,
    "epoch = await advanceShortcutWriteEpoch();",
    "lease acquisition must repair a corrupt epoch before writing a recoverable lease",
  );
  assertStringIncludes(
    added,
    "aborted: !isWriteCurrent(),",
    "even a zero-target shortcut batch must revalidate selection freshness before it can publish completion",
  );
  assertStringIncludes(
    added,
    "triggerEnabled",
    "an explicit Default choice must compare the post-lease state with the state that triggered it before clearing the saved selection",
  );
  assertStringIncludes(
    added,
    'gShortcutIconState === "writing"',
    "an interrupted writing state must itself be repaired rather than deferring recovery to a dead peer lease",
  );
  assertStringIncludes(
    added,
    "if (persistSelection) {",
    "explicit selection persistence must happen before asynchronous shell writes so staleness checks compare the live selection",
  );
  assertStringIncludes(
    added,
    "let isPreparationCurrent = () =>",
    "explicit selection persistence must wait until image preparation succeeds and must not overwrite a superseded selection",
  );
  assertStringIncludes(
    added,
    "let isIconWriteCurrent = () =>",
    "shortcut creation must validate the prepared icon rather than only the state captured before discovery",
  );
  assertStringIncludes(
    added,
    "enabled && !iconCatalogEntry(currentId)",
    "an unknown preserved id must allow the executable fallback while a catalog-known custom id must not",
  );
});

Deno.test("issue 3264 browser icon UI keeps an explicit recovery path", async () => {
  const added = await addedLines(BROWSER_ICON_PATCH);

  assertStringIncludes(
    added,
    'const PREF_ENABLED = "browser.shell.customIcon.enabled";',
  );
  assertStringIncludes(added, '{ id: PREF_ENABLED, type: "bool" }');
  assertStringIncludes(added, 'id: "customIconEnabled"');
  assertStringIncludes(added, 'control: "moz-toggle"');
  assertStringIncludes(added, 'id: "customIconShortcutWarning"');
  assertStringIncludes(
    added,
    "lazy.CustomIconManager.isTaskbarOverrideUnavailable()",
  );
  assertStringIncludes(added, "onUserChange(val)");
  assertStringIncludes(
    added,
    "Services.prefs.setBoolPref(PREF_ENABLED, true);",
  );
  assertStringIncludes(
    added,
    'deps: ["customIconIdPref", "customIconEnabled"]',
  );
  assertStringIncludes(added, "option.disabled = !customIconEnabled.value;");
  assertStringIncludes(
    added,
    "lazy.CustomIconManager.revert({ preserveSelection: true })",
    "turning the feature off must not erase the saved icon selection",
  );
  assertStringIncludes(
    added,
    "lazy.CustomIconManager.restoreSavedSelection()",
    "turning the feature back on must restore the selection current when the queued operation starts",
  );
  assertStringIncludes(
    added,
    "gShortcutOverrideUnavailable",
    "shortcut warning visibility must be a resolved boolean rather than a Promise",
  );
  assertStringIncludes(
    added,
    "refreshShortcutOverrideUnavailable();",
    "enabling the feature must refresh the shortcut warning rather than waiting for a pane reload",
  );
  assertStringIncludes(
    added,
    "gShortcutOverrideProbe",
    "overlapping shortcut probes must not allow stale results to win",
  );
  assertStringIncludes(
    added,
    "gShortcutWarningEmitChanges",
    "warning refresh must support independently opened preferences instances",
  );
});

Deno.test("issue 3264 appearance entry distinguishes unlocked false from administrative disablement", async () => {
  const added = await addedLines(APPEARANCE_PATCH);

  assertStringIncludes(
    added,
    'Services.prefs.prefIsLocked("browser.shell.customIcon.enabled")',
  );
  assertStringIncludes(
    added,
    '!Services.prefs.getBoolPref("browser.shell.customIcon.enabled", false)',
  );
  assert(
    !added.includes(
      'Services.prefs.getBoolPref("browser.shell.customIcon.enabled", false) &&',
    ),
    "an unlocked false value must not hide the recovery UI",
  );
  assertStringIncludes(
    added,
    "Object.hasOwn(lazy.ICON_CATALOG, id)",
    "the appearance readout must treat prototype-like synced ids as unknown/default",
  );
});

type SharedPrefRow = {
  name: string;
  value: string | number | null;
  isBoolean: number;
};

function createSharedPrefsDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE SharedPrefs (
      id        INTEGER NOT NULL,
      name      TEXT NOT NULL UNIQUE,
      value     BLOB,
      isBoolean INTEGER,
      PRIMARY KEY(id)
    );
  `);
  return db;
}

function setDBPref(
  db: DatabaseSync,
  name: string,
  value: string | number | boolean,
): void {
  db.prepare(
    "INSERT INTO SharedPrefs(id, name, value, isBoolean) VALUES (NULL, :name, :value, :isBoolean) " +
      "ON CONFLICT(name) DO UPDATE SET value=excluded.value, isBoolean=excluded.isBoolean;",
  ).run({
    name,
    value: typeof value === "boolean" ? Number(value) : value,
    isBoolean: typeof value === "boolean" ? 1 : 0,
  });
}

function markDBPrefDeleted(db: DatabaseSync, name: string): void {
  db.prepare(
    "UPDATE SharedPrefs SET value=NULL, isBoolean=FALSE WHERE name=:name;",
  ).run({ name });
}

function getSharedPref(
  db: DatabaseSync,
  name: string,
): SharedPrefRow | undefined {
  return db.prepare(
    "SELECT name, value, isBoolean FROM SharedPrefs WHERE name=:name;",
  ).get({ name }) as
    | SharedPrefRow
    | undefined;
}

Deno.test("shared-pref SQLite fixture preserves explicit re-enable and rollback semantics", async () => {
  const dir = await Deno.makeTempDir({
    prefix: "floorp-issue3264-sharedprefs-",
  });
  const path = `${dir}/group.sqlite`;
  const pref = "browser.shell.customIcon.enabled";

  try {
    {
      const db = createSharedPrefsDb(path);
      // The 12.20.x failure mode persisted a boolean false row. Reopening the
      // database must still see it; this is why editing prefs.js alone did not
      // repair affected selectable-profile groups.
      setDBPref(db, pref, false);
      db.close();
    }
    {
      const db = new DatabaseSync(path);
      assertEquals(getSharedPref(db, pref)?.value, 0);
      assertEquals(getSharedPref(db, pref)?.isBoolean, 1);

      // An interrupted explicit repair must not be treated as complete.
      db.exec("BEGIN");
      setDBPref(db, pref, true);
      db.exec("ROLLBACK");
      assertEquals(getSharedPref(db, pref)?.value, 0);

      // The committed explicit re-enable is the durable recovery state.
      db.exec("BEGIN");
      setDBPref(db, pref, true);
      db.exec("COMMIT");
      assertEquals(getSharedPref(db, pref)?.value, 1);
      assertEquals(getSharedPref(db, pref)?.isBoolean, 1);
      db.close();
    }
    {
      const db = new DatabaseSync(path);
      assertEquals(getSharedPref(db, pref)?.value, 1);
      assertEquals(getSharedPref(db, pref)?.isBoolean, 1);

      // The shared-pref deletion sentinel is a tombstone, not row removal. A
      // permanent shared pref can be written again later without losing the row.
      markDBPrefDeleted(db, pref);
      assertEquals(getSharedPref(db, pref)?.value, null);
      setDBPref(db, pref, true);
      assertEquals(getSharedPref(db, pref)?.value, 1);
      assertEquals(getSharedPref(db, pref)?.isBoolean, 1);
      db.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
