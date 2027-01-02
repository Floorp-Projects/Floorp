# SPDX-License-Identifier: MPL-2.0
"""Account-free mounted badge regression using an isolated HTTPS fixture."""
from sidebar_build_provenance import verify_build, functional_success, require_same_build, source_revision, finish_fixture
from pathlib import Path
import os
import argparse, http.server, importlib.util, json, platform
import shutil, socket, ssl, subprocess, tempfile, threading, time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('app', type=Path)
parser.add_argument('--expected-build-kind', choices=['pr-chrome-overlay','release-overlay'], default='pr-chrome-overlay')
parser.add_argument('--expected-revision', help='Expected custom chrome source commit/snapshot; required for verified QA')
parser.add_argument('--restore-scale', action='store_true', help='Run the separate 500-tab restart measurement')
parser.add_argument('--expected-case-revision', help='Approved test checkout, defaults to the candidate revision')
args = parser.parse_args()
if not args.expected_revision:
    print(json.dumps({"status":"unverified","reason":"Supply an approved --expected-revision"}))
    raise SystemExit(2)
if not __debug__: raise SystemExit('Assertions required')
root = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('runtime', root/'test-runtime.py')
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)
run = Path(tempfile.mkdtemp(prefix='sidebar-live-badge-'))
profile = run/'profile'
profile.mkdir()
cert, key = run/'cert.pem', run/'key.pem'
openssl = shutil.which('openssl')
if not openssl:
    raise RuntimeError('OpenSSL is required to create the local fixture certificate')
subprocess.run([openssl, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                '-subj', '/CN=messages.google.com', '-keyout', str(key), '-out', str(cert)],
               check=True, capture_output=True)
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain(cert, key)
signal = {'count': 3}
release_page = threading.Event()
release_page.set()
requested = threading.Event()
session_ready = threading.Event()

class Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_CONNECT(self):
        if self.path != 'messages.google.com:443':
            self.send_error(403)
            return
        if not session_ready.wait(45):
            self.send_error(504)
            return
        self.send_response(200, 'Connection Established')
        self.end_headers()
        self.wfile.flush()
        with tls.wrap_socket(self.connection, server_side=True) as connection:
            Fixture(connection, self.client_address, self.server)

    def do_GET(self):
        if self.headers.get('Host') != 'messages.google.com':
            self.send_error(403)
            return
        fixture_count = 7 if 'private=1' in self.path else signal['count']
        service_title = 'Google Messages' if signal.get('short_title') else 'Google Messages for web: Conversations'
        title = (f'({fixture_count}) ' if fixture_count is not None else '') + service_title
        if self.path.startswith('/fixture-count'):
            body = title
        elif self.path.startswith('/settings'):
            body = '<title>Google Messages Settings</title>'
        else:
            if self.path.startswith('/web/'):
                requested.set()
                if not release_page.wait(30):
                    self.send_error(504)
                    return
                if signal.get('network_error'):
                    self.close_connection = True
                    return
            # This is the fixture's own page script, not injected feature code.
            body = '<title>'+title+'</title>'+"""
              <script>setInterval(async()=>{const res=await fetch('/fixture-count'+location.search,
              {cache:'no-store'});
              if(res.headers.get('X-Fixture-Route')==='settings'){
                history.replaceState(null,'','/settings');
              } else {
                const next=await res.text(); if(document.title!==next)document.title=next;
              }},200)</script>"""
        self.send_response(200)
        if self.path.startswith('/fixture-count') and signal.get('off_route'):
            self.send_header('X-Fixture-Route', 'settings')
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body.encode())

class Marionette(h.Marionette):
    def __init__(self, port):
        self.max_frame = None
        self.socket = socket.create_connection(('127.0.0.1', port), timeout=5)
        self.socket.settimeout(60)
        self.buffer, self.sequence = b'', 0
        assert self.receive()['marionetteProtocol'] == 3
        self.session = self.command('WebDriver:NewSession', {'acceptInsecureCerts': True})
        session_ready.set()

proxy = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
threading.Thread(target=proxy.serve_forever, daemon=True).start()
port = h.unused_port()
panel = {'id':'live-fixture', 'type':'web', 'url':'https://messages.google.com/web/',
         'width':300, 'userContextId':0, 'icon':None, 'zoomLevel':None,
         'userAgent':False, 'extensionId':None, 'loadAtStartupForBadges':True}
panel['badgeStartupIdentity']=json.dumps(['web',panel['url'],0],separators=(',',':'))
prefs = {'marionette.port':port, 'browser.shell.checkDefaultBrowser':False,
         'browser.startup.homepage_override.mstone':'ignore', 'browser.startup.page':0,
         'browser.aboutwelcome.enabled':False, 'network.proxy.type':1,
         'network.proxy.http':'127.0.0.1', 'network.proxy.http_port':proxy.server_port,
         'network.proxy.ssl':'127.0.0.1', 'network.proxy.ssl_port':proxy.server_port,
         'network.trr.mode':5, 'floorp.panelSidebar.enabled':True,
         'floorp.workspaces.enabled':True,
         'floorp.panelSidebar.data':json.dumps({'data':[panel]})}
(profile/'user.js').write_text(''.join(f'user_pref({json.dumps(k)},{json.dumps(v)});\n' for k,v in prefs.items()))
app = args.app.resolve()
client = None
case_revision = source_revision(root.parents[1])
expected_revision = args.expected_revision
report = {**verify_build(app,expected_revision,args.expected_build_kind),'status':'failed','platform':platform.platform(),
          'functional_status':'not_run','native_started':False,'profile':str(profile),
          'test_checkout_revision':case_revision, 'expected_case_revision':args.expected_case_revision or expected_revision,
          'network':'local rejecting proxy; only own Messages fixture served'}
saved = 'floorp.panelSidebar.savedUnread.live-fixture'
expected = json.dumps([panel['url'],0],separators=(',',':'))+':3'
with (run/'browser.log').open('w') as log:
    host = None
    try:
        if report.get('build_provenance') != 'verified':
            report['status']='unverified'
            raise SystemExit(2)
        require_same_build(app, report)
        session_ready.clear()
        host = h.HostProcess(app, app/'Contents/MacOS/floorp', profile, run, log)
        report['native_started']=True
        def connect():
            try: return Marionette(port)
            except OSError: return None
        client = h.wait_for('browser',connect,40)
        host.verify_session(client.session)
        require_same_build(app, report)
        client.context('chrome')
        badge = lambda: client.script('return document.getElementById("live-fixture")?.querySelector(".panel-sidebar-unread-badge")?.textContent ?? ""')
        h.wait_for('mounted live badge',lambda:badge()=='3',30)
        h.wait_for('saved live count',lambda:client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==expected,15)
        if args.restore_scale:
            # Separate attempt in a fresh profile. SessionStore seeds lazy tabs
            # without issuing 500 network requests or creating 500 processes.
            report.update(attempt=run.name, case='restore-500', status='unverified')
            urls = [f'about:robots#fixture-{i}' for i in range(500)]
            def restored():
                return client.script("""
                  return [Array.from(gBrowser.tabs, t => t.linkedBrowser.currentURI.spec),
                          gBrowser.selectedTab.linkedBrowser.currentURI.spec,
                          gBrowser.tabContainer.verticalMode,
                          JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.data"))
                            .data[0].loadAtStartupForBadges];
                """) == [urls, urls[249], True, True] and badge() == str(signal['count'])
            client.script("""
              Services.prefs.setBoolPref("sidebar.verticalTabs", true);
              Services.prefs.setBoolPref("sidebar.revamp", true);
              Services.prefs.setIntPref("browser.startup.page", 3);
              const tabs = arguments[0].map(url => ({entries:[{url}], index:1}));
              SessionStore.setWindowState(window, JSON.stringify({windows:[{tabs, selected:250}]}), true);
            """, urls)
            h.wait_for('500 ordered tabs and panel ready before quit', restored, 60)
            # Do not reseed the sidebar on restart. Require the stored setting.
            prefs.pop('floorp.panelSidebar.data')
            prefs['browser.startup.page'] = 3
            (profile/'user.js').write_text(''.join(
                f'user_pref({json.dumps(k)},{json.dumps(v)});\n' for k,v in prefs.items()))
            client.script('window.setTimeout(()=>Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit),250)')
            client.close()
            client = None
            h.wait_for('clean scale shutdown', lambda: host.poll() is not None, 45)
            host.close()
            require_same_build(app, report)
            signal['count'] = 5
            env = dict(os.environ, MOZ_PROFILER_STARTUP='1', MOZ_PROFILER_STARTUP_INTERVAL='5',
                       MOZ_PROFILER_STARTUP_FEATURES='leaf',
                       MOZ_PROFILER_STARTUP_FILTERS='GeckoMain', MOZ_PROFILER_STARTUP_ENTRIES='4194304')
            # Wait for the disposable session's local fixture certificate override.
            session_ready.clear()
            host = h.HostProcess(app, app/'Contents/MacOS/floorp', profile, run, log, env=env, open_blank=False)
            client = h.wait_for('scale restart', connect, 60)
            host.verify_session(client.session)
            require_same_build(app, report)
            client.context('chrome')
            h.wait_for('500 restored tabs with a fresh live badge', restored, 60)
            # Collect from process startup, including the part before Marionette connects.
            client.script("""
              window.__scale = null;
              Services.profiler.getProfileDataAsync().then(profile => {
                const samples = profile.threads.find(t => t.name === "GeckoMain")?.samples;
                const delays = samples?.data.map(row => row[samples.schema.eventDelay]).filter(Number.isFinite);
                const times = samples.data.map(row=>row[samples.schema.time]);
                const startup = Services.startup.getStartupInfo();
                const gaps = times.slice(1).map((t,i)=>t-times[i]);
                window.__scale = {count:delays.length, total:times.length,
                  largestGap:gaps.reduce((a,b)=>Math.max(a,b),0),
                  restoreEnd:startup.sessionRestored-startup.process,
                  first:samples?.data[0]?.[samples.schema.time], last:samples?.data.at(-1)?.[samples.schema.time],
                  max:delays?.reduce((a,b)=>Math.max(a,b),0)};
              }).catch(error => window.__scale = {error:String(error)});
            """)
            measurement = h.wait_for('main thread event delays', lambda: client.script('return window.__scale'), 30)
            report['restore_measurement'] = measurement
            if (not measurement.get('count') or not measurement.get('restoreEnd') or
                    not 0 <= measurement['first'] < 1000 or
                    not measurement['first'] < measurement['restoreEnd'] <= measurement['last'] or
                    measurement['largestGap'] > 1000):
                report['measurement_error'] = 'Incomplete GeckoMain startup trace'
                raise SystemExit(2)
            report.update(restored_tabs=500, selected_index=249, max_ui_stall_ms=measurement['max'])
            require_same_build(app, report, completed=True)
            if measurement['max'] > 1000:
                report.update(status='failed', functional_status='failed')
                raise AssertionError(measurement)
            functional_success(report)
            raise SystemExit(0)
        # An opted-in hidden panel belongs to the window across workspace changes.
        h.wait_for('workspace controller', lambda:client.script(
            'return !!window.workspacesFuncs?.getSelectedWorkspaceID()'), 25)
        client.script("""
          const manager=window.workspacesFuncs;
          window.__startSpace=manager.getSelectedWorkspaceID();
          window.__startTab=gBrowser.selectedTab;
          window.__approvedFixtureHost=document.getElementById('sidebar-panel-live-fixture');
          window.__approvedFixtureContent=window.__approvedFixtureHost.browsingContext.associatedWindow.floorpWebPanelContentBrowser;
          window.__approvedFixturePage=window.__approvedFixtureContent.browsingContext.currentWindowGlobal.innerWindowId;
          manager.createNoNameWorkspace();
        """)
        h.wait_for('switch to a second workspace',lambda:client.script("""
          return window.workspacesFuncs.getSelectedWorkspaceID()!==window.__startSpace &&
            window.__startTab.hidden && gBrowser.selectedTab!==window.__startTab;
        """),15)
        def same_approved_host():
            return client.script("""
              const host=document.getElementById('sidebar-panel-live-fixture');
              return host===window.__approvedFixtureHost && host.isConnected &&
                host.getAttribute('data-panel-background-only')==='true' &&
                window.__approvedFixtureContent.browsingContext.currentWindowGlobal.innerWindowId===window.__approvedFixturePage &&
                document.querySelectorAll('#sidebar-panel-live-fixture').length===1;
            """)
        assert same_approved_host() and badge()=='3'
        signal['count']=4
        h.wait_for('live count in other workspace',lambda:badge()=='4',15)
        client.script('window.workspacesFuncs.changeWorkspace(window.__startSpace)')
        h.wait_for('original workspace selection',lambda:client.script("""
          return window.workspacesFuncs.getSelectedWorkspaceID()===window.__startSpace &&
            gBrowser.selectedTab===window.__startTab && !window.__startTab.hidden;
        """),15)
        assert same_approved_host() and badge()=='4'
        signal['count']=3
        h.wait_for('original live snapshot after workspace round trip', lambda:badge()=='3' and
            client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==expected, 15)
        report['workspace_badge_roundtrip']=True
        original = client.command('WebDriver:GetWindowHandle')
        original = original.get('value',original) if isinstance(original,dict) else original
        before = set(client.handles())
        client.script('Services.ww.openWindow(window, "chrome://browser/content/browser.xhtml", "_blank", "chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=700,height=600", null);')
        def owning_window():
            for handle in client.handles():
                if handle in before: continue
                client.switch(handle)
                client.context('chrome')
                if client.script('return window.toolbar.visible && !window.floorpWebPanelWindow'):
                    return handle
            return None
        other = h.wait_for('second ordinary owning window', owning_window, 30)
        client.switch(other)
        client.context('chrome')
        h.wait_for('second owning window badge',lambda:badge()=='3',30)
        client.script('document.getElementById("live-fixture").click();')
        h.wait_for('second window manually opened',lambda:client.script('return window.gFloorpPanelSidebarCurrentPanel==="live-fixture"'),10)
        client.script('document.getElementById("panel-sidebar-close").dispatchEvent(new Event("command"))')
        h.wait_for('manual host hidden without auto unload',lambda:client.script('return window.gFloorpPanelSidebarCurrentPanel===null'),10)
        client.script('Services.prefs.clearUserPref(arguments[0]);',saved)
        client.switch(original)
        client.context('chrome')
        h.wait_for('unchanged live count repairs shared storage',lambda:client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==expected,15)
        assert badge()=='3'
        client.switch(other)
        client.context('chrome')
        assert badge()=='3', 'shared cache repair must preserve the other window badge'
        client.switch(original)
        client.context('chrome')
        assert badge()=='3', 'shared cache repair must retain the original live badge before dismissal'
        # An unsupported same-origin page in one window may clear that window's
        # display, but must not erase the other window's saved last-seen count.
        client.switch(other)
        client.context('chrome')
        signal['count'] = None
        h.wait_for('Messages title loses its live count',lambda:client.script('return document.getElementById("sidebar-panel-live-fixture").browsingContext.associatedWindow.floorpWebPanelContentBrowser.browsingContext.currentWindowGlobal.documentTitle==="Google Messages for web: Conversations"'),10)
        client.script('const p=JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.data"));p.data[0].width+=1;Services.prefs.setStringPref("floorp.panelSidebar.data",JSON.stringify(p));')
        h.wait_for('saved count awaits a supported live signal',lambda:badge()=='3' and client.script('return document.getElementById("live-fixture").querySelector(".panel-sidebar-unread-badge")?.getAttribute("data-restored")==="true"'),15)
        client.script('const outer=document.getElementById("sidebar-panel-live-fixture");const inner=outer.browsingContext.associatedWindow.floorpWebPanelContentBrowser;inner.loadURI(Services.io.newURI("https://messages.google.com/settings"),{triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});')
        h.wait_for('unsupported same-origin Messages page',lambda:client.script('return document.getElementById("sidebar-panel-live-fixture").browsingContext.associatedWindow.floorpWebPanelContentBrowser.currentURI.spec==="https://messages.google.com/settings"'),20)
        h.wait_for('off-route window clears its local badge',lambda:badge()=='',15)
        time.sleep(2.2)
        assert client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==expected, 'off-route window must not erase profile-wide saved count'
        client.switch(original)
        client.context('chrome')
        assert badge()=='3', 'off-route page in another window must not affect the original live badge'
        client.switch(other)
        client.context('chrome')
        client.script('const inner=document.getElementById("sidebar-panel-live-fixture").browsingContext.associatedWindow.floorpWebPanelContentBrowser;inner.loadURI(Services.io.newURI("https://messages.google.com/web/"),{triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});')
        h.wait_for('supported Messages route restores saved count without a live signal',lambda:badge()=='3' and client.script('return document.getElementById("live-fixture").querySelector(".panel-sidebar-unread-badge")?.getAttribute("data-restored")==="true"'),20)
        signal['count'] = 3
        h.wait_for('live signal replaces restored count',lambda:badge()=='3' and client.script('return document.getElementById("live-fixture").querySelector(".panel-sidebar-unread-badge")?.getAttribute("data-restored")==="false"'),15)
        client.switch(original)
        client.context('chrome')
        # A private panel must neither restore nor overwrite the normal count.
        signal['count'] = None
        before_private = set(client.handles())
        client.script('window.__badgePrivateWindow=Services.ww.openWindow(window,"chrome://browser/content/browser.xhtml","_blank","chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,private,width=700,height=600",null);')
        def private_owner():
            for handle in client.handles():
                if handle in before_private: continue
                client.switch(handle)
                client.context('chrome')
                if client.script('return window.toolbar.visible && ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs").PrivateBrowsingUtils.isWindowPrivate(window)'):
                    return handle
            return None
        private = h.wait_for('private owning window',private_owner,30)
        h.wait_for('private sidebar initialization',lambda:client.script('return !!document.getElementById("webpanel-context")'),20)
        h.wait_for('private panel button renders',lambda:client.script('return !!document.getElementById("live-fixture")'),20)
        assert client.script('return document.querySelectorAll(".sidebar-panel-browser").length')==0
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("click",{bubbles:true}));')
        h.wait_for('private manually opened content',lambda:client.script('return !!ChromeUtils.waiveXrays(document.getElementById("sidebar-panel-live-fixture")?.contentWindow)?.floorpWebPanelContentBrowser'),20)
        h.wait_for('private neutral page',lambda:client.script('const b=ChromeUtils.waiveXrays(document.getElementById("sidebar-panel-live-fixture").contentWindow).floorpWebPanelContentBrowser;return b.browsingContext.currentWindowGlobal?.documentTitle')=='Google Messages for web: Conversations',20)
        assert badge()=='', 'private panel restored a normal-profile saved count'
        client.script('const b=ChromeUtils.waiveXrays(document.getElementById("sidebar-panel-live-fixture").contentWindow).floorpWebPanelContentBrowser;b.loadURI(Services.io.newURI(arguments[0]+"?private=1"),{triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});',panel['url'])
        h.wait_for('private live count 7',lambda:badge()=='7',20)
        assert client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==expected, 'private live count changed normal saved storage'
        client.switch(original)
        client.context('chrome')
        client.script('window.__badgePrivateWindow.close();')
        h.wait_for('private window closes',lambda:private not in client.handles(),15)
        assert client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==expected
        signal['count'] = 3
        h.wait_for('normal count after private close',lambda:badge()=='3',15)
        # Exercise the actual registered component control through its menu.
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true}));')
        h.wait_for('clear menu',lambda:client.script('return !!document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\')'),10)
        assert client.script('const item=document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\');return item.getAttribute("label").includes("this window")&&item.getAttribute("tooltiptext").includes("Other windows");'),'dismissal scope must be visible in the native menu'
        client.script('document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\').dispatchEvent(new Event("command")); document.getElementById("webpanel-context").hidePopup();')
        h.wait_for('dismissed mounted badge',lambda:badge()=='',10)
        h.wait_for('other owning window may repopulate the shared live cache',lambda:client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==expected,15)
        client.script('const name=arguments[0];window.__badgeSavedChanges=[];window.__badgeSavedObserver={observe(){window.__badgeSavedChanges.push(Services.prefs.getStringPref(name,""));}};Services.prefs.addObserver(name,window.__badgeSavedObserver);',saved)
        # Exercise a trusted title event with the same count in the dismissed window.
        client.script("""
          const browser = ChromeUtils.waiveXrays(document.getElementById("sidebar-panel-live-fixture")
            .contentWindow).floorpWebPanelContentBrowser;
          window.__sameCountDelivered = false;
          function onTitle(event) {
            if (event.isTrusted && event.target === browser &&
                browser.browsingContext.currentWindowGlobal.documentTitle === "(3) Google Messages") {
              window.__sameCountDelivered = true;
              browser.removeEventListener("pagetitlechanged", onTitle);
            }
          }
          browser.addEventListener("pagetitlechanged", onTitle);
        """)
        signal['short_title'] = True
        h.wait_for('same count delivered to dismissed window', lambda: client.script(
            'return window.__sameCountDelivered'), 15)
        signal['short_title'] = False
        time.sleep(2.2)
        assert client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==expected, 'dismissed window must not erase the other window’s republished last-seen snapshot'
        changes=client.script('const name=arguments[0];Services.prefs.removeObserver(name,window.__badgeSavedObserver);return window.__badgeSavedChanges;',saved)
        assert '' not in changes, f'dismissed window cleared the shared count after repopulation: {changes!r}'
        client.switch(other)
        client.context('chrome')
        assert badge()=='3', 'dismissal in one window must not clear the other window badge'
        client.switch(original)
        client.context('chrome')
        assert badge()=='', 'shared cache repair must not cancel this window’s dismissal'
        report.update(dismissal_contract_is_window_local=True,post_repopulation_preference_clears=0,unchanged_live_signal_keeps_local_dismissal=True)
        client.script('window.__oldBadgeButton=document.getElementById("live-fixture");window.__oldBadgeHost=document.getElementById("sidebar-panel-live-fixture");window.__oldBadgeContent=ChromeUtils.waiveXrays(window.__oldBadgeHost.contentWindow).floorpWebPanelContentBrowser;const p=JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.data"));p.data[0].width=420;Services.prefs.setStringPref("floorp.panelSidebar.data",JSON.stringify(p));')
        h.wait_for('observable button remount',lambda:client.script('return !window.__oldBadgeButton.isConnected && !!document.getElementById("live-fixture") && document.getElementById("live-fixture") !== window.__oldBadgeButton'),15)
        assert client.script('return document.getElementById("sidebar-panel-live-fixture") === window.__oldBadgeHost && ChromeUtils.waiveXrays(window.__oldBadgeHost.contentWindow).floorpWebPanelContentBrowser === window.__oldBadgeContent'), 'content browser changed during button remount'
        assert badge()=='', 'same count reappeared after button remount'
        signal['count'] = 4
        h.wait_for('different count after dismissal',lambda:badge()=='4',15)
        # Persist a live count, quit, and restart the exact same disposable
        # profile against a neutral title. No live count can seed this badge.
        signal['count'] = 3
        h.wait_for('live count 3 before restart',lambda:badge()=='3',15)
        client.script('Services.prefs.savePrefFile(null);')
        client.close()
        client = None
        host.close()
        signal['count'] = None
        require_same_build(app, report)
        session_ready.clear()
        host = h.HostProcess(app,app/'Contents/MacOS/floorp',profile,run,log)
        client = h.wait_for('restarted browser',connect,40)
        host.verify_session(client.session)
        require_same_build(app, report)
        client.context('chrome')
        def presentation():
            return client.script('const b=document.getElementById("live-fixture"),s=b?.querySelector(".panel-sidebar-unread-badge");return {count:s?.textContent,restored:s?.getAttribute("data-restored"),label:b?.getAttribute("aria-label")};')
        h.wait_for('restored saved count without live signal',lambda:presentation().get('count')=='3' and presentation().get('restored')=='true',30)
        assert presentation()['label']==panel['url']+', last seen unread: 3', presentation()
        # The application's own locale observer updates all owning components.
        client.script('Services.locale.availableLocales=["en-US","ja-JP"];Services.locale.requestedLocales=["ja-JP"];')
        h.wait_for('Japanese saved-count label',lambda:presentation().get('label')==panel['url']+'、最後に確認した未読: 3',15)
        assert presentation()['count']=='3' and presentation()['restored']=='true'
        signal['count'] = 4
        h.wait_for('transition from restored to live count',lambda:presentation().get('count')=='4' and presentation().get('restored')=='false',15)
        assert presentation()['label']==panel['url']+'、未読: 4',presentation()
        # Restart once more with a saved 3, then clear the restored display.
        signal['count'] = 3
        h.wait_for('saved 3 for clear-on-restart',lambda:badge()=='3',15)
        client.script('Services.locale.requestedLocales=["en-US"];Services.prefs.savePrefFile(null);')
        client.close()
        client = None
        host.close()
        signal['count'] = None
        require_same_build(app, report)
        session_ready.clear()
        host = h.HostProcess(app,app/'Contents/MacOS/floorp',profile,run,log)
        client = h.wait_for('second restarted browser',connect,40)
        host.verify_session(client.session)
        require_same_build(app, report)
        client.context('chrome')
        h.wait_for('second restored count',lambda:presentation().get('count')=='3' and presentation().get('restored')=='true',30)
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true}));')
        h.wait_for('restored clear menu',lambda:client.script('return !!document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\')'),10)
        client.script('document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\').dispatchEvent(new Event("command"));document.getElementById("webpanel-context").hidePopup();')
        h.wait_for('restored badge clear',lambda:badge()=='',10)
        assert client.script('return !Services.prefs.prefHasUserValue(arguments[0])',saved)
        client.script('window.__fixtureTitleEvents=0;const b=ChromeUtils.waiveXrays(document.getElementById("sidebar-panel-live-fixture").contentWindow).floorpWebPanelContentBrowser;b.addEventListener("pagetitlechanged",e=>{if(e.isTrusted && e.target===b)window.__fixtureTitleEvents++;});')
        signal['count'] = 3
        h.wait_for('live 3 delivered after restored clear',lambda:client.script('return window.__fixtureTitleEvents')>0,15)
        assert badge()=='', 'cleared restored count returned on the same live signal'
        assert client.script('return !Services.prefs.prefHasUserValue(arguments[0])',saved)
        signal['count'] = 4
        h.wait_for('new live 4 after cleared restored 3',lambda:badge()=='4',15)
        signal['count'] = 3
        h.wait_for('save 3 for separate neutral clear/restart',lambda:badge()=='3',15)
        client.script('Services.prefs.savePrefFile(null);')
        client.close(); client = None; host.close()
        signal['count'] = None
        require_same_build(app, report)
        session_ready.clear()
        host = h.HostProcess(app,app/'Contents/MacOS/floorp',profile,run,log)
        client = h.wait_for('neutral restored browser',connect,40)
        host.verify_session(client.session)
        require_same_build(app, report); client.context('chrome')
        h.wait_for('separate restored 3',lambda:presentation().get('count')=='3' and presentation().get('restored')=='true',30)
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true}));')
        h.wait_for('separate restored clear menu',lambda:client.script('return !!document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\')'),10)
        client.script('document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\').dispatchEvent(new Event("command"));document.getElementById("webpanel-context").hidePopup();')
        h.wait_for('clear before neutral restart',lambda:badge()=='',10)
        client.script('Services.prefs.savePrefFile(null);')
        client.close(); client = None; host.close()
        require_same_build(app, report)
        session_ready.clear()
        host = h.HostProcess(app,app/'Contents/MacOS/floorp',profile,run,log)
        client = h.wait_for('restart after clearing restored count',connect,40)
        host.verify_session(client.session)
        require_same_build(app, report); client.context('chrome')
        h.wait_for('neutral panel after cleared restart',lambda:client.script('const b=ChromeUtils.waiveXrays(document.getElementById("sidebar-panel-live-fixture")?.contentWindow)?.floorpWebPanelContentBrowser;return b?.browsingContext.currentWindowGlobal?.documentTitle')=='Google Messages for web: Conversations',30)
        assert badge()=='' and client.script('return !Services.prefs.prefHasUserValue(arguments[0])',saved), 'restored count returned after clear and restart'
        signal['count']=4
        h.wait_for('live count for stale clear test',lambda:badge()=='4',20)
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("click",{bubbles:true}));')
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true}));')
        h.wait_for('capture stale clear command',lambda:client.script('return !!document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\')'),10)
        client.script('window.__staleClear=document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\');window.__staleButton=document.getElementById("live-fixture");const p=JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.data"));p.data[0].url+="?replacement=1";p.data[0].loadAtStartupForBadges=false;Services.prefs.setStringPref("floorp.panelSidebar.data",JSON.stringify(p));')
        h.wait_for('replacement button mounts',lambda:client.script('return !!document.getElementById("live-fixture") && document.getElementById("live-fixture")!==window.__staleButton'),15)
        h.wait_for('replacement identity has its own live badge',lambda:badge()=='4',20)
        assert client.script('return document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.load-at-startup-for-badges"]\')?.getAttribute("checked")==="true" && JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.data")).data[0].loadAtStartupForBadges===false'),'stale menu must still show the captured target’s consent'
        client.script('window.__staleClear.dispatchEvent(new Event("command"));document.getElementById("webpanel-context").hidePopup();')
        time.sleep(0.6)
        assert badge()=='4','stale clear command dismissed replacement panel badge'
        report['stale_clear_preserves_replacement']=True
        # Paired initialized startup hover -> click-to-pin -> consent withdrawal.
        current=client.command('WebDriver:GetWindowHandle')
        current=current.get('value') if isinstance(current,dict) else current
        client.script('document.getElementById("panel-sidebar-close").dispatchEvent(new Event("command"));')
        h.wait_for('original owner closed',lambda:client.script('return window.gFloorpPanelSidebarCurrentPanel===null'),10)
        old_handles=set(client.handles())
        client.script('window.__pinOldConfig={owned:Services.prefs.prefHasUserValue("floorp.panelSidebar.config"),value:Services.prefs.getStringPref("floorp.panelSidebar.config","{}")};window.__pinOldData=Services.prefs.getStringPref("floorp.panelSidebar.data");const p=JSON.parse(window.__pinOldData);p.data[0].loadAtStartupForBadges=true;p.data[0].badgeStartupIdentity=JSON.stringify(["web",p.data[0].url,0]);Services.prefs.setStringPref("floorp.panelSidebar.data",JSON.stringify(p));Services.prefs.setStringPref("floorp.panelSidebar.config",JSON.stringify({...JSON.parse(window.__pinOldConfig.value),overlay:true,openOnHover:true,autoUnload:false}));window.__pinWindow=Services.ww.openWindow(window,"chrome://browser/content/browser.xhtml","_blank","chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=700,height=600",null);')
        def pin_owner():
            for handle in client.handles():
                if handle in old_handles:continue
                client.switch(handle);client.context('chrome')
                if client.script('return !!document.getElementById("live-fixture")'):return handle
            return None
        pinned=h.wait_for('pin owning window',pin_owner,30)
        h.wait_for('initialized eligible startup page',lambda:badge()=='4',30)
        assert client.script('return document.getElementById("sidebar-panel-live-fixture").getAttribute("data-panel-background-only")==="true"'),'pin control must start as startup-only'
        signal['count'] = None
        h.wait_for('neutral title before preview', lambda:client.script('return document.getElementById("sidebar-panel-live-fixture").browsingContext.associatedWindow.floorpWebPanelContentBrowser.browsingContext.currentWindowGlobal.documentTitle==="Google Messages for web: Conversations"'),15)
        before_hover = client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)
        assert before_hover.endswith(':4')
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("mouseover",{bubbles:true}));')
        h.wait_for('eligible hover preview',lambda:client.script('return document.getElementById("sidebar-panel-live-fixture").getAttribute("flex")==="1"'),10)
        time.sleep(2.2)
        assert client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==before_hover, 'preview erased the shared count'
        signal['count'] = 4
        h.wait_for('live title after preview',lambda:client.script('return document.getElementById("sidebar-panel-live-fixture").browsingContext.associatedWindow.floorpWebPanelContentBrowser.browsingContext.currentWindowGlobal.documentTitle.startsWith("(4)")'),15)
        report['neutral_preview_preserves_snapshot']=True
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("click",{bubbles:true}));const h=document.getElementById("sidebar-panel-live-fixture"),b=ChromeUtils.waiveXrays(h.contentWindow).floorpWebPanelContentBrowser;window.__pinState={host:h,browser:b,context:b.browsingContext.id,inner:b.browsingContext.currentWindowGlobal.innerWindowId,title:b.browsingContext.currentWindowGlobal.documentTitle};document.getElementById("live-fixture").dispatchEvent(new MouseEvent("mouseout",{bubbles:true,relatedTarget:document.documentElement}));const p=JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.data"));p.data[0].loadAtStartupForBadges=false;Services.prefs.setStringPref("floorp.panelSidebar.data",JSON.stringify(p));')
        time.sleep(0.6)
        assert client.script('const s=window.__pinState,h=document.getElementById("sidebar-panel-live-fixture"),b=ChromeUtils.waiveXrays(h?.contentWindow)?.floorpWebPanelContentBrowser;return h===s.host&&h.getAttribute("data-panel-background-only")==="false"&&b===s.browser&&b.browsingContext.id===s.context&&b.browsingContext.currentWindowGlobal.innerWindowId===s.inner&&b.browsingContext.currentWindowGlobal.documentTitle===s.title&&window.gFloorpPanelSidebarCurrentPanel==="live-fixture"&&getComputedStyle(document.getElementById("panel-sidebar-box")).display!=="none";'),'clicked eligible preview must retain visible initialized page after consent withdrawal'
        assert client.script('return !Services.prefs.prefHasUserValue(arguments[0])',saved),'startup opt-out must stop profile-wide last-seen persistence'
        client.switch(current);client.context('chrome')
        client.script('window.__pinWindow.close();Services.prefs.setStringPref("floorp.panelSidebar.data",window.__pinOldData);if(window.__pinOldConfig.owned)Services.prefs.setStringPref("floorp.panelSidebar.config",window.__pinOldConfig.value);else Services.prefs.clearUserPref("floorp.panelSidebar.config");')
        h.wait_for('pin window closes',lambda:pinned not in client.handles(),15)
        report['click_to_pin_retains_initialized_session_after_revocation']=True
        # Exercise a live identity change while the second response is held.
        def change_container(number):
            client.script("""
                const p=JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.data"));
                Object.assign(p.data[0], {userContextId:arguments[0],loadAtStartupForBadges:true,badgeStartupIdentity:JSON.stringify(["web",p.data[0].url,arguments[0]])});
                Services.prefs.setStringPref("floorp.panelSidebar.data",JSON.stringify(p));
            """,number)
        def mounted():
            return client.script("""
                const b=document.getElementById("sidebar-panel-live-fixture")?.browsingContext?.associatedWindow?.floorpWebPanelContentBrowser;
                const page=b?.browsingContext?.currentWindowGlobal;
                const icon=document.querySelector("#live-fixture img");
                return [page?.documentPrincipal?.isContentPrincipal && page.documentPrincipal.userContextId,
                        icon?.getAttribute("src"),Services.prefs.getStringPref(arguments[0],"")];
            """,saved)
        change_container(1)
        client.script('document.getElementById("live-fixture").click();')
        h.wait_for('container one live badge',lambda:badge()=='4' and mounted()[0]==1,20)
        marker='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
        client.script('document.getElementById("sidebar-panel-live-fixture").browsingContext.associatedWindow.floorpWebPanelContentBrowser.mIconURL=arguments[0]',marker)
        h.wait_for('container one icon and saved count',lambda:mounted()[1]==marker and mounted()[2].endswith(',1]:4'),15)
        signal['count']=8
        release_page.clear()
        requested.clear()
        try:
            change_container(2)
            assert requested.wait(12), 'replacement page never requested'
            for _ in range(12):
                principal, icon, snapshot=mounted()
                assert badge()=='' and icon!=marker and not snapshot and principal!=1, (badge(),icon,snapshot,principal)
                time.sleep(0.1)
        finally:
            release_page.set()
        h.wait_for('approved container two live count',lambda:badge()=='8' and mounted()[0]==2 and mounted()[2].endswith(',2]:8'),20)
        assert mounted()[1]!=marker
        report['container_replacement_isolated']=True
        # Explicit viewing of a count-free page retires the last-seen value.
        assert client.script('return window.gFloorpPanelSidebarCurrentPanel==="live-fixture"')
        client.script('document.getElementById("panel-sidebar-close").dispatchEvent(new Event("command"))')
        signal['count']=None
        h.wait_for('neutral hidden title',lambda:client.script('return document.getElementById("sidebar-panel-live-fixture").browsingContext.associatedWindow.floorpWebPanelContentBrowser.browsingContext.currentWindowGlobal.documentTitle==="Google Messages for web: Conversations"'),15)
        assert mounted()[2].endswith(',2]:8')
        client.script('document.getElementById("live-fixture").click()')
        h.wait_for('explicit neutral view retires saved count',lambda:not mounted()[2],10)
        h.wait_for('retained count is last seen even without saved storage',lambda:presentation()==dict(count='8',restored='true',label=panel['url']+'?replacement=1, last seen unread: 8'),10)
        signal['count']=8
        h.wait_for('same count becomes live again',lambda:presentation()==dict(count='8',restored='false',label=panel['url']+'?replacement=1, unread: 8'),10)
        signal['count']=None
        h.wait_for('neutral view again retires saved count',lambda:not mounted()[2] and presentation().get('restored')=='true',15)
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true}));')
        h.wait_for('retained clear menu',lambda:client.script('return !!document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\')'),10)
        client.script('document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\').dispatchEvent(new Event("command"));document.getElementById("webpanel-context").hidePopup();')
        h.wait_for('retained badge clear',lambda:badge()=='',10)
        assert client.script('return !Services.prefs.prefHasUserValue(arguments[0])',saved)
        signal['count']=8
        h.wait_for('dismissed 8 delivered again',lambda:client.script('return document.getElementById("sidebar-panel-live-fixture").browsingContext.associatedWindow.floorpWebPanelContentBrowser.browsingContext.currentWindowGlobal.documentTitle.startsWith("(8)")'),15)
        time.sleep(1)
        assert not badge() and not mounted()[2], 'dismissed retained count returned'
        signal['count']=6
        h.wait_for('new live count after retained dismissal',lambda:presentation().get('count')=='6' and presentation().get('restored')=='false' and mounted()[2].endswith(',2]:6'),15)
        signal['count']=None
        h.wait_for('retire count before session restart',lambda:not mounted()[2] and presentation().get('restored')=='true',15)
        report['retained_dismissal_verified']=True
        client.script("""
          document.getElementById("panel-sidebar-close").dispatchEvent(new Event("command"));
          Services.prefs.setBoolPref("sidebar.verticalTabs",true);
          Services.prefs.setBoolPref("sidebar.revamp",true);
          Services.prefs.setIntPref("browser.startup.page",3);
          const old=[...gBrowser.tabs];
          const tabs=["about:robots","about:mozilla","about:license"].map(url=>gBrowser.addTrustedTab(url));
          gBrowser.selectedTab=tabs[1];
          for(const tab of old) gBrowser.removeTab(tab,{animate:false});
        """)
        def session_state():
            return client.script("""return [Array.from(gBrowser.tabs,t=>t.linkedBrowser.currentURI.spec),
                gBrowser.selectedTab.linkedBrowser.currentURI.spec,gBrowser.tabContainer.verticalMode]""")
        h.wait_for('third tab loaded',lambda:session_state()[0]==['about:robots','about:mozilla','about:license'],15)
        client.script('gBrowser.removeTab(gBrowser.tabs[2],{animate:false})')
        def closed_index():
            return client.script('return SessionStore.getClosedTabDataForWindow(window).findIndex(t=>t.state.entries.some(e=>e.url==="about:license"))')
        h.wait_for('closed history seeded',lambda:closed_index()>=0,15)
        wanted=[['about:robots','about:mozilla'],'about:mozilla',True]
        h.wait_for('seeded vertical session',lambda:session_state()==wanted,15)
        def set_zoom(zoom):
            client.script("""
              const key="floorp.panelSidebar.data", data=JSON.parse(Services.prefs.getStringPref(key));
              data.data[0].zoomLevel=arguments[0];
              Services.prefs.setStringPref(key,JSON.stringify(data));
            """,zoom)
        def hidden_zoom():
            return client.script("""
              const host=document.getElementById("sidebar-panel-live-fixture");
              const b=host?.browsingContext?.associatedWindow?.floorpWebPanelContentBrowser;
              return host?.getAttribute("data-panel-background-only")==="true" &&
                b?.browsingContext?.currentWindowGlobal?.documentURI?.prePath==="https://messages.google.com"
                  ? b.fullZoom : null;
            """)
        set_zoom(1.25)
        client.script('Services.prefs.setBoolPref("floorp.panelSidebar.enabled",false)')
        h.wait_for('panel disabled',lambda:client.script('return !document.getElementById("sidebar-panel-live-fixture")'),10)
        client.script('Services.prefs.setBoolPref("floorp.panelSidebar.enabled",true)')
        h.wait_for('approved hidden page uses saved zoom',lambda:hidden_zoom()==1.25,20)
        set_zoom(1.5)
        h.wait_for('hidden page follows preference change',lambda:hidden_zoom()==1.5,10)
        assert session_state()==wanted and closed_index()>=0
        with (profile/'user.js').open('a') as settings:
            settings.write('user_pref("browser.startup.page", 3);\n')
        # Allow the browser to persist the edited panel instead of reseeding it.
        user=profile/'user.js'
        user.write_text(''.join(line for line in user.read_text().splitlines(True) if 'floorp.panelSidebar.data' not in line))
        client.script('window.setTimeout(()=>Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit),250)')
        client.close()
        client=None
        h.wait_for('clean browser shutdown',lambda:host.poll() is not None,30)
        host.close()
        require_same_build(app, report)
        session_ready.clear()
        host=h.HostProcess(app,app/'Contents/MacOS/floorp',profile,run,log)
        client=h.wait_for('session restart',connect,40)
        host.verify_session(client.session)
        require_same_build(app, report)
        client.context('chrome')
        h.wait_for('vertical session and opted-in panel restored',lambda:session_state()==wanted and mounted()[0]==2,30)
        assert not badge() and not mounted()[2]
        assert client.script('return JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.data")).data[0].loadAtStartupForBadges')
        h.wait_for('restored hidden page reapplies zoom',lambda:hidden_zoom()==1.5,15)
        report['hidden_zoom_and_enablement_restored']=True
        signal['count']=9
        h.wait_for('live count after session restore',lambda:badge()=='9',15)
        index=closed_index()
        assert index>=0
        client.script('SessionStore.undoCloseTab(window,arguments[0])',index)
        h.wait_for('recovered tab selected at original position',lambda:session_state()==[['about:robots','about:mozilla','about:license'],'about:license',True],20)
        report.update(closed_tab_recovered=True,vertical_session_restored=True,explicit_view_clear_survives_restart=True)
        client.script("""
          const key="floorp.panelSidebar.config";
          Services.prefs.setStringPref(key,JSON.stringify({...JSON.parse(Services.prefs.getStringPref(key,"{}")),autoUnload:true}));
          document.getElementById("live-fixture").click();
          window.__approvedHost=document.getElementById("sidebar-panel-live-fixture");
          window.__approvedBrowser=window.__approvedHost.browsingContext.associatedWindow.floorpWebPanelContentBrowser;
        """)
        h.wait_for('approved page open',lambda:client.script('return window.gFloorpPanelSidebarCurrentPanel==="live-fixture"'),10)
        def explicit_close():
            client.script('document.getElementById("panel-sidebar-close").dispatchEvent(new Event("command"))')
            h.wait_for('explicit close',lambda:client.script('return window.gFloorpPanelSidebarCurrentPanel===null'),10)
        explicit_close()
        assert client.script('return window.__approvedHost.isConnected && window.__approvedBrowser.isConnected && window.__approvedHost.getAttribute("data-panel-background-only")==="true"')
        client.script('document.getElementById("live-fixture").click();window.__approvedBrowser.loadURI(Services.io.newURI("https://messages.google.com/settings"),{triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});')
        h.wait_for('unsupported page committed',lambda:client.script('return window.__approvedBrowser.browsingContext.currentWindowGlobal.documentURI.spec==="https://messages.google.com/settings"'),15)
        explicit_close()
        h.wait_for('unsupported page unloaded',lambda:client.script('return !window.__approvedHost.isConnected && !window.__approvedBrowser.browsingContext && !document.getElementById("sidebar-panel-live-fixture")'),10)
        def open_fixture():
            client.script('document.getElementById("live-fixture").click()')
            h.wait_for('manual fixture selected',lambda:client.script('return window.gFloorpPanelSidebarCurrentPanel==="live-fixture"'),10)
        def capture_host():
            client.script('window.__approvedHost=document.getElementById("sidebar-panel-live-fixture");window.__approvedBrowser=window.__approvedHost.browsingContext.associatedWindow.floorpWebPanelContentBrowser')
        for failure in (False, True):
            requested.clear()
            release_page.clear()
            try:
                open_fixture()
                assert requested.wait(12)
                capture_host()
                if failure:
                    signal['network_error']=True
                    release_page.set()
                    h.wait_for('network error committed',lambda:client.script('return window.__approvedBrowser.browsingContext.currentWindowGlobal.documentURI.spec.startsWith("about:neterror")'),20)
                else:
                    assert client.script('return window.__approvedBrowser.browsingContext.currentWindowGlobal.documentURI.spec==="about:blank"')
                signal['network_error']=False
                explicit_close()
                h.wait_for('clean replacement host',lambda:client.script('const h=document.getElementById("sidebar-panel-live-fixture");return !window.__approvedHost.isConnected && !window.__approvedBrowser.browsingContext && h && h!==window.__approvedHost && h.hidden && h.getAttribute("data-panel-background-only")==="true"'),15)
            finally:
                signal['network_error']=False
                release_page.set()
            h.wait_for('approved destination recovered',lambda:badge()=='9' and mounted()[0]==2,20)
            capture_host()
            client.script('window.__approvedBrowser.loadURI(Services.io.newURI("https://messages.google.com/settings"),{triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});')
            h.wait_for('navigation after close stops background page',lambda:client.script('return !window.__approvedHost.isConnected && !window.__approvedBrowser.browsingContext && !document.getElementById("sidebar-panel-live-fixture")'),15)
        report['pending_and_error_recovery']=True
        report['auto_unload_checks_committed_page']=True
        # The local fixture can change route with history.replaceState, without
        # replacing its document or assigning a new title.
        def silent_navigation(background):
            client.script("""
              const b=window.__approvedBrowser, page=b.browsingContext.currentWindowGlobal;
              if (page.documentURI.prePath !== "https://messages.google.com" ||
                  !page.documentURI.pathQueryRef.startsWith("/web/") ||
                  window.__approvedHost.getAttribute("data-panel-background-only") !== arguments[0])
                throw Error("Missing supported route or unexpected ownership");
              window.__titleEvents=0;
              window.__routePage=page.innerWindowId;
              window.__routeTitle=page.documentTitle;
              window.__recordTitle=()=>window.__titleEvents++;
              b.addEventListener("pagetitlechanged",window.__recordTitle);
              window.__samePageRoute=false;
              window.__routeTimer=window.setInterval(()=>{
                const current=b.browsingContext?.currentWindowGlobal;
                if(current?.documentURI.spec==="https://messages.google.com/settings" &&
                   current.innerWindowId===window.__routePage && current.documentTitle===window.__routeTitle)
                  window.__samePageRoute=true;
              },10);
            """, 'true' if background else 'false')
            signal['off_route'] = True
            try:
                h.wait_for('same document entered settings', lambda: client.script('return window.__samePageRoute'), 8)
                if background:
                    h.wait_for('poll retires unsupported background document', lambda: client.script("""
                      return !window.__approvedHost.isConnected && !window.__approvedBrowser.browsingContext &&
                        !document.getElementById("sidebar-panel-live-fixture");
                    """), 3)
                else:
                    time.sleep(2.2)
                    assert client.script("""
                      const page=window.__approvedBrowser.browsingContext?.currentWindowGlobal;
                      return window.__approvedHost.isConnected && page?.innerWindowId===window.__routePage &&
                        page.documentURI.spec==="https://messages.google.com/settings";
                    """)
                assert client.script('return window.__titleEvents') == 0
            finally:
                signal['off_route'] = False
                client.script("""
                  window.clearInterval(window.__routeTimer);
                  window.__approvedBrowser.removeEventListener("pagetitlechanged",window.__recordTitle);
                """)
        open_fixture()
        h.wait_for('manual supported fixture',lambda:badge()=='9',15)
        capture_host()
        silent_navigation(False)
        explicit_close()
        h.wait_for('manual settings unloaded on close',lambda:client.script('return !window.__approvedHost.isConnected'),10)
        open_fixture()
        h.wait_for('background control ready',lambda:badge()=='9' and mounted()[0]==2,15)
        capture_host()
        explicit_close()
        silent_navigation(True)
        report['silent_navigation_ownership'] = True
        client.script('window.__approvedData=Services.prefs.getStringPref("floorp.panelSidebar.data")')
        # Revoke via the actual menu while only the approved background page is alive.
        signal['count'] = 7
        open_fixture()
        h.wait_for('fresh live count before revocation', lambda: badge() == '7', 20)
        capture_host()
        explicit_close()
        h.wait_for('hidden approved page and saved count', lambda: client.script("""
          return window.gFloorpPanelSidebarCurrentPanel === null &&
            window.__approvedHost.getAttribute("data-panel-background-only") === "true" &&
            !!window.__approvedBrowser.browsingContext &&
            Services.prefs.getStringPref(arguments[0], "").endsWith(",2]:7");
        """, saved), 15)
        client.script("""
          document.getElementById("live-fixture").dispatchEvent(new MouseEvent("contextmenu", {bubbles:true}));
        """)
        selector = '[data-floorp-context-menu-key="floorp.webpanel.load-at-startup-for-badges"]'
        h.wait_for('checked startup choice', lambda: client.script(
            'return document.querySelector(arguments[0])?.getAttribute("checked") === "true"', selector), 10)
        client.script("""
          document.querySelector(arguments[0]).dispatchEvent(new Event("command"));
          document.getElementById("webpanel-context").hidePopup();
        """, selector)
        h.wait_for('revocation destroys background browser and clears saved count', lambda: client.script("""
          const panel = JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.data")).data[0];
          return panel.id === "live-fixture" && !panel.loadAtStartupForBadges &&
            !!document.getElementById("live-fixture") &&
            !window.__approvedHost.isConnected && !window.__approvedBrowser.browsingContext &&
            !document.getElementById("sidebar-panel-live-fixture") &&
            !Services.prefs.prefHasUserValue(arguments[0]);
        """, saved) and not badge(), 15)
        report['background_revocation_clears_host_and_snapshot'] = True
        # Dismissing a floating panel keeps manual ownership even after opt-out.
        client.script("""
          Services.prefs.setStringPref("floorp.panelSidebar.data",window.__approvedData);
        """)
        open_fixture()
        h.wait_for('reapproved panel',lambda:badge()=='7' and mounted()[2].endswith(',2]:7'),15)
        capture_host()
        client.script("""
          window.__manualPage=window.__approvedBrowser.browsingContext.currentWindowGlobal.innerWindowId;
          document.getElementById("panel-sidebar-float").dispatchEvent(new Event("command"));
          window.requestAnimationFrame(()=>window.requestAnimationFrame(()=>{
            const outside=document.getElementById("urlbar-input");
            outside.focus();
            outside.dispatchEvent(new MouseEvent("mousedown",{bubbles:true}));
          }));
        """)
        h.wait_for('dismiss floating panel',lambda:client.script("""
          return document.getElementById("panel-sidebar-box").getAttribute("data-floating")==="true" &&
            window.gFloorpPanelSidebarCurrentPanel===null;
        """),10)
        client.script("""
          document.getElementById("live-fixture").dispatchEvent(new MouseEvent("contextmenu", {bubbles:true}));
        """)
        h.wait_for('approved floating menu',lambda:client.script(
            'return document.querySelector(arguments[0])?.getAttribute("checked")==="true"',selector),10)
        client.script("""
          document.querySelector(arguments[0]).dispatchEvent(new Event("command"));
          document.getElementById("webpanel-context").hidePopup();
        """,selector)
        h.wait_for('dismissed opt-out clears saved count',lambda:not mounted()[2],10)
        def manual_session():
            return client.script("""
              return window.__approvedHost.isConnected && window.__approvedBrowser.isConnected &&
                window.__approvedBrowser.browsingContext.currentWindowGlobal.innerWindowId===window.__manualPage &&
                !JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.data")).data[0].loadAtStartupForBadges;
            """)
        assert manual_session()
        open_fixture()
        assert manual_session()
        report['floating_revocation_preserves_manual_document'] = True
        require_same_build(app, report, completed=True)
        functional_success(report)
        report.update(unsupported_route_is_window_local=True,mounted_shared_count=True,dismissal_survives_resize=True,new_count_after_dismissal=True,real_profile_restarts=5,restored_badge_without_live_signal=True,english_and_japanese_labels=True,restored_to_live_transition=True,clear_restored_badge=True,private_live_count_isolation=True,clear_restored_same_live_suppressed=True,clear_restored_survives_restart=True)
    finally:
        finish_fixture(report, run/'report.json', client.close if client else None,
                       host.close if host else None, proxy.shutdown, proxy.server_close)

if report.get("status") == "unverified":
    raise SystemExit(2)
