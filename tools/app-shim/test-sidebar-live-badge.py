# SPDX-License-Identifier: MPL-2.0
"""Account-free mounted badge regression using an isolated HTTPS fixture."""
from pathlib import Path
import argparse, hashlib, http.server, importlib.util, json, platform
import shutil, socket, ssl, subprocess, tempfile, threading, time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('app', type=Path)
args = parser.parse_args()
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

class Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_CONNECT(self):
        if self.path != 'messages.google.com:443':
            self.send_error(403)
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
        if self.path == '/fixture-count':
            body = '' if signal['count'] is None else str(signal['count'])
        else:
            # This is the fixture's own page script, not injected feature code.
            title = ('('+str(signal['count'])+') ' if signal['count'] is not None else '')+'Google Messages for web: Conversations'
            body = '<title>'+title+'</title>'+"""
              <script>setInterval(async()=>{const n=await(await fetch('/fixture-count',
              {cache:'no-store'})).text(); document.title=(n?'('+n+') ':'')+'Google Messages for web: Conversations';},200)</script>"""
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body.encode())

class Marionette(h.Marionette):
    def __init__(self, port):
        self.socket = socket.create_connection(('127.0.0.1', port), timeout=5)
        self.socket.settimeout(60)
        self.buffer, self.sequence = b'', 0
        assert self.receive()['marionetteProtocol'] == 3
        self.session = self.command('WebDriver:NewSession', {'acceptInsecureCerts': True})

proxy = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
threading.Thread(target=proxy.serve_forever, daemon=True).start()
port = h.unused_port()
panel = {'id':'live-fixture', 'type':'web', 'url':'https://messages.google.com/web/',
         'width':300, 'userContextId':0, 'icon':None, 'zoomLevel':None,
         'userAgent':False, 'extensionId':None, 'loadAtStartupForBadges':True}
prefs = {'marionette.port':port, 'browser.shell.checkDefaultBrowser':False,
         'browser.startup.homepage_override.mstone':'ignore', 'browser.startup.page':0,
         'browser.aboutwelcome.enabled':False, 'network.proxy.type':1,
         'network.proxy.http':'127.0.0.1', 'network.proxy.http_port':proxy.server_port,
         'network.proxy.ssl':'127.0.0.1', 'network.proxy.ssl_port':proxy.server_port,
         'network.trr.mode':5, 'floorp.panelSidebar.enabled':True,
         'floorp.panelSidebar.data':json.dumps({'data':[panel]})}
(profile/'user.js').write_text(''.join(f'user_pref({json.dumps(k)},{json.dumps(v)});\n' for k,v in prefs.items()))
app = args.app.resolve()
client = None
report = {'status':'failed','platform':platform.platform(), 'app_source_revision':'unknown',
          'test_checkout_revision':subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip(),
          'bundle_sha256':hashlib.sha256((app/'Contents/Resources/omni.ja').read_bytes()).hexdigest(),
          'network':'local rejecting proxy; only own Messages fixture served'}
saved = 'floorp.panelSidebar.savedUnread.live-fixture'
expected = json.dumps([panel['url'],0],separators=(',',':'))+':3'
with (run/'browser.log').open('w') as log:
    host = h.HostProcess(app, app/'Contents/MacOS/floorp', profile, run, log)
    try:
        def connect():
            try: return Marionette(port)
            except OSError: return None
        client = h.wait_for('browser',connect,40)
        host.verify_session(client.session)
        client.context('chrome')
        badge = lambda: client.script('return document.getElementById("live-fixture")?.querySelector(".panel-sidebar-unread-badge")?.textContent ?? ""')
        h.wait_for('mounted live badge',lambda:badge()=='3',30)
        h.wait_for('saved live count',lambda:client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==expected,15)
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
        client.script('Services.prefs.clearUserPref(arguments[0]);',saved)
        client.switch(original)
        client.context('chrome')
        h.wait_for('unchanged live count repairs shared storage',lambda:client.script('return Services.prefs.getStringPref(arguments[0],"")',saved)==expected,15)
        assert badge()=='3'
        # Exercise the actual registered component control through its menu.
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true}));')
        h.wait_for('clear menu',lambda:client.script('return !!document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\')'),10)
        client.script('document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\').dispatchEvent(new Event("command")); document.getElementById("webpanel-context").hidePopup();')
        h.wait_for('dismissed mounted badge',lambda:badge()=='',10)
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
        host = h.HostProcess(app,app/'Contents/MacOS/floorp',profile,run,log)
        client = h.wait_for('restarted browser',connect,40)
        host.verify_session(client.session)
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
        host = h.HostProcess(app,app/'Contents/MacOS/floorp',profile,run,log)
        client = h.wait_for('second restarted browser',connect,40)
        host.verify_session(client.session)
        client.context('chrome')
        h.wait_for('second restored count',lambda:presentation().get('count')=='3' and presentation().get('restored')=='true',30)
        client.script('document.getElementById("live-fixture").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true}));')
        h.wait_for('restored clear menu',lambda:client.script('return !!document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\')'),10)
        client.script('document.querySelector(\'[data-floorp-context-menu-key="floorp.webpanel.clear-badge"]\').dispatchEvent(new Event("command"));document.getElementById("webpanel-context").hidePopup();')
        h.wait_for('restored badge clear',lambda:badge()=='',10)
        assert client.script('return !Services.prefs.prefHasUserValue(arguments[0])',saved)
        report.update(status='passed',mounted_shared_count=True,dismissal_survives_resize=True,new_count_after_dismissal=True,real_profile_restarts=2,restored_badge_without_live_signal=True,english_and_japanese_labels=True,restored_to_live_transition=True,clear_restored_badge=True)
    finally:
        if client: client.close()
        host.close()
        proxy.shutdown()
        proxy.server_close()
        (run/'report.json').write_text(json.dumps(report,indent=2))
        print(json.dumps(report))
