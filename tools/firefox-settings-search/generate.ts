// SPDX-License-Identifier: MPL-2.0
import ts from "npm:typescript";
import * as path from "@std/path";

/** JSON-like value that can be recovered statically from preferences source. */
type StaticValue = string | number | boolean | StaticValue[] | {
  [key: string]: StaticValue | undefined;
} | undefined;

const scriptDir = path.dirname(path.fromFileUrl(import.meta.url));
const floorpRoot = path.resolve(scriptDir, "../..");
const checkMode = Deno.args.includes("--check");
const runtimeArg = Deno.args.find((arg) => !arg.startsWith("--"));
const runtimeRoot = path.resolve(
  runtimeArg ?? path.resolve(floorpRoot, "../Floorp-Runtime"),
);
const preferencesRoot = path.join(
  runtimeRoot,
  "browser/components/preferences",
);
const outputFile = path.join(
  floorpRoot,
  "browser-features/modules/common/firefox-settings-search/catalog-data.ts",
);

/**
 * Converts a TypeScript object-literal property name into plain text.
 *
 * @param name Parsed TypeScript property name.
 * @returns Static property name, or null for computed names.
 */
function propertyName(name: ts.PropertyName): string | null {
  if (
    ts.isIdentifier(name) || ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  return null;
}

/**
 * Extracts a JSON-like static value from a JavaScript expression.
 *
 * Dynamic functions are preserved as internal markers so callers can treat
 * visibility expressions as dynamic without evaluating browser-only code.
 *
 * @param node TypeScript expression to inspect.
 * @returns Static representation of the expression, or undefined when unsupported.
 */
function staticValue(node: ts.Expression): StaticValue {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    return `__dynamic__:${node.getText()}`;
  }
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((element) => staticValue(element));
  }
  if (ts.isObjectLiteralExpression(node)) {
    const out: Record<string, StaticValue> = {};
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const key = propertyName(property.name);
      if (!key) continue;
      out[key] = staticValue(property.initializer);
    }
    return out;
  }
  return undefined;
}

/**
 * Parses a JavaScript module into a TypeScript AST without type checking.
 *
 * @param file Absolute path to the source file.
 * @returns Parsed TypeScript source file.
 */
function sourceFile(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    Deno.readTextFileSync(file),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
}

/**
 * Extracts statically declared groups registered by a preferences config module.
 *
 * Static object literals referenced by same-file constant identifiers are
 * resolved without executing browser-only module code.
 *
 * @param file Absolute path to the preferences config module.
 * @returns Registered group objects keyed by group identifier.
 */
function extractRegisteredGroups(file: string): Record<string, StaticValue> {
  const source = sourceFile(file);
  const staticConstants = new Map<string, Record<string, StaticValue>>();
  const collectConstants = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
      node.initializer && ts.isObjectLiteralExpression(node.initializer)
    ) {
      const value = staticValue(node.initializer);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        staticConstants.set(node.name.text, value);
      }
    }
    ts.forEachChild(node, collectConstants);
  };
  collectConstants(source);

  const groups: Record<string, StaticValue> = {};
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "registerGroups" &&
      node.arguments.length
    ) {
      const argument = node.arguments[0];
      const value = staticValue(argument) ??
        (ts.isIdentifier(argument)
          ? staticConstants.get(argument.text)
          : undefined);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        Object.assign(groups, value);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return groups;
}

/**
 * Extracts Firefox's declarative CONFIG_PANES object without executing it.
 *
 * @returns Pane configuration objects keyed by pane identifier.
 */
function extractConfigPanes(): Record<string, StaticValue> {
  const source = sourceFile(path.join(preferencesRoot, "preferences.js"));
  let result: Record<string, StaticValue> = {};
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
      node.name.text === "CONFIG_PANES"
    ) {
      let initializer = node.initializer;
      if (
        initializer && ts.isCallExpression(initializer) &&
        initializer.arguments.length
      ) {
        initializer = initializer.arguments[0];
      }
      const value = initializer ? staticValue(initializer) : undefined;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        result = value as Record<string, StaticValue>;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return result;
}

/**
 * Narrows a static value to a plain object.
 *
 * @param value Static value to inspect.
 * @returns Object record, or null for primitives and arrays.
 */
function asObject(value: StaticValue): Record<string, StaticValue> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, StaticValue>
    : null;
}

/**
 * Recursively collects localization identifiers that contribute search text.
 *
 * @param item Static preferences item configuration.
 * @param ids Destination set receiving Fluent message identifiers.
 */
function collectItemTextIds(item: StaticValue, ids: Set<string>): void {
  const object = asObject(item);
  if (!object) return;
  if (typeof object.l10nId === "string") ids.add(object.l10nId);

  const controlAttrs = asObject(object.controlAttrs);
  const searchIds = controlAttrs?.["search-l10n-ids"];
  if (typeof searchIds === "string") {
    for (const entry of searchIds.split(",")) {
      const id = entry.trim().split(".")[0];
      if (id) ids.add(id);
    }
  }

  if (Array.isArray(object.options)) {
    for (const option of object.options) {
      const optionObject = asObject(option);
      if (typeof optionObject?.l10nId === "string") {
        ids.add(optionObject.l10nId);
      }
    }
  }
  if (Array.isArray(object.items)) {
    for (const child of object.items) collectItemTextIds(child, ids);
  }
}

/**
 * Finds the localization identifier representing a settings group's heading.
 *
 * Some Firefox groups attach their visible heading to a direct `moz-fieldset`
 * child rather than to the group object itself.
 *
 * @param group Static preferences group configuration.
 * @returns Heading localization identifier, or null when unavailable.
 */
function groupHeadingL10nId(group: Record<string, StaticValue>): string | null {
  if (typeof group.l10nId === "string") return group.l10nId;
  if (!Array.isArray(group.items)) return null;
  for (const child of group.items) {
    const item = asObject(child);
    if (
      item?.control === "moz-fieldset" && typeof item.l10nId === "string"
    ) {
      return item.l10nId;
    }
  }
  return null;
}

const allGroups: Record<string, StaticValue> = {};
for (const file of Deno.readDirSync(path.join(preferencesRoot, "config"))) {
  if (!file.name.endsWith(".mjs")) continue;
  Object.assign(
    allGroups,
    extractRegisteredGroups(path.join(preferencesRoot, "config", file.name)),
  );
}

const configPanes = extractConfigPanes();
const panes: unknown[] = [];
const usedGroups = new Set<string>();

for (const [paneId, paneValue] of Object.entries(configPanes)) {
  const pane = asObject(paneValue);
  if (
    !pane || typeof pane.l10nId !== "string" || !Array.isArray(pane.groupIds)
  ) {
    continue;
  }
  const groups: unknown[] = [];
  for (const groupIdValue of pane.groupIds) {
    if (typeof groupIdValue !== "string") continue;
    const group = asObject(allGroups[groupIdValue]);
    const headingL10nId = group ? groupHeadingL10nId(group) : null;
    if (!group || !headingL10nId) continue;
    usedGroups.add(groupIdValue);
    const textIds = new Set<string>([headingL10nId]);
    if (Array.isArray(group.items)) {
      for (const item of group.items) collectItemTextIds(item, textIds);
    }
    groups.push({
      id: groupIdValue,
      l10nId: headingL10nId,
      ...(typeof group.subcategory === "string"
        ? { subcategory: group.subcategory }
        : {}),
      textL10nIds: [...textIds].sort(),
    });
  }
  const visibility = typeof pane.visible === "string" ? pane.visible : "";
  if (visibility.includes("NimbusFeatures")) continue;
  if (!groups.length && pane.groupIds.length === 0) continue;
  panes.push({
    id: paneId,
    l10nId: pane.l10nId,
    ...(typeof pane.parent === "string" ? { parent: pane.parent } : {}),
    groups,
  });
}

const lock = JSON.parse(
  Deno.readTextFileSync(path.join(floorpRoot, "floorp-runtime.lock.json")),
);
const generated = `// SPDX-License-Identifier: MPL-2.0\n` +
  `// Generated by tools/firefox-settings-search/generate.ts.\n` +
  `// Source: Floorp-Runtime ${lock.source.ref} (${lock.source.commit}).\n` +
  `// Regenerate with: deno task firefox-settings-search:generate\n\n` +
  `/** Static Firefox preferences catalog extracted from the locked runtime source. */\n` +
  `export const FIREFOX_SETTINGS_SEARCH_DATA = ` +
  JSON.stringify({ panes }, null, 2) +
  ` as const;\n`;

if (checkMode) {
  const existing = Deno.readTextFileSync(outputFile);
  if (existing !== generated) {
    console.error(
      `${outputFile} is stale. Regenerate with: deno task firefox-settings-search:generate`,
    );
    Deno.exit(1);
  }
  console.log(
    `${outputFile} is up to date: ${panes.length} panes, ${usedGroups.size} groups`,
  );
} else {
  Deno.writeTextFileSync(outputFile, generated);
  console.log(
    `wrote ${outputFile}: ${panes.length} panes, ${usedGroups.size} groups`,
  );
}
