// SPDX-License-Identifier: MPL-2.0

// Linux, dev assembly. Three starts for a valid import and two each for
// truncated JSON and invalid UTF-8 in separate disposable profiles.
import { assert } from "@std/assert";
import { join } from "@std/path";
import { runNativeQA } from "./feature_host_native_qa.ts";

const exercise = `
  const {featureRecovery} = ChromeUtils.importESModule(base+"BrowserGlue.sys.mjs");
  const {TabStateFlusher} = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const seed = boot === "seed";
  const blocked = boot === "blocked";
  const store = "floorp.workspaces.v4.store";
  const key = "floorpWorkspaceId";
  const root = PathUtils.join(profile, "Workspaces");
  const source = PathUtils.join(root, "Workspaces.json");
  if (boot.startsWith("invalid")) {
    const gb=first.gBrowser;
    const url="about:robots#"+nonce;
    const pending=!boot.endsWith("-restart");
    await until(()=>Components.utils.isESModuleLoaded(base+"feature-host/WorkspaceTabSession.sys.mjs") &&
      first.document.getElementById("floorp-feature-recovery"),"Core available during failed migration");
    if (pending) {
      const tab=gb.addTab(url,{triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
      gb.selectedTab=tab;
      ss.setCustomTabValue(tab,nonce,"added");
    }
    await until(async()=>{
      await TabStateFlusher.flushWindow(first);
      const tab=gb.selectedTab;
      const s=JSON.parse(ss.getTabState(tab));
      return ss.getCustomTabValue(tab,nonce)==="added" && !tab.hidden &&
        s.entries[(s.index||s.entries.length)-1]?.url===url;
    },"ordinary browsing and selected tab across failed import");
    check(!first.workspacesFuncs && prefs.getStringPref(store)===params.empty,
      "an unreadable PF11 source cannot authorize first-run creation");
    const bytes=await IOUtils.read(source);
    check(bytes.length===params.invalid.length &&
      bytes.every((byte,i)=>byte===params.invalid[i]) && windows().length===1,
      "invalid source bytes intact and one ordinary window");
    return {checks,runtime:Services.appinfo.version};
  }
  const menu = (w, name) => {
    const id = "floorp-feature-recovery";
    const popup = w.document.getElementById(id).querySelector("menupopup");
    popup.dispatchEvent(new w.Event("popupshowing",{bubbles:true}));
    return w.document.getElementById(id+"-"+name);
  };
  check(featureRecovery.blocked === blocked && featureRecovery.blockedOnStartup === blocked &&
    prefs.getBoolPref("floorp.workspaces.enabled") && prefs.getBoolPref("nora.dev.workspace_tab_session"),
    "Core startup choice is independent of Workspaces intent");
  if (seed) {
    await until(()=>first.workspacesFuncs?.ownsTabVisibility(),"initial managed window");
    first.OpenBrowserWindow();
  }
  await until(()=>windows().length===2 && windows().every(w=>ready(w) &&
    w.document.getElementById("floorp-feature-recovery") &&
    (blocked || w.workspacesFuncs?.ownsTabVisibility())), "two restored windows");
  await until(()=>Components.utils.isESModuleLoaded(base+"feature-host/WorkspaceTabSession.sys.mjs"),
    "managed startup reached the Core admission check");
  const normal = windows();
  check(normal.every(w=>!PrivateBrowsingUtils.isWindowPrivate(w)), "normal scope only");
  if (seed) normal.forEach((w,i)=>ss.setCustomWindowValue(w,nonce,String(i)));
  const rank = w=>ss.getCustomWindowValue(w,nonce);
  normal.sort((x,y)=>rank(x).localeCompare(rank(y)));
  check(normal.map(rank).join()==="0,1", "original two windows");
  if (blocked) {
    // BrowserGlue intentionally skipped the restore tracker. Even a test
    // caller with resolved startup promises cannot acquire a visibility lease.
    const {openTabSession}=ChromeUtils.importESModule(base+"feature-host/TabSession.sys.mjs");
    for (const w of normal) {
      const control = new w.AbortController();
      const uuid = ()=>Services.uuid.generateUUID().toString();
      let reason;
      try {
        const session=await openTabSession(w,{featureId:"workspaces",epoch:uuid(),generation:1},{
          eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(w),
          signal:control.signal,uuid,now:()=>w.performance.now(),waitForRestore:true,
        });
        session.close();
      } catch(error) { reason=error.message; }
      finally { control.abort(); }
      check(reason==="NOT_READY", "untracked window refuses visibility before allocation, "+reason);
    }
  }
  const members = new Set();
  const principal = Services.scriptSecurityManager.getSystemPrincipal();
  for (const [i,w] of normal.entries()) {
    const gb = w.gBrowser;
    const url = j=>"about:robots#"+nonce+"-"+i+"-"+j;
    const history = tab=>{
      const state=JSON.parse(ss.getTabState(tab));
      return state.entries[(state.index||state.entries.length)-1]?.url;
    };
    if (seed) {
      const a = gb.selectedTab;
      const original = a.getAttribute(key);
      const id = w.workspacesFuncs.createNoNameWorkspace();
      const b = gb.selectedTab;
      check(original && id!==original && a!==b && b.getAttribute(key)===id,"two workspace members");
      for (const [j,tab] of [a,b].entries()) {
        ss.setCustomTabValue(tab,nonce,tab.getAttribute(key));
        tab.linkedBrowser.loadURI(Services.io.newURI(url(j)),{triggeringPrincipal:principal});
      }
      w.workspacesFuncs.changeWorkspace(original);
      await until(async()=>{
        await TabStateFlusher.flushWindow(w);
        return [a,b].every((tab,j)=>history(tab)===url(j));
      }, "seed histories");
    }
    const [a,b]=gb.tabs;
    check(gb.tabs.length===2 && gb.selectedTab===a && !a.hidden &&
      [a,b].every((tab,j)=>history(tab)===url(j) && tab.getAttribute(key) &&
        tab.getAttribute(key)===ss.getCustomTabValue(tab,nonce)),
      "same tab identities, history, membership, order and selected tab "+i);
    members.add(a.getAttribute(key));
    members.add(b.getAttribute(key));
    if (blocked) {
      const reveal = menu(w,"show-tab");
      check(!w.workspacesFuncs && b.hidden && reveal && !reveal.disabled,"only Core manages visibility");
      reveal.doCommand();
      check(!b.hidden && gb.selectedTab===a, "Core reveals hidden tab without moving selection");
      gb.selectedTab=b;
      check(gb.selectedTab===b && !b.hidden,"revealed tab is reachable");
      gb.selectedTab=a;
    } else {
      check(b.hidden && menu(w,"show-tab").disabled,"single managed owner");
      w.workspacesFuncs.changeWorkspace(b.getAttribute(key));
      check(gb.selectedTab===b && a.hidden && !b.hidden,"switch to migrated membership");
      w.workspacesFuncs.changeWorkspace(a.getAttribute(key));
      check(gb.selectedTab===a && !a.hidden && b.hidden,"switch back without new tabs");
    }
  }
  const ids = Array.from(members);
  check(ids.length===3, "shared default and two secondary workspaces");
  const legacy = JSON.stringify({windows:{one:Object.fromEntries(ids.map((id,i)=>[id,{
    id,name:"Legacy 仕事 📝 "+i,defaultWorkspace:i===0,tabs:[],icon:null
  }]))}});
  if (seed) {
    await IOUtils.makeDirectory(root,{ignoreExisting:true});
    await IOUtils.writeUTF8(source,legacy,{noOverwrite:true});
  }
  if (seed || blocked) {
    check(await IOUtils.exists(source) && await IOUtils.readUTF8(source)===legacy,
      "PF11 source bytes retained");
    if (blocked) check(prefs.getStringPref(store)===params.empty,"empty migration destination unchanged");
    const button=menu(first,"startup");
    check(button && !button.disabled,"Core can change next startup");
    button.doCommand();
    await until(()=>featureRecovery.blockedOnStartup===!blocked,"new startup intent");
    check(featureRecovery.blocked===blocked,"current boot keeps original decision");
  } else {
    const migrated=JSON.parse(prefs.getStringPref(store));
    check(migrated.defaultID===ids[0] && migrated.order.join()===ids.join() &&
      migrated.data.length===ids.length && migrated.data.every(([id,row],i)=>
        id===ids[i] && row.name==="Legacy 仕事 📝 "+i) && !await IOUtils.exists(source),
      "same PF11 source migrated only after re-enabling, with all memberships");
  }
`;

if (import.meta.main) {
  // user.js supplies exactly the initial destination on each start. The
  // blocked boot must prove it is unchanged before any subsequent restart.
  const empty = JSON.stringify({
    defaultID: "00000000-0000-0000-0000-000000000000",
    data: [],
    order: [],
  });
  const prefs = {
    "noraneko.features.enabled": JSON.stringify({
      common: ["./workspaces/index.ts"],
      static: [],
    }),
    "floorp.workspaces.enabled": true,
    "nora.dev.workspace_tab_session": true,
  };
  const encode = (value: string) => new TextEncoder().encode(value);
  const id = crypto.randomUUID();
  const malformed = encode(JSON.stringify({
    windows: {
      one: {
        [id]: {
          id,
          name: "~",
          defaultWorkspace: true,
          tabs: [],
          icon: null,
        },
      },
    },
  }));
  malformed[malformed.indexOf(0x7e)] = 0xff;
  const invalidSources = [
    {
      label: "invalid",
      bytes: encode('{"windows":{"one":'),
      reason: "invalid schema",
    },
    { label: "invalid-encoding", bytes: malformed, reason: "invalid UTF-8" },
  ];
  await runNativeQA(
    "feature-ws-migration",
    exercise,
    () => [
      ...["seed", "blocked", "resume"].map((boot) => ({
        boot,
        restartPrevious: boot !== "seed",
        prefs: { ...prefs, "floorp.workspaces.v4.store": empty },
        params: { empty },
        verifyLog(output: string) {
          if (boot === "blocked") {
            assert(!output.includes("Workspaces migration: start"));
            return "no migration started during the entire blocked boot";
          }
          assert(output.includes("Workspaces migration: start"));
          if (boot === "resume") {
            const lines = output.split("\n").filter((line) =>
              line.includes("Workspaces migration:")
            ).join("\n");
            assert(lines.includes("Workspaces migration: store updated"));
            assert(!lines.includes("Legacy"));
            assert(!/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i.test(lines));
          }
          return "normal startup entered the migration path";
        },
      })),
      ...invalidSources.flatMap(({ label, bytes, reason }) =>
        [false, true].map((restart) => ({
          boot: restart ? label + "-restart" : label,
          // No store override. Any unintended first-run creation survives.
          prefs,
          params: { empty, invalid: Array.from(bytes) },
          restartPrevious: restart,
          seedProfile: !restart
            ? async (profile: string) => {
              const root = join(profile, "Workspaces");
              await Deno.mkdir(root, { mode: 0o700 });
              await Deno.writeFile(join(root, "Workspaces.json"), bytes, {
                createNew: true,
                mode: 0o600,
              });
            }
            : undefined,
          verifyLog(output: string) {
            assert(output.includes("Workspaces migration: " + reason));
            assert(
              output.includes(
                "[Workspaces] Startup failed, preserving the session",
              ),
            );
            assert(!output.includes("Workspaces migration: store updated"));
            return "failed import ended without publishing workspace data";
          },
        }))
      ),
    ],
  );
}
