// SPDX-License-Identifier: MPL-2.0
// Host regression for G8. Run the registered case with synthetic Firefox
// services, not a second implementation of the performance limits.
import { assert, assertEquals, assertMatch } from "@std/assert";
import { toFileUrl } from "@std/path";

const target =
  "browser-features/chrome/common/workspaces/test/workspacesBackupQaG8Perf.test.ts";
const source = new URL("../../" + target, import.meta.url);
type Input = {
  gap?: number;
  noTick?: boolean;
  count?: number;
  inserted?: number;
  duration?: number;
  memory?: number;
  success?: boolean;
  backupOnly?: boolean;
};

function fixture(input: Input) {
  let now = 0;
  let resident = 0;
  let tick: (() => void) | undefined;
  let measured = false;
  const output: string[] = [];
  const tabs: { state: string; isConnected: boolean; linkedPanel?: string }[] =
    [];
  let states: string[] = [];
  function populate(count: number, inserted: number) {
    for (let i = 0; i < count; i++) {
      tabs.push({
        state: states[i % states.length],
        isConnected: true,
        linkedPanel: i < inserted ? "panel" : undefined,
        ...{
          hasAttribute: (key: string) => key === "pending" && i >= inserted,
        },
      });
    }
  }
  function sample() {
    assert(tick, "measurement did not schedule a timer");
    measured = true;
    if (!input.noTick) {
      now = input.gap!;
      tick();
    }
    now = input.duration ?? (input.backupOnly ? 4900 : 29999.999);
  }
  const win = {
    focus() {},
    gBrowser: {
      tabs,
      removeTab(tab: typeof tabs[number]) {
        tab.isConnected = false;
        tabs.splice(tabs.indexOf(tab), 1);
      },
    },
    workspacesBackupFuncs: {
      backupNow() {
        if (input.backupOnly) sample();
        return {
          mode: "tabs",
          fileName: "fixture",
          fileSize: 10,
          tabCount: tabs.length,
        };
      },
      restoreBackup() {
        sample();
        resident = input.memory ?? 512 * 1048576 - 1;
        populate(input.count ?? 500, input.inserted ?? 5);
        return { success: input.success ?? true };
      },
    },
  };
  const manager = {
    get resident() {
      return resident;
    },
    minimizeMemoryUsage: (fn: () => void) => fn(),
    getEvents: () => [],
  };
  const noop = () => {};
  return {
    output,
    measured: () => measured,
    performance: { now: () => now },
    setTimeout(fn: () => void, ms: number) {
      assertEquals(ms, 0);
      tick = fn;
    },
    console: {
      log: (s: string) => output.push(s),
      warn: (s: string) => output.push("warning " + s),
    },
    Services: {
      wm: {
        getEnumerator() {
          let more = true;
          return {
            hasMoreElements: () => more,
            getNext() {
              more = false;
              return win;
            },
          };
        },
      },
      io: { newURI: String },
      scriptSecurityManager: { createContentPrincipal: noop },
    },
    ChromeUtils: {
      importESModule: () => ({
        E10SUtils: { serializePrincipal: () => "" },
        SessionStore: {
          setWindowState(_w: unknown, json: string) {
            states = JSON.parse(json).windows[0].tabs.map((tab: unknown) =>
              JSON.stringify(tab)
            );
            populate(states.length, 0);
          },
          getTabState: (tab: typeof tabs[number]) => tab.state,
        },
      }),
    },
    Ci: {},
    Cc: new Proxy({}, { get: () => ({ getService: () => manager }) }),
    IOUtils: { exists: () => false, writeUTF8: noop },
    PathUtils: {
      join: (...parts: string[]) => parts.join("/"),
      profileDir: "p",
      tempDir: "tmp",
    },
    withWindows: (
      _a: boolean,
      _b: boolean,
      fn: (open: () => typeof win) => unknown,
    ) => fn(() => win),
    waitFor: (check: () => boolean) => assert(check()),
    settle: noop,
    waitForStableTabs: noop,
    selected: input.backupOnly ? "U-01 " : "U-02 ",
  };
}

// Keep the G8 measurement, assertions, reporting and runAllTests intact.
// Substitute only imports needing Gecko and select one registered subcase.
export async function loadCase(input: Input) {
  const f = fixture(input);
  const harness = new URL("../../../test/utils/test_harness.ts", source);
  const body = (await Deno.readTextFile(source))
    .replace(
      /import \{[^}]*\} from "\.\.\/\.\.\/\.\.\/test\/utils\/test_harness.ts";/,
      "",
    )
    .replace(
      /import (?:type )?\{[^}]*\} from "(?:\.\/workspace-last-tab-test-(?:types|utils)|\.\.\/utils\/workspaces-(?:backup-helpers|static-names|backup-controller))\.ts";/g,
      "",
    )
    .replace(
      /from "(\.\.?\/[^"]+)"/g,
      (_, path) => 'from "' + new URL(path, source).href + '"',
    );
  const prelude = `
    import { assert, assertEquals, runTests as run } from "${harness.href}";
    const { ${Object.keys(f).join(",")} } = globalThis.__g8Fixture;
    function runTests(name, tests) {
      const matches = tests.filter(test => test.name.startsWith(selected));
      assertEquals(matches.length, 1, "registered case");
      return run(name, matches);
    }
  `;
  const path = await Deno.makeTempFile({ suffix: ".ts" });
  const scope = globalThis as Record<string, unknown>;
  try {
    await Deno.writeTextFile(path, prelude + body);
    scope.__g8Fixture = f;
    const mod = await import(toFileUrl(path).href);
    return { f, mod };
  } finally {
    delete scope.__g8Fixture;
    await Deno.remove(path);
  }
}

async function check(input: Input, failure?: RegExp) {
  const { f, mod } = await loadCase(input);
  const warnings: string[] = [];
  const warningScope = globalThis as { __NORA_TEST_WARNINGS__?: string[] };
  const previousWarnings = warningScope.__NORA_TEST_WARNINGS__;
  warningScope.__NORA_TEST_WARNINGS__ = warnings;
  let message: string | undefined;
  try {
    await mod.runAllTests();
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  } finally {
    warningScope.__NORA_TEST_WARNINGS__ = previousWarnings;
    Reflect.deleteProperty(globalThis, "__NORA_TEST_PROGRESS__");
  }
  assert(f.measured(), "did not reach timed operation");
  if (failure) {
    assert(message, "unexpected pass");
    assertMatch(message, failure);
  } else {
    assertEquals(message, undefined);
  }
  return { warnings };
}

if (!import.meta.main) {
  for (const gap of [0, 999.999, 1000, 1999.999, 2000, 2000.001]) {
    Deno.test("U-02 raw gap " + gap, async () => {
      const { warnings } = await check(
        { gap },
        gap >= 2000 ? /UI blocked|max.*gap|gap.*2000/i : undefined,
      );
      const warningExpected = gap >= 1000 && gap < 2000;
      assertEquals(warnings.length, warningExpected ? 1 : 0);
      if (warningExpected) {
        assert(warnings[0].includes("U-02"));
        assert(warnings[0].includes(`${gap} ms before rounding`));
      }
    });
  }
  for (
    const [name, input] of Object.entries({
      "no timer callback": { noTick: true },
      "missing sample": {},
      negative: { gap: -1 },
      NaN: { gap: NaN },
      infinity: { gap: Infinity },
      "negative infinity": { gap: -Infinity },
    })
  ) {
    Deno.test(
      "U-02 rejects " + name,
      async () => {
        const { warnings } = await check(
          input,
          /gap|sample|tick|blocked|measur/i,
        );
        assertEquals(warnings.length, 0);
      },
    );
  }
  const guards: [Input, RegExp][] = [
    [{ success: false }, /restore:.*false/i],
    [{ count: 499 }, /all tabs restored.*499/],
    [{ count: 501 }, /all tabs restored.*501/],
    [{ inserted: 6 }, /few tabs get a browser.*6/],
    // An integer gap alone cannot expose rounding on the failure path.
    [{ inserted: 6, gap: 1999.999 }, /few tabs get a browser.*6/],
    [{ duration: 30000 }, /restore took 30000/],
    [{ memory: 512 * 1048576 }, /resident memory grew 536870912/],
  ];
  for (const [input, reason] of guards) {
    Deno.test(
      "U-02 warning cannot mask " + JSON.stringify(input),
      async () => {
        const gap = input.gap ?? 1500;
        const { warnings } = await check({ ...input, gap }, reason);
        assertEquals(warnings.length, 1);
        assert(warnings[0].includes("U-02"));
        assert(warnings[0].includes(` ${gap} ms before rounding`));
      },
    );
  }
  Deno.test("U-01 stays strict below 1000 ms", async () => {
    await check({ backupOnly: true, gap: 999.999 });
    await check({ backupOnly: true, gap: 1000 }, /UI blocked for 1000/);
  });
}
