// SPDX-License-Identifier: MPL-2.0

// External Linux QA only. Gecko marks some automated input as trusted, too.
// No page script, input event or command-line flag can attest physical origin.
import { assert } from "@std/assert";

const phases = [
  "baseline",
  "update",
  "rollback",
  "window",
  "update",
  "rollback",
  "window",
  "final",
];
export const manualWaitMs = 20_000;
export const operatorBudgetMs = phases.length * manualWaitMs;
export const smokeLimits = {
  healthMs: 1500,
  tabSwitchMs: 1500,
  childGrowthBytes: 64 * 1024 * 1024,
};

export function requireManualOperator(
  desk: {
    terminal: boolean;
    display: boolean;
    headless: boolean;
    isolateBack: boolean;
  },
  ask: typeof confirm,
) {
  assert(
    desk.terminal && desk.display && !desk.headless && desk.isolateBack,
    "Manual input requires --isolate-back, a terminal and a local Linux desktop",
  );
  assert(
    ask(
      "Local physical mouse and display, no automation or remote desktop? Click ONLY the indicated blank tab once for each of 8 prompts. Never enter personal data.",
    ),
    "Direct physical input required",
  );
}

export function manualPointer(
  event: {
    isTrusted: boolean;
    button: number;
    isPrimary: boolean;
    pointerType: string;
  },
) {
  return event.isTrusted === true && event.isPrimary === true &&
    event.button === 0 && event.pointerType === "mouse";
}

export function manualInputEvidence(rows: unknown, ask: typeof confirm) {
  assert(Array.isArray(rows) && rows.length === phases.length);
  const samples = phases.map((phase, index) => {
    const row: Record<string, unknown> = rows[index];
    assert(row && row.phase === phase);
    const { selectedMs, nextTurnMs, peerHealthMs, peerBytes } = row;
    assert(
      typeof selectedMs === "number" && selectedMs >= 0 &&
        typeof nextTurnMs === "number" && nextTurnMs >= selectedMs &&
        nextTurnMs <= smokeLimits.tabSwitchMs,
    );
    assert(
      typeof peerHealthMs === "number" && peerHealthMs >= 0 &&
        peerHealthMs <= smokeLimits.healthMs,
    );
    assert(
      typeof peerBytes === "number" && Number.isSafeInteger(peerBytes) &&
        peerBytes > 0,
    );
    return { phase, selectedMs, nextTurnMs, peerHealthMs, peerBytes };
  });
  for (const sample of samples) {
    assert(
      sample.peerBytes <= samples[0].peerBytes + smokeLimits.childGrowthBytes,
    );
  }
  assert(
    ask(
      "Did you make ALL 8 prompted selections with a local physical mouse, without automation, emulation or remote input?",
    ),
    "Manual run was not confirmed",
  );
  return {
    provenance: "operator-reported local physical mouse",
    hardwareVerified: false,
    interval:
      "browser pointerdown timestamp to TabSelect and next main-thread turn",
    samples,
  };
}

// Executed in the existing owned test window only. Health is sampled on the
// independent Back child while Findbar is replaced. active() still measures
// each new Findbar child using the regular IPC and memory limits.
export const manualScenario = String.raw`
if (manualInput) {
  const allowed = ${manualPointer.toString()};
  const gfx = Components.classes["@mozilla.org/gfx/info;1"].getService(Ci.nsIGfxInfo);
  check(gfx.isHeadless===false && peer && !PrivateBrowsingUtils.isWindowPrivate(win),
    "visible test browser with independent peer");
  async function sample(phase, work) {
    check(g.selectedTab===before && g.visibleTabs.at(-1)===other &&
      other.linkedBrowser.currentURI.spec==="about:blank", "expected blank target tab");
    const prompt = win.document.createXULElement("label");
    prompt.setAttribute("value","UV-25  "+(samples.length+1)+"/8   Click the last blank tab once with your physical mouse");
    prompt.style.cssText="background:#164686;color:white;font-size:16px;padding:8px";
    const down = Promise.withResolvers();
    const selected = Promise.withResolvers();
    const released = Promise.withResolvers();
    let started = false;
    function pointer(event) {
      if (started || !allowed(event) || !win.document.hasFocus() ||
          win.document.visibilityState!=="visible" || g.selectedTab!==before) return;
      started = true;
      down.resolve(event.timeStamp);
    }
    function selection(event) {
      if (started && event.target===other) selected.resolve(win.performance.now());
    }
    function release(event) {
      if (started && allowed(event)) released.resolve();
    }
    let timer = win.setTimeout(()=>down.reject(new Error("physical input deadline")),${manualWaitMs});
    other.addEventListener("pointerdown",pointer,true);
    other.addEventListener("pointerup",release,true);
    g.tabContainer.addEventListener("TabSelect",selection,true);
    try {
      win.document.getElementById("navigator-toolbox").append(prompt);
      check(prompt.getBoundingClientRect().height>0, "visible manual input instruction");
      const timestamp = await down.promise;
      win.clearTimeout(timer);
      timer = win.setTimeout(()=>{
        selected.reject(new Error("TabSelect deadline"));
        released.reject(new Error("mouse release deadline"));
      },smokeLimits.tabSwitchMs);
      prompt.remove();
      const sent = ChromeUtils.now();
      const ping = peer.actor.sendQuery("Health").then(version=>{
        const elapsed = ChromeUtils.now()-sent;
        check(version==="v1" && elapsed<=smokeLimits.healthMs, "peer responds during input");
        return elapsed;
      });
      const turn = selected.promise.then(()=>new Promise(resolve=>
        Services.tm.dispatchToMainThread(()=>resolve(win.performance.now()))));
      const [peerHealthMs, selectedAt, nextTurn] = await Promise.all([
        ping, selected.promise, turn, released.promise,
        phase==="window" ? released.promise.then(work) : work(),
      ]);
      check(g.selectedTab===other && nextTurn-timestamp<=smokeLimits.tabSwitchMs,
        "manual selection stays within switch budget");
      const row = await summary(peer);
      check(row?.childID===peer.childID && row.memory>0 && peer.proc.canSend,
        "same Back process throughout manual load");
      samples.push({phase,selectedMs:selectedAt-timestamp,nextTurnMs:nextTurn-timestamp,
        peerHealthMs,peerBytes:row.memory});
      g.selectedTab = before;
      resources("manual "+phase,1);
    } finally {
      win.clearTimeout(timer);
      prompt.remove();
      g.tabContainer.removeEventListener("TabSelect",selection,true);
      other.removeEventListener("pointerdown",pointer,true);
      other.removeEventListener("pointerup",release,true);
    }
  }
  await sample("baseline",()=>{});
  for (const index of [1,2]) {
    await sample("update",()=>change("update","v2"));
    await gone(target);
    const updated = await active("manual update "+index,"v2");
    await sample("rollback",()=>change("rollback"));
    await gone(updated);
    target = await active("manual rollback "+index,"v1");
    await sample("window",()=>closeSecond("manual "+index,target));
  }
  await sample("final",()=>{});
}
`;
