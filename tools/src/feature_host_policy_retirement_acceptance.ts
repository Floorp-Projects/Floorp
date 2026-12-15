// SPDX-License-Identifier: MPL-2.0

// UV-05/06/07. Run with --bundled-test against a local feature-host-test
// assembly. Each existing policy uses its own test root and real process.
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

const { args, assembly } = nativeQAArguments(Deno.args);
if (!assembly || args.length) throw new Error("Expected --bundled-test");

const observerLifetime = String.raw`
  const {M0FeatureHost} = load("FeatureHost");
  const {observeFindbarPlacement} = load("FindbarPlacement");
  const host=await M0FeatureHost.openFindbarPlacement();
  const topics=["domwindowopened","browser-delayed-startup-finished","domwindowclosed","quit-application-granted"];
  const observers=topic=>{
    const list=Services.obs.enumerateObservers(topic), values=new Set();
    while(list.hasMoreElements()) values.add(list.getNext());
    return values;
  };
  function installed(){
    const [opened,...others]=topics.map(observers);
    const matching=[...opened].filter(o=>others.every(set=>set.has(o)));
    check(matching.length===1,"only the dedicated host observes the four window and shutdown topics");
    return matching[0].QueryInterface(Components.interfaces.nsIObserver);
  }
  const processes=()=>ChromeUtils.getAllDOMProcesses().filter(p=>p.canSend &&
    /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
  const current=()=>host.windowLifecycleDiagnosticsForTests;
  const firstValues=[], laterValues=[];
  const release=observeFindbarPlacement(first,v=>firstValues.push(v));
  let second,unsubscribe;
  const selection=first.gBrowser.selectedTab;
  try {
    await until(()=>firstValues.at(-1)==="top" && host.windowIdsForTests.length===1,"first window connected");
    const old=installed();
    const [initial]=processes();
    check(initial && processes().length===1 && initial.osPid!==pid &&
      await initial.getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v1",
      "initial dedicated Findbar process");
    const oldChild=initial.childID;
    const stopped=await host.disable("stop-observer",host.diagnostics.stateRevision);
    check(stopped.status==="succeeded" && !current().observers && !current().tracked &&
      topics.every(topic=>!observers(topic).has(old)) && firstValues.at(-1)===null,
      "all original observers removed while disabled");
    second=first.OpenBrowserWindow();
    await until(()=>bundledReady(second),"later normal window ready");
    const other=second.gBrowser.selectedTab;
    unsubscribe=observeFindbarPlacement(second,v=>laterValues.push(v));
    const init=second.gBrowserInit;
    const before=Object.getOwnPropertyDescriptor(init,"delayedStartupFinished");
    let live;
    try {
      // Hold only the host's next admission. Never broadcast a synthetic
      // readiness or shutdown notification to Gecko or to another host.
      Object.defineProperty(init,"delayedStartupFinished",{configurable:true,value:false});
      const enabled=await host.enable("start-observer",host.diagnostics.stateRevision);
      live=installed();
      check(enabled.status==="succeeded" && current().pendingStartup===1 && current().tracked===2 &&
        host.windowIdsForTests.length===1 && firstValues.at(-1)==="top" && laterValues.length===1 &&
        laterValues[0]===null,"new generation publishes only the ready document");
      old.observe(second,topics[1],"");
      check(current().pendingStartup===1 && !current().admissionTasks &&
        host.windowIdsForTests.length===1 && laterValues.length===1,
        "old readiness cannot admit the next generation's pending document");
      // A message delivered to the current observer can still predate
      // the current document. The window's own readiness is authoritative.
      live.observe(second,topics[1],"");
      check(current().pendingStartup===1 && !current().admissionTasks &&
        host.windowIdsForTests.length===1 && host.runningScopeDiagnosticsForTests.childScopes===1 &&
        laterValues.length===1 && firstValues.at(-1)==="top",
        "early readiness notification cannot publish or consume the current wait");
    } finally {
      if(before) Object.defineProperty(init,"delayedStartupFinished",before);
      else delete init.delayedStartupFinished;
    }
    live.observe(second,topics[1],"");
    live.observe(second,topics[1],"");
    await until(()=>host.windowIdsForTests.length===2 && !current().admissionTasks &&
      laterValues.at(-1)==="top","only the current observer admits the second document");
    const next=processes();
    const newChild=next[0]?.childID;
    const ids=host.windowIdsForTests.join();
    const record=JSON.stringify(host.diagnostics);
    check(next.length===1 && newChild>0 && newChild!==oldChild && !current().pendingStartup &&
      host.runningScopeDiagnosticsForTests.childScopes===2,"two attachments on the replacement process");
    old.observe(first,topics[2],"");
    old.observe(second,topics[2],"");
    old.observe(null,topics[3],"");
    check(host.windowIdsForTests.join()===ids && current().observers && current().tracked===2 &&
      !current().pendingDetaches && host.runningScopeDiagnosticsForTests.resources===2 &&
      await next[0].getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v1" &&
      JSON.stringify(host.diagnostics)===record && first.gBrowser.selectedTab===selection &&
      second.gBrowser.selectedTab===other && firstValues.join()==="top,,top" &&
      laterValues.join()===",top","retired close and shutdown cannot stop or detach the replacement");
    second.close();
    await until(()=>second.closed && current().tracked===1 && !current().pendingDetaches &&
      host.windowIdsForTests.length===1,"current real close withdraws just one document");
    const disabled=await host.disable("final-observer",host.diagnostics.stateRevision);
    check(disabled.status==="succeeded" && !current().tracked && !current().observers &&
      !host.runningScopeDiagnosticsForTests.resources && !host.runningScopeDiagnosticsForTests.childScopes &&
      topics.every(topic=>!observers(topic).has(live)) && firstValues.at(-1)===null,
      "current disable clears the remaining window and subscriptions");
    return {checks,oldChild,newChild,firstValues,laterValues,runtime:Services.appinfo.version};
  } finally {
    release();
    unsubscribe?.();
    if(second && !second.closed) second.close();
    await host.shutdown();
  }
`;

const script = String.raw`
  const load = name => ChromeUtils.importESModule(base+"feature-host/"+name+".sys.mjs");
  if (boot==="observer") {
    ${observerLifetime}
  }
  const {createFeatureHostForTests}=load("FeatureHost");
  const policies = [
    ["FindbarPlacement", "FINDBAR_PLACEMENT", "", "top", "browser-default"],
    ["BackButtonVisibility","BACK_BUTTON_VISIBILITY","back-","user-setting","browser-default"],
    ["ForwardButtonVisibility","FORWARD_BUTTON_VISIBILITY","forward-","user-setting","browser-default"],
    ["MultirowNewtabPlacement","MULTIROW_NEWTAB","multirow-","user-setting","strip-end"],
    ["TabStripWheelGuard","TAB_STRIP_WHEEL_GUARD","wheel-","user-setting","axis-only"],
  ];
  const tabs=Array.from(first.gBrowser.tabs), selected=first.gBrowser.selectedTab;
  const samples=[];
  // Use a stopped policy to control the exact admission call. Intercept
  // only its synchronous registrations on this real document. For load,
  // control the two readiness reads for the duration of that call only.
  const registrations = [];
  const actions=["normal","throw-after","stop-before","stop-after","reenter"];
  for (const [event,action] of [
    ...actions.map(action=>["pagehide",action]),
    ...[...actions,"ready-before"].map(action=>["load",action]),
  ]) {
    const label=event+" "+action;
    const session = await createFeatureHostForTests(load("FindbarPlacement").FINDBAR_PLACEMENT_DEFINITION,
      true,undefined,false,{excludeWindowsForTests:true});
    const {host}=session;
    const nativeAdd=first.addEventListener, nativeRemove=first.removeEventListener;
    const ownAdd=Object.getOwnPropertyDescriptor(first,"addEventListener");
    const ownRemove=Object.getOwnPropertyDescriptor(first,"removeEventListener");
    const live=new Set();
    const injected=new Error("after native "+event+" registration");
    const init=first.gBrowserInit, doc=first.document;
    const ownReady=Object.getOwnPropertyDescriptor(init,"delayedStartupFinished");
    const ownState=Object.getOwnPropertyDescriptor(doc,"readyState");
    const restoreReady=()=>{
      if(event!=="load") return;
      if(ownReady) Object.defineProperty(init,"delayedStartupFinished",ownReady);
      else delete init.delayedStartupFinished;
      if(ownState) Object.defineProperty(doc,"readyState",ownState);
      else delete doc.readyState;
    };
    let attempts=0,intercept=false,failed=false;
    try {
      const result=await host.disable("hold-window-registration",host.diagnostics.stateRevision);
      check(result.status==="succeeded" && host.evaluationCountForTests===1 &&
        host.windowLifecycleDiagnosticsForTests.tracked===0,label+" stopped the isolated policy before admission");
      Object.defineProperty(first,"addEventListener",{configurable:true,value(type,fn,capture){
        if (!intercept || type!==event || (event==="pagehide" ? capture!==true : capture?.once!==true))
          return nativeAdd.apply(this,arguments);
        const outer = ++attempts===1;
        if (outer && action==="stop-before") void session.shutdown();
        if (outer && action==="ready-before") restoreReady();
        nativeAdd.apply(this,arguments);
        live.add(fn);
        if (!outer) return;
        if (action==="throw-after") throw injected;
        if (action==="stop-after") void session.shutdown();
        if (action==="reenter") session.useOnlyWindowForTests(first);
      }});
      Object.defineProperty(first,"removeEventListener",{configurable:true,value(type,fn,capture){
        nativeRemove.apply(this,arguments);
        if(type===event && (event==="pagehide" ? capture===true : !capture)) live.delete(fn);
      }});
      try {
        if (event==="load") {
          Object.defineProperty(init,"delayedStartupFinished",{configurable:true,value:false});
          Object.defineProperty(doc,"readyState",{configurable:true,value:"loading"});
        }
        intercept=true;
        session.useOnlyWindowForTests(first);
      }
      catch(error) {
        if(error!==injected) throw error;
        failed=true;
      } finally { intercept=false; restoreReady(); }
      const {tracked,pendingStartup}=host.windowLifecycleDiagnosticsForTests;
      const admitted=!!host.windowIdForTests(first);
      const installed=live.size;
      if (event==="load" && (action==="normal" || action==="reenter")){
        for(const listener of [...live]) listener.call(first,new first.Event("load"));
        check(host.windowIdForTests(first) && !live.size &&
          !host.windowLifecycleDiagnosticsForTests.pendingStartup,label+" ready once without a retained waiter");
      }
      const report=await session.shutdownForRestartForTests();
      const after=host.windowLifecycleDiagnosticsForTests;
      check(attempts>0 && failed===(action==="throw-after") && !report.errors.length && !report.timedOut &&
        !after.observers && !after.tracked && !after.pendingStartup && !after.readyWaiters &&
        first.gBrowser.selectedTab===selected && !first.closed,label+" Core status after shutdown");
      registrations.push({event,action,label,attempts,tracked,pendingStartup,admitted,installed,after:live.size});
    } finally {
      if(ownAdd) Object.defineProperty(first,"addEventListener",ownAdd);
      else delete first.addEventListener;
      if(ownRemove) Object.defineProperty(first,"removeEventListener",ownRemove);
      else delete first.removeEventListener;
      for (const fn of live) nativeRemove.call(first,event,fn,event==="pagehide");
      await session.cleanup();
    }
  }
  for (const sample of registrations) {
    const expected = ["normal","reenter"].includes(sample.action) ? 1 : 0;
    const tracked = sample.event==="pagehide" ? expected : Number(sample.action==="ready-before");
    const pending = sample.event==="load" ? expected : 0;
    check(sample.attempts===1 && sample.installed===expected && sample.tracked===tracked &&
      sample.pendingStartup===pending && sample.admitted===!!tracked && sample.after===0,
      sample.label+" no extra listeners, installed="+sample.installed+
      " tracked="+sample.tracked+" pending="+sample.pendingStartup+" remaining="+sample.after);
  }
  for (const [name,key,prefix,v1,v2] of policies) {
    const module=load(name);
    const definition=module[key+"_DEFINITION"];
    const observe=module["observe"+name];
    const children=()=>ChromeUtils.getAllDOMProcesses().filter(p=>
      p.canSend && p.osPid>0 && p.osPid!==pid && p.childID>0 &&
      p.remoteType.startsWith("webIsolated=https://fh-"+prefix) &&
      /^[a-f0-9-]{36}\.invalid$/.test(p.remoteType.slice(("webIsolated=https://fh-"+prefix).length)) &&
      p.getExistingActor("NRWindowPolicyProcess"));
    check(!children().length,name+" no previous child");
    const session=await createFeatureHostForTests(definition,true,undefined,false,{onlyWindowsForTests:[first]});
    const {host}=session;
    const releases=[], firstValues=[], peerValues=[], nested=[];
    let replacement;
    try {
      const [old]=children();
      check(old && children().length===1 &&
        await old.getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v1",name+" dedicated v1 child");
      const info=(await ChromeUtils.requestProcInfo()).children.find(row=>row.childID===old.childID);
      check(info?.type==="webIsolated" && info.pid===old.osPid && !info.windows.length,name+" distinct headless process");
      const original={pid:old.osPid,childID:old.childID};
      releases.push(observe(first,value=>{
        firstValues.push(value);
        if (value!==v2) return;
        const next=children().filter(p=>p.childID!==original.childID);
        if (next.length===1) replacement={pid:next[0].osPid,childID:next[0].childID};
        void session.shutdown();
        observe(first,value=>nested.push(value))();
      }));
      releases.push(observe(first,value=>peerValues.push(value)));
      const tx="retire-during-publication";
      const outcome=await host.update(tx,host.diagnostics.stateRevision,"v2");
      const report=await session.shutdownForRestartForTests();
      check(replacement && replacement.childID!==original.childID && host.evaluationCountForTests===2,
        name+" distinct v2 child at publication");
      const receipt=(await IOUtils.readJSON(PathUtils.join(session.root,"state.json"))).lastOutcome;
      check(outcome.status==="failed_quarantined" && receipt?.txId===tx && receipt.status===outcome.status,
        name+" interrupted publication does not record success");
      check(JSON.stringify(firstValues)===JSON.stringify([v1,null,v2,null]),name+" first subscriber receives both withdrawals");
      check(JSON.stringify(peerValues)===JSON.stringify([v1,null,null]),name+" no retired delivery to next subscriber");
      check(nested.length===1 && nested[0]===null,name+" no retired snapshot inside shutdown");
      const scope=host.runningScopeDiagnosticsForTests;
      check(!report.errors.length && !report.timedOut && !scope.resources && !scope.childScopes &&
        !host.runningLifecycleForTests,name+" no remaining owner or cleanup error");
      await until(async()=>!(await ChromeUtils.requestProcInfo()).children.some(
        row=>row.childID===original.childID || row.childID===replacement.childID),name+" both children exited");
      check(!children().length && first.gBrowser.selectedTab===selected &&
        first.gBrowser.tabs.length===tabs.length && tabs.every((t,i)=>first.gBrowser.tabs[i]===t),
        name+" no process or tab effects remain");
      samples.push({name,original,replacement,firstValues,peerValues,nested});
    } finally {
      for (const release of releases) release();
      await session.cleanup();
    }
  }
  return {checks,samples,registrations,runtime:Services.appinfo.version};
`;

const cases: ReturnType<Parameters<typeof runNativeQA>[2]> = [{
  boot: "observer",
  prefs: {
    "noraneko.features.enabled": JSON.stringify({ common: [], static: [] }),
    "dom.ipc.processPrelaunch.enabled": false,
    "nora.dev.findbar_placement_feature": true,
    "nora.dev.findbar_placement_process": true,
  },
}, {
  boot: "retirement",
  prefs: {
    "noraneko.features.enabled": JSON.stringify({ common: [], static: [] }),
    "dom.ipc.processPrelaunch.enabled": false,
    "nora.dev.findbar_placement_process": true,
    "nora.dev.back_button_visibility_process": true,
    "nora.dev.forward_button_visibility_process": true,
    "nora.dev.multirow_newtab_process": true,
    "nora.dev.tab_strip_wheel_guard_process": true,
  },
}];
await runNativeQA("feature-policy-retirement", script, () => cases, assembly);
