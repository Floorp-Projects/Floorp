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
  wheel = false,
) {
  assert(
    desk.terminal && desk.display && !desk.headless && desk.isolateBack,
    "Manual input requires --isolate-back, a terminal and a local Linux desktop",
  );
  assert(
    ask(
      wheel
        ? "Local display and physical mouse with a wheel, no touchpad, automation or remote input? Follow 8 click prompts, then 8 single vertical wheel prompts on the indicated blank tab. Never enter personal data."
        : "Local physical mouse and display, no automation or remote desktop? Click ONLY the indicated blank tab once for each of 8 prompts. Never enter personal data.",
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

function peerSample(row: Record<string, unknown>) {
  const { peerHealthMs, peerBytes } = row;
  assert(
    typeof peerHealthMs === "number" && peerHealthMs >= 0 &&
      peerHealthMs <= smokeLimits.healthMs,
  );
  assert(
    typeof peerBytes === "number" && Number.isSafeInteger(peerBytes) &&
      peerBytes > 0,
  );
  return { peerHealthMs, peerBytes };
}

export function manualInputEvidence(
  rows: unknown,
  ask: typeof confirm,
  wheel = false,
) {
  assert(
    Array.isArray(rows) && rows.length === phases.length * (wheel ? 2 : 1),
  );
  const samples = phases.map((phase, index) => {
    const row: Record<string, unknown> = rows[index];
    assert(row && row.phase === phase);
    const { selectedMs, nextTurnMs } = row;
    assert(
      typeof selectedMs === "number" && selectedMs >= 0 &&
        typeof nextTurnMs === "number" && nextTurnMs >= selectedMs &&
        nextTurnMs <= smokeLimits.tabSwitchMs,
    );
    return { phase, selectedMs, nextTurnMs, ...peerSample(row) };
  });
  const wheelSamples = wheel
    ? phases.map((phase, index) => {
      const row: Record<string, unknown> = rows[phases.length + index];
      assert(row && row.phase === phase);
      const { wheelTurnMs, operationMs } = row;
      assert(
        typeof wheelTurnMs === "number" && wheelTurnMs >= 0 &&
          wheelTurnMs <= smokeLimits.tabSwitchMs,
      );
      assert(
        typeof operationMs === "number" && Number.isFinite(operationMs) &&
          operationMs >= 0,
      );
      return { phase, wheelTurnMs, operationMs, ...peerSample(row) };
    })
    : [];
  for (const sample of [...samples, ...wheelSamples]) {
    assert(
      sample.peerBytes <= samples[0].peerBytes + smokeLimits.childGrowthBytes,
    );
  }
  assert(
    ask(
      wheel
        ? "Did you make ALL 8 clicks and ALL 8 wheel movements with a local physical mouse, without a touchpad, automation, emulation or remote input?"
        : "Did you make ALL 8 prompted selections with a local physical mouse, without automation, emulation or remote input?",
    ),
    "Manual run was not confirmed",
  );
  return {
    provenance: "operator-reported local physical mouse",
    hardwareVerified: false,
    interval:
      "browser pointerdown timestamp to TabSelect and next main-thread turn",
    samples,
    ...(wheel
      ? {
        wheelInterval:
          "browser wheel timestamp to next main-thread turn and to phase operation completion",
        wheelSamples,
      }
      : {}),
  };
}

// Observe the one owned tab passively. No event or wheel delta leaves this listener.
export const manualWheelPrompt = String.raw`
async function wheelPrompt(index) {
  const prompt = win.document.createXULElement("label");
  prompt.setAttribute("value","UV-25  "+index+"/8   Roll the mouse wheel one notch over the last blank tab. No clicks or keys.");
  prompt.style.cssText="background:#164686;color:white;font-size:16px;padding:8px";
  const receipt = Promise.withResolvers();
  function wheel(event) {
    if (event.isTrusted!==true || event.isMomentum || event.buttons!==0 ||
        event.ctrlKey || event.shiftKey || event.altKey || event.metaKey ||
        event.deltaX!==0 || event.deltaZ!==0 || !Number.isFinite(event.deltaY) || event.deltaY===0 ||
        !Number.isFinite(event.timeStamp) || event.timeStamp<0 || !event.composedPath().includes(other) ||
        !win.document.hasFocus() || win.document.visibilityState!=="visible") return;
    if (g.selectedTab!==other || g.visibleTabs.at(-1)!==other ||
        other.linkedBrowser.currentURI.spec!=="about:blank") {
      receipt.reject(new Error("wheel target changed"));
      return;
    }
    receipt.resolve(event.timeStamp);
  }
  const timer = win.setTimeout(()=>receipt.reject(new Error("wheel input deadline")),${manualWaitMs});
  try {
    other.addEventListener("wheel",wheel,{capture:true,passive:true});
    win.document.getElementById("navigator-toolbox").append(prompt);
    check(prompt.getBoundingClientRect().height>0,"visible wheel instruction");
    return await receipt.promise;
  } finally {
    win.clearTimeout(timer);
    other.removeEventListener("wheel",wheel,true);
    prompt.remove();
  }
}
`;

// Executed in the existing owned test window only. Health is sampled on the
// independent Back child while Findbar is replaced. active() still measures
// each new Findbar child using the regular IPC and memory limits.
export const manualScenario = String.raw`
if (manualInput) {
  const allowed = ${manualPointer.toString()};
  const gfx = Components.classes["@mozilla.org/gfx/info;1"].getService(Ci.nsIGfxInfo);
  check(gfx.isHeadless===false && peer && !PrivateBrowsingUtils.isWindowPrivate(win),
    "visible test browser with independent peer");
  function peerHealth() {
    const sent = ChromeUtils.now();
    return peer.actor.sendQuery("Health").then(version=>{
      const elapsed = ChromeUtils.now()-sent;
      check(version==="v1" && elapsed<=smokeLimits.healthMs, "peer responds during input");
      return elapsed;
    });
  }
  async function peerMemory() {
    const row = await summary(peer);
    check(row?.childID===peer.childID && row.memory>0 && peer.proc.canSend,
      "same Back process throughout manual load");
    return row.memory;
  }
  const nextTurn = () => new Promise(resolve=>
    Services.tm.dispatchToMainThread(()=>resolve(win.performance.now())));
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
    try {
      other.addEventListener("pointerdown",pointer,true);
      other.addEventListener("pointerup",release,true);
      g.tabContainer.addEventListener("TabSelect",selection,true);
      win.document.getElementById("navigator-toolbox").append(prompt);
      check(prompt.getBoundingClientRect().height>0, "visible manual input instruction");
      const timestamp = await down.promise;
      win.clearTimeout(timer);
      timer = win.setTimeout(()=>{
        selected.reject(new Error("TabSelect deadline"));
        released.reject(new Error("mouse release deadline"));
      },smokeLimits.tabSwitchMs);
      prompt.remove();
      const ping = peerHealth();
      const turn = selected.promise.then(nextTurn);
      const [peerHealthMs, selectedAt, turnAt] = await Promise.all([
        ping, selected.promise, turn, released.promise,
        phase==="window" ? released.promise.then(work) : work(),
      ]);
      check(g.selectedTab===other && turnAt-timestamp<=smokeLimits.tabSwitchMs,
        "manual selection stays within switch budget");
      samples.push({phase,selectedMs:selectedAt-timestamp,nextTurnMs:turnAt-timestamp,
        peerHealthMs,peerBytes:await peerMemory()});
      g.selectedTab = before;
      resources("manual "+phase,1);
    } finally {
      win.clearTimeout(timer);
      prompt.remove();
      g.tabContainer.removeEventListener("TabSelect",selection,true);
      other.removeEventListener("pointerdown",pointer,true);
      other.removeEventListener("pointerup",release,true);
      if (g.selectedTab!==before && before.isConnected) g.selectedTab = before;
    }
    check(g.selectedTab===before,"original tab selected after click input");
  }
  ${manualWheelPrompt}
  async function wheelSample(phase,work) {
    const tabs = [...g.tabs];
    check(g.selectedTab===before && g.visibleTabs.at(-1)===other &&
      other.linkedBrowser.currentURI.spec==="about:blank","expected wheel target tab");
    try {
      g.selectedTab = other;
      const timestamp = await wheelPrompt(samples.length-${phases.length}+1);
      const [turnAt,peerHealthMs,completedAt] = await Promise.all([
        nextTurn(),peerHealth(),Promise.resolve(work()).then(()=>win.performance.now()),
      ]);
      const wheelTurnMs = turnAt-timestamp;
      const operationMs = completedAt-timestamp;
      check(wheelTurnMs>=0 && wheelTurnMs<=smokeLimits.tabSwitchMs && operationMs>=0 &&
        g.selectedTab===other && g.tabs.length===tabs.length && tabs.every((tab,i)=>g.tabs[i]===tab) &&
        other.linkedBrowser.currentURI.spec==="about:blank","wheel turn within budget and target intact");
      samples.push({phase,wheelTurnMs,operationMs,peerHealthMs,peerBytes:await peerMemory()});
      resources("wheel "+phase,1);
    } finally {
      if (before.isConnected) g.selectedTab = before;
    }
    check(g.selectedTab===before,"original tab selected after wheel input");
  }
  async function series(label,measure) {
    await measure("baseline",()=>{});
    for (const index of [1,2]) {
      await measure("update",()=>change("update","v2"));
      await gone(target);
      const updated = await active(label+" update "+index,"v2");
      await measure("rollback",()=>change("rollback"));
      await gone(updated);
      target = await active(label+" rollback "+index,"v1");
      await measure("window",()=>closeSecond(label+" "+index,target));
    }
    await measure("final",()=>{});
  }
  await series("manual",sample);
  if (manualWheel) await series("wheel",wheelSample);
}
`;
