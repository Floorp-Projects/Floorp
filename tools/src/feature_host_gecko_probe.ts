// SPDX-License-Identifier: MPL-2.0

// Marionette chrome scope in an owned test profile only. No process launcher
// or executable path is exposed by the packaged Core. Use the actual Gecko
// pipes, window identities and ResourceScope with a fixed one-byte fixture.
export const geckoProbe = `
async function withStalledFeature(duringStall) {
  const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
  const { ResourceScope } = ChromeUtils.importESModule(base + "feature-host/M0ModuleHost.sys.mjs");
  const { getFeatureWindowIdentity } = ChromeUtils.importESModule(base + "feature-host/WindowIdentity.sys.mjs");
  const owner = new ResourceScope();
  const child = await Subprocess.call({
    command: probeRuntime,
    arguments: ["run", "--no-config", "--no-prompt", "--cached-only", probeFixture],
    environment: {},
  });
  const markers = [];
  function prepare(policy) {
    check(policy === "T" || policy === "B", "finite probe policy");
    // Capture the actual window scopes at receipt, before deferred commit.
    const scopes = normal.map(win => owner.child(getFeatureWindowIdentity(win)));
    return () => {
      if (owner.revoked || scopes.some(scope => scope.revoked)) return false;
      for (const [i, win] of normal.entries()) {
        const marker = win.document.createXULElement("menuitem");
        marker.hidden = true;
        marker.setAttribute("data-fh-probe", policy);
        scopes[i].register(() => marker.remove());
        win.document.getElementById("menu_ToolsPopup").appendChild(marker);
        markers.push(marker);
      }
      return true;
    };
  }
  async function exchange(byte, ms = 5000) {
    let timer;
    try {
      return await Promise.race([
        child.stdin.write(byte).then(() => child.stdout.readString(1)),
        new Promise(resolve => { timer = first.setTimeout(() => resolve(null), ms); }),
      ]);
    } finally {
      first.clearTimeout(timer);
    }
  }
  try {
    check(child.pid > 0 && child.pid !== pid, "Gecko launched a separate PID");
    const activate = await exchange("A");
    check(activate === "T" && prepare(activate)() && owner.resourceCount === 2 &&
      markers.every(marker => marker.isConnected), "child policy registered in two real windows");
    const delayed = prepare(await exchange("D"));
    check(await exchange("P") === "P" && await exchange("S") === "S", "ping before synchronous child stall");
    const heartbeat = exchange("P", 500);
    for (const win of normal) {
      const gb = win.gBrowser;
      const selected = gb.selectedTab;
      gb.selectedTab = gb.tabs[0];
      check(gb.selectedTab === gb.tabs[0] && selected !== gb.selectedTab, "native tab switch during stall");
      gb.selectedTab = selected;
    }
    await duringStall();
    check(await heartbeat === null && child.exitCode == null, "unresponsive child alive past heartbeat deadline");
    owner.revoke();
    check(!delayed() && markers.length === 2, "rejected delayed policy before teardown");
    const [report, exit] = await Promise.all([owner.disposeAll(2000), child.kill(0)]);
    check(exit.exitCode === -9 && !report.timedOut && !report.errors.length &&
      !owner.resourceCount && !owner.childCount && markers.every(marker => !marker.isConnected),
      "Gecko reaped stalled child and reclaimed both registrations without its cooperation");
    return { childPid: child.pid, exitCode: exit.exitCode, heartbeatMs: 500 };
  } finally {
    await Promise.all([owner.disposeAll(2000), child.kill(0)]);
  }
}
`;
