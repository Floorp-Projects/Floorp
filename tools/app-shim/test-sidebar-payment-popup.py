# SPDX-License-Identifier: MPL-2.0
"""Account-free popup regression against the packaged candidate, never Shop."""
from sidebar_build_provenance import verify_build, functional_success, require_same_build, source_revision, finish_fixture
from pathlib import Path
import argparse, platform, subprocess
import http.server, importlib.util, json, socket, sys, tempfile, threading, time

root = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--expected-build-kind', choices=['pr-chrome-overlay','release-overlay'], default='pr-chrome-overlay')
parser.add_argument('--expected-revision', help='Expected custom chrome source commit/snapshot; required for verified QA')
parser.add_argument('app', type=Path, help='Disposable macOS Floorp app built from the revision being tested')
parser.add_argument('--expect-popup-panels', type=int, default=0, choices=[0, 1], help='Use 1 only for the unguarded negative control')
parser.add_argument('--expected-case-revision', help='Approved test checkout, defaults to the candidate revision')
args = parser.parse_args()
if not args.expected_revision:
    print(json.dumps({"status":"unverified","reason":"Supply an approved --expected-revision"}))
    raise SystemExit(2)
if not __debug__: raise SystemExit('Assertions required')
spec = importlib.util.spec_from_file_location('test_runtime', root/'test-runtime.py')
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)
run = Path(tempfile.mkdtemp(prefix='popup-regression-', ))
profile = run / 'profile'
profile.mkdir(exist_ok=True)

class Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_CONNECT(self):
        # All HTTPS goes to this local rejecting proxy in the disposable profile.
        # The eligible startup URL can create its browser but never contact an
        # external service, use an account, or receive external page code.
        self.send_error(503, 'Account-free startup fixture')

    def do_GET(self):
        port = self.server.server_port
        if self.path == '/receiver':
            page = '<title>Receiver</title><script>opener.postMessage("fixture-ready", "http://127.0.0.1:%s")</script>' % port
        elif self.path == '/panel':
            page = '<title>Background panel fixture</title>'
        else:
            page = '''<title>Waiting</title><button id="launch">Open test popup</button><script>
              addEventListener('message', event => {
                if(event.origin === 'http://localhost:%s' && event.data === 'fixture-ready') document.title='Handshake complete';
              });
              launch.onclick = () => {
                const popup = window.open('about:blank', 'payment-fixture', 'width=420,height=500');
                window.initialOK = popup.location.href === 'about:blank' && popup.opener === window;
                setTimeout(() => popup.location.href='http://localhost:%s/receiver', 100);
              };
              </script>''' % (port, port)
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(page.encode())

server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
threading.Thread(target=server.serve_forever, daemon=True).start()
port = h.unused_port()
prefs = {
    'marionette.port': port,
    'browser.shell.checkDefaultBrowser': False,
    'browser.startup.homepage_override.mstone': 'ignore',
    'browser.startup.page': 0,
    'browser.startup.homepage': 'about:blank',
    'browser.aboutwelcome.enabled': False,
    'browser.warnOnQuit': False,
    'browser.tabs.warnOnClose': False,
    'network.proxy.type': 1,
    'network.proxy.ssl': '127.0.0.1',
    'network.proxy.ssl_port': server.server_port,
    'floorp.panelSidebar.enabled': True,
    'floorp.panelSidebar.data': json.dumps({'data': [{
        'id': 'popup-test-panel', 'type': 'web', 'width': 300,
        'url': 'https://web.whatsapp.com/',
        'icon': None, 'zoomLevel': None, 'userAgent': None, 'extensionId': None,
        'userContextId': 0, 'loadAtStartupForBadges': True,
        'badgeStartupIdentity':'["web","https://web.whatsapp.com/",0]',
    }]}),
}
(profile/'user.js').write_text(''.join(f'user_pref({json.dumps(k)}, {json.dumps(v)});\n' for k,v in prefs.items()))
app = args.app.resolve()
expected_panel_count = args.expect_popup_panels
log = None
host = None
client = None
case_revision = source_revision(root.parents[1])
expected_revision = args.expected_revision
report = {**verify_build(app,expected_revision,args.expected_build_kind), 'status': 'failed', 'functional_status':'not_run', 'native_started':False, 'profile': str(profile), 'test_pages': 'loopback fixtures only', 'expected_popup_panels': expected_panel_count, 'platform': platform.platform(),
          'coverage_scope': 'macOS loopback popup fixture only',
          'test_checkout_revision': case_revision, 'expected_case_revision':args.expected_case_revision or expected_revision}
try:
    if report.get('build_provenance') != 'verified':
        report['status']='unverified'
        raise SystemExit(2)
    log = (run/'browser.log').open('w')
    require_same_build(app, report)
    host = h.HostProcess(app, app/'Contents/MacOS/floorp', profile, run, log)
    report['native_started']=True
    def connect():
        if host.poll() is not None:
            raise RuntimeError(f'Candidate exited: {host.returncode}')
        try:
            return h.Marionette(port)
        except (ConnectionRefusedError, socket.timeout):
            return None
    client = h.wait_for('candidate test connection', connect, 45)
    host.verify_session(client.session)
    require_same_build(app, report)
    client.context('chrome')
    h.wait_for('normal-window panel preload', lambda: client.script('return document.querySelectorAll(".sidebar-panel-browser").length') == 1, 30)
    if expected_panel_count == 0:
        legacy='floorp.browser.sidebar2.data'
        client.script('Services.prefs.setStringPref(arguments[0],arguments[1])',legacy,json.dumps({'data':{'qa':{'url':'https://example.invalid/'}},'index':['qa']}))
        def migration_state():
            return client.script('return [arguments[0],"floorp.panelSidebar.data","floorp.panelSidebar.config"].map(k=>Services.prefs.getStringPref(k,""))',legacy)
        original_state=migration_state()
        assert client.script('return !!window.floorpWebPanelPopupNotifications')
    client.context('content')
    client.navigate(f'http://127.0.0.1:{server.server_port}/merchant')
    handle = client.command('WebDriver:GetWindowHandle')
    normal = handle.get('value') if isinstance(handle, dict) else handle
    before_handles = set(client.handles())
    element = client.command('WebDriver:FindElement', {'using': 'css selector', 'value': '#launch'})
    element_id = element.get('value', element)['element-6066-11e4-a52e-4f735466cecf']
    client.command('WebDriver:ElementClick', {'id': element_id})
    popup = h.wait_for('fixture popup', lambda: next((v for v in client.handles() if v not in before_handles), None), 20)
    client.switch(popup)
    client.context('chrome')
    h.wait_for('popup startup', lambda: client.script('return !!window.gBrowser?.selectedBrowser && !!window.gBrowserInit?.delayedStartupFinished'), 20)
    # Delayed feature mounting has an opportunity to run before inspection.
    time.sleep(1)
    if expected_panel_count==0:
        assert migration_state()==original_state, 'popup changed sidebar preferences'
        assert client.script('return !window.floorpWebPanelPopupNotifications')
    geometry = client.script('return {toolbar:window.toolbar.visible, panels:document.querySelectorAll(".sidebar-panel-browser").length}')
    assert geometry == {'toolbar': False, 'panels': expected_panel_count}, geometry
    client.context('content')
    assert client.script('return !!window.opener'), 'Popup lost opener'
    assert client.script('return document.title') == 'Receiver'
    assert client.script('return location.href') == f'http://localhost:{server.server_port}/receiver'
    client.command('WebDriver:CloseWindow')
    client.switch(normal)
    h.wait_for('cross-origin opener reply', lambda: client.script('return document.title') == 'Handshake complete', 15)
    assert client.script('return window.initialOK === true'), 'Initial about:blank/opener relationship failed'
    client.context('chrome')
    assert client.script('return document.querySelectorAll(".sidebar-panel-browser").length') == 1
    client.script("Services.prefs.setStringPref(\"floorp.panelSidebar.data\", JSON.stringify({data:[]}));")
    h.wait_for('preference removal unload', lambda: client.script('return document.querySelectorAll(".sidebar-panel-browser").length') == 0, 15)
    # With no selected panel the content box intentionally collapses. Its
    # connected container and the visible rail must still remain in the window.
    sidebar_state=client.script('const box=document.getElementById("panel-sidebar-box"),rail=document.getElementById("panel-sidebar-select-box"),rect=rail?.getBoundingClientRect();return {box_exists:!!box&&box.isConnected,rail_visible:!!rail&&rail.isConnected&&getComputedStyle(rail).display!=="none"&&rect.width>0&&rect.height>0,rail_width:rect?.width,rail_height:rect?.height};')
    sidebar_preserved=sidebar_state['box_exists'] and sidebar_state['rail_visible']
    assert sidebar_preserved,'Normal sidebar container was lost after panel deletion'
    if expected_panel_count == 0:
        client.script('window.__migrationControl=Services.ww.openWindow(window,"chrome://browser/content/browser.xhtml","_blank","chrome,dialog=no,all=yes,toolbar=yes",null)')
        h.wait_for('normal migration and router',lambda:client.script('return !!window.__migrationControl.floorpWebPanelPopupNotifications') and not migration_state()[0] and json.loads(migration_state()[1])['data'][0]['id']=='qa',20)
        client.script('window.__migrationControl.close()')
        report['migration_and_router_control']=True

    require_same_build(app, report, completed=True)
    functional_success(report)
    report.update(preference_removal_unloads=True, initial_about_blank_and_opener=True, popup=geometry, opener_handshake=True, normal_sidebar_preserved=sidebar_preserved, normal_sidebar_geometry=sidebar_state)
except Exception as error:
    report["error"]=str(error)
    raise
finally:
    finish_fixture(report, run/'report.json', client.close if client else None,
                   host.close if host else None, log.close if log else None,
                   server.shutdown, server.server_close)

if report.get("status") == "unverified":
    raise SystemExit(2)
