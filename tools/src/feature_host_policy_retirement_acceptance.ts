// SPDX-License-Identifier: MPL-2.0

// UV-04/05/06/07. Run with --bundled-test against a local feature-host-test
// assembly. Each existing policy uses its own test root and real process.
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

const { args, assembly } = nativeQAArguments(Deno.args);
const stalled = args.length === 1 && args[0] === "--stalled-restore";
if (!assembly || (args.length && !stalled)) {
  throw new Error("Expected --bundled-test [--stalled-restore]");
}

// Hold the global Core milestone on a disposable profile after the real
// restore. Reopen the previously active pinned host manually. Its two callers
// must share one opening without reserving a startup attempt too early.
const restoredBeforeActivation = String.raw`
    const {M0FeatureHost,m0PayloadEvaluationsForTests:evaluations}=load("FeatureHost");
    const {observeFindbarPlacement}=load("FindbarPlacement");
    const {SessionStore:store}=ChromeUtils.importESModule(
      "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs");
    const key="promiseAllWindowsRestored";
    const before=Object.getOwnPropertyDescriptor(store,key);
    const file=PathUtils.join(profile,"floorp-feature-findbar-placement","state.json");
    const processes=()=>ChromeUtils.getAllDOMProcesses().filter(p=>p.canSend &&
      /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
    const open=()=>M0FeatureHost.openFindbarPlacement();
    const original=await open();
    const [child]=processes();
    check(child && processes().length===1 && original.recoveryStatus==="active" &&
      original.windowPolicyTrial(first)?.current() && evaluations()===1,
      "the automatically opened policy has a real child");
    const stoppedOriginal=await original.shutdown();
    check(!stoppedOriginal.errors.length && !stoppedOriginal.timedOut,"initial host released");
    await until(()=>!child.canSend && !processes().length,"initial child exited");
    const snapshot=await IOUtils.readUTF8(file);
    const initial=JSON.parse(snapshot);
    check(initial.desiredEnabled && initial.selectedVersion==="v1" && !initial.pending &&
      !initial.attempt && !initial.blockedReason && initial.lastOutcome.status==="succeeded",
      "real enabled selection without interrupted work");
    const firstValues=[];
    const release=observeFindbarPlacement(first,v=>firstValues.push(v));
    const gate=Promise.withResolvers(), entered=Promise.withResolvers();
    let reads=0,host;
    const restore=()=>{
      if(before) Object.defineProperty(store,key,before);
      else delete store[key];
    };
    try {
      Object.defineProperty(store,key,{configurable:true,get(){
        reads++;
        entered.resolve();
        return gate.promise;
      }});
      const began=ChromeUtils.now();
      const owners=Promise.allSettled([open(),open()]);
      const held=await Promise.race([entered.promise.then(()=>true),owners.then(()=>false)]);
      check(held && reads===1 && evaluations()===1 && !processes().length,
        "one pending Core restoration before allocating a new policy child ("+
          [held,reads,evaluations(),processes().length].join()+")");
      check(await IOUtils.readUTF8(file)===snapshot,
        "no startup attempt spent before Core restoration");
      const browser=first.gBrowser, tab=browser.selectedTab;
      const added=browser.addTrustedTab("about:blank",{skipAnimation:true});
      browser.selectedTab=added;
      const menu=first.document.getElementById("floorp-feature-recovery");
      menu.querySelector("menupopup").dispatchEvent(new first.Event("popupshowing",{bubbles:true}));
      check(browser.selectedTab===added && !menu.hidden &&
        !first.document.getElementById("floorp-feature-recovery-startup").disabled &&
        firstValues.length===1 && firstValues[0]===null && evaluations()===1,
        "Core tabs and recovery work with no policy generation");
      if (boot==="restore-reject") gate.reject(new Error("controlled restoration failure"));
      const results=await owners;
      const elapsed=Math.round(ChromeUtils.now()-began);
      check(results.every(r=>r.status==="rejected" && (boot==="restore-reject" ?
        r.reason?.message==="controlled restoration failure" : r.reason?.message==="recovery-deadline")) &&
        (boot==="restore-reject" || (elapsed>=30000 && elapsed<45000)),
        "both callers observe the same bounded failed opening");
      check(reads===1 && evaluations()===1 && !processes().length &&
        await IOUtils.readUTF8(file)===snapshot && browser.selectedTab===added,
        "failure leaves the exact pre-attempt selection and both tabs intact");
      restore();
      host=await open();
      const [active]=processes();
      check(active && active.childID!==child.childID && processes().length===1 && evaluations()===2 &&
        host.recoveryStatus==="active" && host.windowPolicyTrial(first)?.current() &&
        await active.getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v1",
        "a new opening can proceed from the real restored milestone");
      const durable=await IOUtils.readUTF8(file);
      gate.resolve();
      await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
      check(await IOUtils.readUTF8(file)===durable && processes().length===1 &&
        processes()[0]===active && evaluations()===2 && firstValues.join()===",top" &&
        browser.selectedTab===added && browser.tabs.includes(tab),
        "late readiness cannot revive the old opening or reset Core tabs");
      const stopped=await host.disable("stop-"+boot,host.diagnostics.stateRevision);
      check(stopped.status==="succeeded" && !host.windowPolicyTrial(first) && firstValues.join()===",top,",
        "replacement is independently stoppable");
      return {checks,elapsed,firstValues,child:active.childID,runtime:Services.appinfo.version};
    } finally {
      restore();
      gate.resolve();
      release();
      if(host) await host.shutdown();
    }
`;

// Hold the real policy reply in the parent. The independent Core session
// observes native tabs without exposing their data to the Findbar child.
const readinessOrder = String.raw`
    const {openTabSession}=load("TabSession");
    const {FINDBAR_PLACEMENT_DEFINITION:definition}=load("FindbarPlacement");
    const firstReply=boot==="reply-first";
    second=first.OpenBrowserWindow();
    await until(()=>bundledReady(second),"second normal document loaded");
    const other=second.gBrowser.selectedTab;
    unsubscribe=observeFindbarPlacement(second,v=>laterValues.push(v));
    const descriptor=Object.getOwnPropertyDescriptor(actorProto,"sendQuery");
    const send=actorProto.sendQuery;
    const init=second.gBrowserInit;
    const before=Object.getOwnPropertyDescriptor(init,"delayedStartupFinished");
    const startup=second.delayedStartupPromise;
    const startupGate=Promise.withResolvers(), delivery=Promise.withResolvers();
    const captured=Promise.withResolvers();
    const scope=new second.AbortController(), order=[], attached=[];
    let child, surface, observer, opening, enabling, added;
    function restoreFlag() {
      if(before) Object.defineProperty(init,"delayedStartupFinished",before);
      else delete init.delayedStartupFinished;
    }
    function intercept(name,...args) {
      const result=send.call(this,name,...args);
      if(this.name!=="NRWindowPolicyProcess") return result;
      if(name==="Attach") {
        attached.push(JSON.parse(args[0]).windowId);
        return result;
      }
      if(name!=="Start") return result;
      return result.then(async reply=>{
        child=this.manager;
        check(child.canSend && child.osPid!==pid && child.childID!==oldChild &&
          reply.pid===child.osPid && reply.remoteType===child.remoteType &&
          reply.health==="v1" && reply.digest===definition.fixtures.v1.digest &&
          reply.request===JSON.stringify({type:"findbar-placement.register",placement:"top"}),
          "dedicated child returned the actual Start registration");
        captured.resolve();
        await delivery.promise;
        order.push("Start");
        return reply;
      });
    }
    try {
      // Control only this document and this host. Do not send a synthetic
      // startup notification to any other listener.
      Object.defineProperty(init,"delayedStartupFinished",{configurable:true,value:false});
      second.delayedStartupPromise=startupGate.promise;
      check(second.delayedStartupPromise===startupGate.promise,"controlled readiness source");
      const uuid=()=>Services.uuid.generateUUID().toString();
      opening=openTabSession(second,{featureId:"qa-order",generation:1,epoch:uuid()},
        {signal:scope.signal,uuid,now:()=>ChromeUtils.now(),
          eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(second)}).then(session=>surface=session);
      opening.catch(()=>{});
      Object.defineProperty(actorProto,"sendQuery",{configurable:true,writable:true,value:intercept});
      enabling=host.enable("enable-"+boot,host.diagnostics.stateRevision);
      check(await Promise.race([captured.promise.then(()=>true),enabling.then(()=>false)]),
        "Start held before enable completed");
      observer=installed();
      const id=host.windowIdForTests(second);
      observer.observe(second,topics[1],"");
      check(id && current().pendingStartup===1 && !host.windowPolicyTrial(second) &&
        !surface && !attached.length && laterValues.length===1 && laterValues[0]===null,
        "an early signal cannot grant a tab or window operation");
      added=second.gBrowser.addTrustedTab("about:blank",{skipAnimation:true});
      second.gBrowser.selectedTab=added;
      check(added!==other && second.gBrowser.selectedTab===added && !surface &&
        first.gBrowser.selectedTab===selection && !host.windowPolicyTrial(second),
        "Core tab creation and selection during both waits");
      async function deliver() {
        delivery.resolve();
        const result=await enabling;
        check(result.status==="succeeded" && firstValues.join()==="top,,top" &&
          host.windowPolicyTrial(first)?.current(),"primary window has one new owner");
      }
      async function readyDocument() {
        restoreFlag();
        order.push("ready");
        startupGate.resolve();
        observer.observe(second,topics[1],"");
        observer.observe(second,topics[1],"");
        await opening;
      }
      if(firstReply) {
        await deliver();
        check(!surface && !host.windowPolicyTrial(second) && current().pendingStartup===1 &&
          !attached.includes(id) && host.windowIdsForTests.length===1 && laterValues.length===1,
          "policy response cannot open a pending document");
        await readyDocument();
      } else {
        await readyDocument();
        check(surface.current && !host.windowPolicyTrial(second) && !attached.length &&
          !current().pendingStartup && laterValues.length===1 && firstValues.at(-1)===null,
          "ready document grants no policy before Start delivery");
        await deliver();
      }
      await until(()=>!current().admissionTasks && host.windowIdsForTests.length===2 &&
        laterValues.at(-1)==="top","single attachment after both conditions");
      const view=surface.observe(), native=Array.from(second.gBrowser.tabs);
      check(order.join()===(firstReply?"Start,ready":"ready,Start") &&
        attached.length===2 && new Set(attached).size===2 && attached.includes(id) &&
        attached.includes(host.windowIdForTests(first)) && host.windowPolicyTrial(second)?.current() &&
        laterValues.join()===",top" && current().tracked===2 &&
        host.runningScopeDiagnosticsForTests.resources===2 && host.runningScopeDiagnosticsForTests.childScopes===2,
        "same two current registrations in "+boot);
      check(view.tabs.length===native.length && native.includes(added) && native.includes(other) &&
        view.tabs.every((row,i)=>row.selected===(native[i]===added) && !row.hidden && row.persistentId===null) &&
        !surface.changes(view.cursor).length && first.gBrowser.selectedTab===selection,
        "the first snapshot includes exactly the current tabs and selection");
      second.gBrowser.selectedTab=other;
      const changes=surface.changes(view.cursor);
      check(changes.length===1 && changes[0].event==="TabSelect" && changes[0].revision===view.revision+1 &&
        changes[0].origin==="core","one real selection after the snapshot advances the same stream");
      const lease=host.windowPolicyTrial(second);
      const stop=await host.disable("stop-"+boot,host.diagnostics.stateRevision);
      check(stop.status==="succeeded" && !lease.current() && lease.signal.aborted &&
        !current().tracked && !current().observers && !host.runningScopeDiagnosticsForTests.resources &&
        laterValues.join()===",top," && surface.current && surface.observe().tabs.length===native.length &&
        second.gBrowser.selectedTab===other && second.gBrowser.tabs[native.indexOf(added)]===added,
        "policy disable leaves Core observation, selection and user tab intact");
      return {checks,order,attached,oldChild,child:child.childID,firstValues,laterValues,runtime:Services.appinfo.version};
    } finally {
      delivery.resolve();
      startupGate.resolve();
      scope.abort();
      restoreFlag();
      second.delayedStartupPromise=startup;
      if(descriptor) Object.defineProperty(actorProto,"sendQuery",descriptor);
      else delete actorProto.sendQuery;
      await Promise.allSettled([opening,enabling]);
    }
`;

// Hold a real v2 reply at the parent, across the existing lifecycle budget.
// A late reply cannot change the restored owner or the local failure step.
const activationTimeout = String.raw`
    const {featureRecovery:core}=ChromeUtils.importESModule(base+"BrowserGlue.sys.mjs");
    const id="findbar-placement", unavailable=boot==="deadline-diagnostic";
    const start=boot==="deadline-reply" || unavailable;
    const step=start?"process-reply":"window-attachment";
    const expectedStep=unavailable?undefined:step;
    const policy=load("WindowPolicyProcess").WindowPolicyProcess.prototype;
    const phase=Object.getOwnPropertyDescriptor(policy,"activationStepForTests");
    let failures=0;
    const descriptor=Object.getOwnPropertyDescriptor(actorProto,"sendQuery");
    const send=actorProto.sendQuery;
    const gate=Promise.withResolvers(), entered=Promise.withResolvers();
    const tabs=Array.from(first.gBrowser.tabs);
    const revision=host.diagnostics.stateRevision;
    const oldLease=host.windowPolicyTrial(first);
    let candidate, withheld=false, late=false;
    function intercept(name,...args) {
      const result=send.call(this,name,...args);
      if(this.name!=="NRWindowPolicyProcess") return result;
      if(name==="Start" && args[0].version==="v2") candidate=this.manager;
      if(!candidate || this.manager!==candidate || name!==(start?"Start":"Attach")) return result;
      return result.then(async reply=>{
        check(!withheld && candidate.canSend && candidate.childID!==oldChild && candidate.osPid!==pid &&
          (start ? reply.pid===candidate.osPid && reply.health==="v2" : reply===true),
          step+" authentic response from the unpublished child");
        withheld=true;
        entered.resolve();
        await gate.promise;
        late=true;
        return reply;
      });
    }
    try {
      if(unavailable) {
        Object.defineProperty(policy,"activationStepForTests",{...phase,get(){
          if(this.version!=="v2") return phase.get.call(this);
          failures++;
          throw new Error("unavailable-diagnostic-probe");
        }});
      }
      Object.defineProperty(actorProto,"sendQuery",{...descriptor,value:intercept});
      const began=ChromeUtils.now();
      const updating=host.update(boot,revision,"v2");
      await Promise.race([entered.promise,updating]);
      check(withheld && !oldLease.current() && !host.windowPolicyTrial(first) &&
        firstValues.at(-1)===null && !late,step+" awaiting the held reply before publication");
      const outcome=await updating;
      const elapsed=Math.round(ChromeUtils.now()-began);
      check(outcome.status==="failed_restored" && elapsed>=2000 && elapsed<15000 &&
        host.recoveryStatus==="active" && host.diagnostics.selectedVersion==="v1" &&
        firstValues.join()==="top,,top" && !late,
        step+" timed out and restored v1 once in "+elapsed+" ms ("+outcome.status+")");
      await until(()=>!candidate.canSend && processes().length===1,step+" timed out child retired");
      const [active]=processes();
      const restored=host.windowPolicyTrial(first);
      check(active.childID!==candidate.childID && active.childID!==oldChild && restored.current() &&
        await active.getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v1",
        step+" exactly one fresh, responsive fallback");
      const local=()=>core.localDetails().find(row=>row.id===id);
      const failure=local();
      check(failures===(unavailable?1:0) && host.lastActivationFailureForTests==="lifecycle-deadline" &&
        failure?.activationFailure==="lifecycle-deadline" && failure.activationDeadlineStep===expectedStep &&
        !JSON.stringify(failure).includes("unavailable-diagnostic-probe"),
        step+" local detail distinguishes the timed-out phase ("+failure?.activationFailure+"/"+failure?.activationDeadlineStep+")");
      const before=JSON.stringify(host.diagnostics);
      gate.resolve();
      await until(()=>late,step+" allow the old reply to return");
      await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
      check(restored.current() && !oldLease.current() && local().activationDeadlineStep===expectedStep &&
        before===JSON.stringify(host.diagnostics) && firstValues.join()==="top,,top" &&
        first.gBrowser.selectedTab===selection && tabs.length===first.gBrowser.tabs.length &&
        tabs.every((tab,i)=>tab===first.gBrowser.tabs[i]),step+" stale result has no effect");
      const get=suffix=>first.document.getElementById("floorp-feature-recovery-"+suffix);
      const popup=first.document.getElementById("floorp-feature-recovery").querySelector("menupopup");
      popup.dispatchEvent(new first.Event("popupshowing",{bubbles:true}));
      get("diagnostics").doCommand();
      const detail=get("history-failures"), report=get("report").textContent;
      check(get("preview").open && !detail.textContent &&
        ![before,report,JSON.stringify(core.localHistory())].some(text=>
          text.includes("activationDeadlineStep") || text.includes(step) || text.includes("lifecycle-deadline") ||
          text.includes("unavailable-diagnostic-probe")),
        step+" excluded from history receipts, journal and export");
      get("history").querySelector("summary").click();
      await until(()=>!!detail.textContent,"local failure visible on manual expansion");
      const ja=Services.locale.appLocaleAsBCP47.startsWith("ja");
      const expected=[id,ja?"起動処理の時間超過":"Lifecycle operation timed out",
        ...(unavailable?[]:[start?(ja?"子プロセスからの応答":"Child process response"):(ja?"ウィンドウへの適用":"Window setup")])].join(" · ");
      check(detail.textContent.split("\n").slice(1).join()===expected && get("report").textContent===report,
        step+" displayed locally without copying the diagnostic");
      get("history").querySelector("summary").click();
      await until(()=>!detail.textContent,"discard collapsed failure text");
      get("close").click();
      await until(()=>!get("preview"),"closed local report");
      const stopped=await host.disable("stop-"+boot,host.diagnostics.stateRevision);
      check(stopped.status==="succeeded" && !restored.current() && !host.runningScopeDiagnosticsForTests.resources,
        step+" explicit stop still releases the fallback");
      return {checks,step,failures,elapsed,oldChild,candidate:candidate.childID,restored:active.childID,firstValues,runtime:Services.appinfo.version};
    } finally {
      if(unavailable) Object.defineProperty(policy,"activationStepForTests",phase);
      Object.defineProperty(actorProto,"sendQuery",descriptor);
      gate.resolve();
    }
`;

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
    const actorProto=Object.getPrototypeOf(initial.getExistingActor("NRWindowPolicyProcess"));
    if (boot.startsWith("deadline-")) {
      ${activationTimeout}
    }
    const stopped=await host.disable("stop-observer",host.diagnostics.stateRevision);
    check(stopped.status==="succeeded" && !current().observers && !current().tracked &&
      topics.every(topic=>!observers(topic).has(old)) && firstValues.at(-1)===null,
      "all original observers removed while disabled");
    if(boot==="reply-first" || boot==="ready-first") {
      ${readinessOrder}
    }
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
  if (boot==="restore-reject" || boot==="restore-timeout") {
    ${restoredBeforeActivation}
  }
  if (boot==="observer" || boot==="reply-first" || boot==="ready-first" || boot.startsWith("deadline-")) {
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

const cases: ReturnType<Parameters<typeof runNativeQA>[2]> = [
  {
    boot: stalled ? "restore-timeout" : "restore-reject",
    prefs: {
      "noraneko.features.enabled": JSON.stringify({ common: [], static: [] }),
      "dom.ipc.processPrelaunch.enabled": false,
      "nora.dev.findbar_placement_feature": true,
      "nora.dev.findbar_placement_process": true,
    },
  },
  ...[
    "deadline-diagnostic",
    "deadline-reply",
    "deadline-window",
    "observer",
    "reply-first",
    "ready-first",
  ].map((boot) => ({
    boot,
    prefs: {
      "noraneko.features.enabled": JSON.stringify({ common: [], static: [] }),
      "dom.ipc.processPrelaunch.enabled": false,
      "nora.dev.findbar_placement_feature": true,
      "nora.dev.findbar_placement_process": true,
    },
  })),
  {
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
  },
];
await runNativeQA(
  "feature-policy-retirement",
  script,
  () => stalled ? cases.slice(0, 1) : cases,
  assembly,
);
