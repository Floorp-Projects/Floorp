// SPDX-License-Identifier: MPL-2.0

// UV-03/12. Run only in a disposable Linux dev assembly. Prepare the pinned
// historical source in this copy before starting Vite. Never use this copy
// for a packaged build. No user profile or external archive is an input.
// prior=browser-features/chrome/common/workspaces-7e44eb3
// mkdir "$prior" && git archive 7e44eb3d9effafce8b535952a8d3b497bd713da8:browser-features/chrome/common/workspaces | tar -x -C "$prior"
// deno run -A tools/src/feature_host_workspace_compat_acceptance.ts
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { PROJECT_ROOT } from "./defines.ts";
import { runNativeQA } from "./feature_host_native_qa.ts";

const previous = "7e44eb3d9effafce8b535952a8d3b497bd713da8";
const treeSha256 =
  "fdea2263407050ada0c1a5c440276b2ccc7da3e8262af793f9cf56ecfe8af7a3";
const prior = "workspaces-7e44eb3";

async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
type Entry = [string, string];
export function digestEntries(entries: Entry[]) {
  const ordered = [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return sha256(new TextEncoder().encode(JSON.stringify(ordered)));
}

export async function requireLegacyWorkspace(entries: Entry[]) {
  assertEquals(
    await digestEntries(entries),
    treeSha256,
    "unexpected prior Workspaces tree",
  );
}

export async function verifyLegacyFixture(
  directory: string,
  verify: (entries: Entry[]) => Promise<void>,
) {
  const root = join(PROJECT_ROOT, "browser-features/chrome/common", directory);
  assertEquals(await Deno.realPath(root), root);
  const entries: Entry[] = [];
  async function scan(dir: string) {
    for await (const entry of Deno.readDir(join(root, dir))) {
      const name = join(dir, entry.name);
      assert(!entry.isSymlink && (entry.isDirectory || entry.isFile));
      if (entry.isDirectory) await scan(name);
      else {
        entries.push([
          name,
          await sha256(await Deno.readFile(join(root, name))),
        ]);
      }
    }
  }
  await scan("");
  await verify(entries);
}

export function compatStages(
  current: string,
  directory: string,
  digest: string,
) {
  return ["old-seed", "upgrade", "downgrade", "upgrade-again"].map(
    (boot, index) => {
      const entry = "./" + (index % 2 === 1 ? current : directory) +
        "/index.ts";
      return {
        boot,
        copySessionFromPrevious: index > 0,
        params: { index, entry, previous, treeSha256: digest },
        prefs: {
          "noraneko.features.enabled": JSON.stringify({
            common: [entry],
            static: [],
          }),
        },
      };
    },
  );
}

export function compatPlan(nonce: string) {
  return compatStages("workspaces", prior, treeSha256).map(
    (stage, index) => {
      const managed = index % 2 === 1;
      return {
        ...stage,
        params: { ...stage.params, managed },
        prefs: {
          ...stage.prefs,
          "floorp.workspaces.enabled": true,
          "nora.dev.workspace_tab_session": managed,
          ...(index === 0
            ? {
              "floorp.workspaces.v4.store": JSON.stringify({
                defaultID: nonce,
                data: [[nonce, { name: "Old v4", userContextId: 0 }]],
                order: [nonce],
              }),
            }
            : {}),
        },
      };
    },
  );
}

// Keep the Core, Runtime and Vite loader fixed. Only the Workspaces entry
// changes. Each iteration consumes the previous browser's orderly-shutdown
// files, including mutations made *after* upgrade and again after downgrade.
export const compatScript = `
  const {index,entry,managed,previous,treeSha256}=params;
  const {TabStateFlusher}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const gb=first.gBrowser;
  const membership="floorpWorkspaceId";
  const store=()=>JSON.parse(prefs.getStringPref("floorp.workspaces.v4.store"));
  const url=i=>"about:robots#workspace-" + nonce + "-" + i;
  const principal=Services.scriptSecurityManager.getSystemPrincipal();
  const selected=JSON.parse(prefs.getStringPref("noraneko.features.enabled"));
  check(selected.common.length===1 && selected.common[0]===entry && selected.static.length===0 &&
    prefs.getBoolPref("nora.dev.workspace_tab_session")===managed,"only requested Workspaces candidate selected");
  check(windows().length===1 && !PrivateBrowsingUtils.isWindowPrivate(first),"one normal browser window");
  await until(()=>first.workspacesFuncs && gb.selectedTab.getAttribute(membership)===nonce,"restored original selection");
  const api=first.workspacesFuncs;
  check(managed ? api.ownsTabVisibility?.()===true &&
    Components.utils.isESModuleLoaded(base+"feature-host/WorkspaceTabSession.sys.mjs")
    : typeof api.ownsTabVisibility==="undefined","expected controller actually running");
  const available=JSON.parse(prefs.getStringPref("noraneko.features.all")).common;
  check(available.includes("./workspaces/index.ts") && available.includes("./workspaces-7e44eb3/index.ts"),
    "loader offers both entries with pinned prior source " + previous + " SHA256 " + treeSha256);
  const recorded=tab=>{
    const state=JSON.parse(ss.getTabState(tab));
    return state.entries[(state.index||state.entries.length)-1]?.url;
  };
  async function author(tab,i){
    ss.setCustomTabValue(tab,nonce,String(i));
    ss.setCustomTabValue(tab,nonce+"-membership",tab.getAttribute(membership));
    tab.linkedBrowser.loadURI(Services.io.newURI(url(i)),{triggeringPrincipal:principal});
    await until(async()=>{
      await TabStateFlusher.flushWindow(first);
      return recorded(tab)===url(i);
    },"flush authored tab "+i);
  }
  const inspect=(n,label)=>{
    const {data,order,defaultID}=store();
    const tabs=Array.from(gb.tabs);
    check(defaultID===nonce && tabs.length===n && order.length===n && data.length===n &&
      new Set(order).size===n && order[0]===nonce && data.some(([key,record])=>key===nonce && record.name==="Old v4"),
      label+" original metadata and exact workspace count");
    check(tabs.every((tab,i)=>recorded(tab)===url(i) && ss.getCustomTabValue(tab,nonce)===String(i) &&
      tab.getAttribute(membership)===order[i] && api.isWorkspaceID(order[i]) &&
      ss.getCustomTabValue(tab,nonce+"-membership")===order[i]),label+" exact identities, locations, membership and order");
    check(gb.selectedTab===tabs[0] && !tabs[0].hidden && api.getSelectedWorkspaceID()===nonce,
      label+" restored selection");
    for(const [i,tab] of tabs.entries()){
      api.changeWorkspace(order[i]);
      check(gb.selectedTab===tab && !tab.hidden && tabs.every(t=>t===tab||t.hidden) &&
        gb.tabs.length===n && api.getSelectedWorkspaceID()===order[i],label+" restored tab reachable "+i);
    }
    api.changeWorkspace(nonce);
    check(gb.selectedTab===tabs[0] && !tabs[0].hidden && gb.tabs.length===n,label+" return to original tab");
  };
  if(index===0)await author(gb.selectedTab,0);
  const count=index+1;
  inspect(count,"before");
  if(index<3){
    const id=api.createNoNameWorkspace();
    const tab=gb.selectedTab;
    check(gb.tabs.length===count+1 && id!==nonce && tab.getAttribute(membership)===id,"new user operation in "+boot);
    await author(tab,count);
    api.changeWorkspace(nonce);
    inspect(count+1,"after");
  }
  await TabStateFlusher.flushWindow(first);
`;

if (import.meta.main) {
  await verifyLegacyFixture(prior, requireLegacyWorkspace);
  await runNativeQA("feature-workspace-compat", compatScript, compatPlan);
}
