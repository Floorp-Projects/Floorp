// SPDX-License-Identifier: MPL-2.0

// FH-R02/R03/R09, UV-03/04/18. Explicit Linux dev opt-in, synthetic lazy
// SessionStore restore. No Feature is needed to resume after a native close.
// deno run -A tools/src/feature_host_tab_identity_capacity_acceptance.ts
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

const exercise = `
  const limit = 4096;
  const key = "floorp-core-tab-id";
  const marker = nonce+"-position";
  const witness = nonce+"-ordered-ids";
  const gb = first.gBrowser;
  const tabs = () => Array.from(gb.tabs);
  const read = t => ss.getCustomTabValue(t,key);
  const valid = t => /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(read(t));
  const absent = t => !Object.hasOwn(ss.getInternalObjectState(t) ?? {},key) && read(t)==="";
  const turn = () => new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
  const label = t => ss.getCustomTabValue(t,marker);
  const url = i => "about:robots#capacity-"+nonce+"-"+i;
  const {isTabRestoreReady}=ChromeUtils.importESModule(base+"feature-host/TabSession.sys.mjs");
  check(windows().length===1 && !PrivateBrowsingUtils.isWindowPrivate(first) &&
    prefs.prefHasUserValue("nora.dev.tab_session_identity") &&
    prefs.getBoolPref("nora.dev.tab_session_identity") && isTabRestoreReady(first),
    "ready ordinary window with explicit trial permission");
  const original=gb.selectedTab;
  const menu=()=>first.document.getElementById("floorp-feature-recovery");
  await until(()=>menu() && valid(original),"initial identity and Core menu");
  const originalId=read(original);
  const start=first.performance.now();
  let restored=0, removed=0, turns=0, longest=0;
  if(boot==="overflow"){
    check(tabs().length===1 && !label(original),"only the original tab exists");
    const events=[];
    const record=event=>events.push([event.type,isTabRestoreReady(first)]);
    for(const type of ["SSWindowStateBusy","SSWindowStateReady"]) first.addEventListener(type,record);
    try {
      const pending=Array.from({length:limit},(_,i)=>({
        entries:[{url:url(i)}],index:1,extData:{[marker]:String(i)}
      }));
      ss.setWindowState(first,JSON.stringify({windows:[{tabs:pending,selected:1}]}),false);
      await until(()=>events.length>=2 && isTabRestoreReady(first) && gb.tabs.length===limit+1,
        "native overflow restore");
      await turn();
      await turn();
      restored=first.performance.now()-start;
      check(events[0][0]==="SSWindowStateBusy" && !events[0][1] &&
        events.at(-1)[0]==="SSWindowStateReady" && events.at(-1)[1],
        "Core followed the native busy and ready transitions");
    } finally {
      for(const type of ["SSWindowStateBusy","SSWindowStateReady"]) first.removeEventListener(type,record);
    }
    const all=tabs();
    check(all[0]===original && read(original)===originalId && all.length===limit+1 &&
      all.slice(1).every((t,i)=>label(t)===String(i) && absent(t)),
      "4,097 live tabs leave the original ID intact and all new records unassigned");
    check(all.filter(t=>t.hasAttribute("pending")).length>=limit-2 && menu() && !menu().hidden,
      "lazy tabs remain pending and Core recovery remains available above capacity");
    gb.selectedTab=original;
    const last=all.at(-1);
    const before=first.performance.now();
    gb.removeTab(last,{animate:false});
    let sampled=before;
    while (!valid(all[1]) && first.performance.now()-before<20000) {
      await turn();
      const now=first.performance.now();
      longest=Math.max(longest,now-sampled);
      sampled=now;
      ++turns;
    }
    menu().querySelector("menupopup").dispatchEvent(new first.Event("popupshowing",{bubbles:true}));
    check(valid(all[1]) && absent(all.at(-2)) && !menu().hidden &&
      !first.document.getElementById("floorp-feature-recovery-startup").disabled &&
      gb.selectedTab===original && read(original)===originalId,
      "Core recovery is operable between first and last assignments");
    await until(()=>!last.isConnected && gb.tabs.length===limit && valid(all.at(-2)),
      "native close resumes the trial without another TabOpen");
    removed=first.performance.now()-before;
    check(read(original)===originalId && all.slice(0,-1).every((t,i)=>gb.tabs[i]===t),
      "only the closed tab leaves the strip");
  }
  const live=tabs();
  check(live.length===limit && gb.selectedTab===original && live[0]===original &&
    live.every(valid) && new Set(live.map(read)).size===limit &&
    live.slice(1).every((t,i)=>label(t)===String(i)),
    "4,096 unique IDs in the original order with the same selected tab: "+boot);
  check(live.filter(t=>t.hasAttribute("pending")).length>=limit-2 &&
    [1,2048,4095].every(i=>JSON.parse(ss.getTabState(live[i])).entries[0].url===url(i-1)),
    "first, middle and last pending records keep their histories: "+boot);
  const bytes=new first.TextEncoder().encode(JSON.stringify([nonce,live.map(read)]));
  const digest=Array.from(new Uint8Array(await first.crypto.subtle.digest("SHA-256",bytes)),
    byte=>byte.toString(16).padStart(2,"0")).join("");
  if (boot==="overflow") ss.setCustomWindowValue(first,witness,digest);
  else check(ss.getCustomWindowValue(first,witness)===digest,
    "restart preserves the entire ordered ID sequence");
  check(!!menu() && !menu().hidden && isTabRestoreReady(first),"Core still ready: "+boot);
  return {checks,runtime:Services.appinfo.version,live:live.length,
    pending:live.filter(t=>t.hasAttribute("pending")).length,
    ...(boot==="overflow"?{restoreMs:restored,closeToLastAssignmentMs:removed,
      turnsBeforeFirst:turns,longestTurnBeforeFirstMs:longest}:{})};
`;

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  if (args.length) throw new Error("Expected no arguments or --bundled-test");
  const prefs = {
    "noraneko.features.enabled": JSON.stringify({ common: [], static: [] }),
    "nora.dev.tab_session_identity": true,
    "browser.sessionstore.restore_on_demand": true,
  };
  await runNativeQA("feature-tab-capacity", exercise, () => [
    { boot: "overflow", prefs },
    { boot: "restored", restartPrevious: true, prefs },
  ], assembly);
}
