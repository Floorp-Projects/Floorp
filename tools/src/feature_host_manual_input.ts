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

function inputMeasurements(rows: unknown, wheel: boolean) {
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
  return {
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

export function manualInputEvidence(
  rows: unknown,
  ask: typeof confirm,
  wheel = false,
) {
  const measured = inputMeasurements(rows, wheel);
  assert(
    ask(
      wheel
        ? "Did you make ALL 8 clicks and ALL 8 wheel movements with a local physical mouse, without a touchpad, automation, emulation or remote input?"
        : "Did you make ALL 8 prompted selections with a local physical mouse, without automation, emulation or remote input?",
    ),
    "Manual run was not confirmed",
  );
  return { provenance: "operator-reported local physical mouse", ...measured };
}

export function syntheticInputEvidence(rows: unknown) {
  return {
    provenance: "Gecko synthetic mouse and wheel events",
    ...inputMeasurements(rows, true),
  };
}

// Only the synthetic script includes a widget input source. Never target a
// page, another window or a tab selected by coordinates alone.
const widgetInput = String.raw`
  async function synthesize(wheel) {
    const center = () => {
      if (!win.document.hasFocus() || win.document.visibilityState!=="visible" ||
          !other.isConnected || g.selectedTab!==(wheel?other:before) ||
          g.visibleTabs.at(-1)!==other || other.linkedBrowser.currentURI.spec!=="about:blank") return;
      const r = other.getBoundingClientRect();
      const x = Math.floor(r.left+r.width/2), y = Math.floor(r.top+r.height/2);
      const hit = win.document.elementFromPoint(x,y);
      if (r.width>0 && r.height>0 && hit && other.contains(hit) &&
          !hit.closest(".tab-close-button")) return {x,y};
    };
    await until(center,"synthetic blank tab at the hit point");
    const point = center();
    if (!point) throw new Error("synthetic target changed");
    const {x,y} = point;
    const utils = win.windowUtils;
    if (wheel) {
      utils.sendWheelEvent(x,y,0,1,0,win.WheelEvent.DOM_DELTA_LINE,0,0,1,0);
    } else {
      const options = {isAsyncEnabled:false};
      win.synthesizeMouseEvent("mousedown",x,y,{button:0,buttons:1,clickCount:1},options);
      win.synthesizeMouseEvent("mouseup",x,y,{button:0,buttons:0,clickCount:1},options);
    }
  }
`;

// Exercise the gap between a real child replying and Core accepting the
// reply. No test hook or artificial delay is needed in the product.
const heldScenario = String.raw`
  async function holdCandidateStart(input,phase,work,measure) {
    const version = phase==="update" ? "v2" : "v1";
    const label = input+" during "+phase;
    const [original] = dedicated();
    const previous = host.windowPolicyTrial(win);
    const actor = original.getExistingActor("NRWindowPolicyProcess");
    const proto = Object.getPrototypeOf(actor);
    const prior = Object.getOwnPropertyDescriptor(proto,"sendQuery");
    const send = actor.sendQuery;
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    const journal = PathUtils.join(profile,"floorp-feature-"+find,"state.json");
    const tabs = Array.from(g.tabs);
    let replied = 0, published = false, task;
    check(previous?.current() && original.canSend && dedicated().length===1,
      label+" starts with one live policy");
    function intercept(op,...args) {
      const result = send.call(this,op,...args);
      if (op!=="Start" || this.name!=="NRWindowPolicyProcess" ||
          !dedicated().includes(this.manager)) return result;
      const proc = this.manager;
      return result.then(async reply=>{
        check(++replied===1 && reply.pid===proc.osPid && reply.health===version &&
          proc!==original && proc.childID!==original.childID && proc.canSend,
          label+" exact candidate response");
        ready.resolve({proc,started:ChromeUtils.now()});
        await release.promise;
        published = true;
        return reply;
      });
    }
    Object.defineProperty(proto,"sendQuery",{configurable:true,writable:true,value:intercept});
    try {
      task = work();
      const {proc, started} = await Promise.race([ready.promise,
        task.then(()=>{ throw new Error("missing candidate response"); })]);
      const unchanged = () => !published && replied===1 && proc.canSend &&
        dedicated().length===1 && dedicated()[0]===proc &&
        previous.signal.aborted && !previous.current() && !host.windowPolicyTrial(win) &&
        placement===null && visibility==="user-setting" && peer.proc.canSend &&
        host.diagnostics.pending?.phase==="OLD_STOPPED" && host.diagnostics.pending.op===phase &&
        tabs.length===g.tabs.length && tabs.every((tab,i)=>tab===g.tabs[i]);
      const record = await IOUtils.readUTF8(journal);
      check(unchanged() && record===JSON.stringify(host.diagnostics),
        label+" old generation retired and new one unpublished");
      let observed = false;
      await measure(phase,async()=>{
        let denied=false;
        try { previous.include(true); }
        catch(error){ denied=error.message==="window policy changed"; }
        const after = await IOUtils.readUTF8(journal);
        check(denied && unchanged() && g.selectedTab===other &&
          after===record && after===JSON.stringify(host.diagnostics),
          label+" input takes effect while stale policy and candidate have no write access");
        heldStarts.push({input,phase,pid:proc.osPid,childID:proc.childID,heldMs:ChromeUtils.now()-started});
        observed=true;
        release.resolve();
        await task;
      });
      check(observed && published && host.windowPolicyTrial(win)?.current() &&
        host.diagnostics.selectedVersion===version && proc.canSend && dedicated()[0]===proc,
        label+" same candidate published after input");
    } finally {
      release.resolve();
      if(prior)Object.defineProperty(proto,"sendQuery",prior);
      else delete proto.sendQuery;
      await task?.catch(()=>{});
    }
  }
`;

// Observe the one owned tab passively. No event or wheel delta leaves this listener.
function wheelScript(synthetic: boolean) {
  return String.raw`
async function wheelPrompt(index) {
  const prompt = win.document.createXULElement("label");
  prompt.setAttribute("value","UV-25  "+index+"/8   ${
    synthetic
      ? "Synthetic wheel over the last blank tab"
      : "Roll the mouse wheel one notch over the last blank tab. No clicks or keys."
  }");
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
    ${synthetic ? "await synthesize(true);" : ""}
    return await receipt.promise;
  } finally {
    win.clearTimeout(timer);
    other.removeEventListener("wheel",wheel,true);
    prompt.remove();
  }
}
`;
}
export const manualWheelPrompt = wheelScript(false);

// Executed in the existing owned test window only. Health is sampled on the
// independent Back child while Findbar is replaced. active() still measures
// each new Findbar child using the regular IPC and memory limits.
function inputScript(synthetic: boolean) {
  const label = synthetic ? "synthetic" : "manual";
  return String.raw`
if (${synthetic ? "syntheticInput" : "manualInput"}) {
  ${synthetic ? widgetInput + heldScenario : ""}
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
      "same Back process throughout ${label} load");
    return row.memory;
  }
  const nextTurn = () => new Promise(resolve=>
    Services.tm.dispatchToMainThread(()=>resolve(win.performance.now())));
  async function sample(phase, work) {
    check(g.selectedTab===before && g.visibleTabs.at(-1)===other &&
      other.linkedBrowser.currentURI.spec==="about:blank", "expected blank target tab");
    const prompt = win.document.createXULElement("label");
    prompt.setAttribute("value","UV-25  "+(samples.length+1)+"/8   ${
    synthetic
      ? "Synthetic click on the last blank tab"
      : "Click the last blank tab once with your physical mouse"
  }");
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
    let timer = win.setTimeout(()=>down.reject(new Error("${
    synthetic ? "synthetic" : "physical"
  } input deadline")),${manualWaitMs});
    try {
      other.addEventListener("pointerdown",pointer,true);
      other.addEventListener("pointerup",release,true);
      g.tabContainer.addEventListener("TabSelect",selection,true);
      win.document.getElementById("navigator-toolbox").append(prompt);
      check(prompt.getBoundingClientRect().height>0, "visible ${label} input instruction");
      ${synthetic ? "await synthesize(false);" : ""}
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
        "${label} selection stays within switch budget");
      samples.push({phase,selectedMs:selectedAt-timestamp,nextTurnMs:turnAt-timestamp,
        peerHealthMs,peerBytes:await peerMemory()});
      g.selectedTab = before;
      resources("${label} "+phase,1);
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
  ${wheelScript(synthetic)}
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
      resources("${synthetic ? "synthetic wheel" : "wheel"} "+phase,1);
    } finally {
      if (before.isConnected) g.selectedTab = before;
    }
    check(g.selectedTab===before,"original tab selected after wheel input");
  }
  async function series(label,measure) {
    ${
    synthetic
      ? `const replace = (phase,work) => holdStart
      ? holdCandidateStart(measure===sample?"click":"wheel",phase,work,measure)
      : measure(phase,work);`
      : "const replace=measure;"
  }
    await measure("baseline",()=>{});
    for (const index of [1,2]) {
      await replace("update",()=>change("update","v2"));
      await gone(target);
      const updated = await active(label+" update "+index,"v2");
      await replace("rollback",()=>change("rollback"));
      await gone(updated);
      target = await active(label+" rollback "+index,"v1");
      await measure("window",()=>closeSecond(label+" "+index,target));
    }
    await measure("final",()=>{});
  }
  await series("${label}",sample);
  ${synthetic ? "" : "if (manualWheel) "}await series("${
    synthetic ? "synthetic wheel" : "wheel"
  }",wheelSample);
}
`;
}
export const manualScenario = inputScript(false);
export const syntheticScenario = inputScript(true);
