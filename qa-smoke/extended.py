import json
import os
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import probe as p


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/landed")
            self.end_headers()
            return
        if self.path == "/slow":
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header(
                "Content-Disposition", 'attachment; filename="cancel-qa.bin"'
            )
            self.send_header("Content-Length", str(1024 * 1024 * 16))
            self.end_headers()
            try:
                for _ in range(512):
                    self.wfile.write(bytes(32768))
                    time.sleep(0.06)
            except OSError:
                pass
            return
        self.send_response(404 if self.path == "/missing" else 200)
        if self.path == "/file":
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header(
                "Content-Disposition", 'attachment; filename="floorp-smoke.txt"'
            )
            body = b"Floorp QA 1240\n"
        else:
            self.send_header("Content-Type", "text/html; charset=utf-8")
            body = f"""<title>QA {self.path}</title><h1>日本語の表示</h1><input id="form"><button onclick="document.querySelector('output').textContent=document.querySelector('input').value">OK</button><output></output><a id="go" href="/next">Next</a><a id="slow" href="/slow">Slow</a><a id="dl" href="/file">File</a>""".encode()
        self.end_headers()
        self.wfile.write(body)


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = "http://127.0.0.1:%s/start" % server.server_port
name = os.getenv("QA_NAME", "extended")
exe = Path(os.environ["QA_BINARY"])
profile = Path(tempfile.mkdtemp(dir=p.root)) / "profile"
profile.mkdir()
(profile / "Downloads").mkdir()
print(profile)
out = {}


def wait(fn, timeout=8):
    t = time.time()
    while time.time() - t < timeout:
        if fn():
            return True
        time.sleep(0.2)
    return False


def test(key, fn):
    try:
        v = fn()
        assert v, repr(v)
        out[key] = "PASS"
    except Exception as e:
        out[key] = "ERROR " + str(e)[:220]
        traceback.print_exc(limit=4)
    print(key, out[key], flush=True)
    Path(name + ".json").write_text(json.dumps(out, indent=2))


def chrome(code, *args, async_=False):
    with p.m.using_context("chrome"):
        return (p.m.execute_async_script if async_ else p.m.execute_script)(
            code, script_args=args, script_timeout=10000
        )


def el(selector):
    return p.m.find_element("css selector", selector)


def workspace_switch():
    ids = lambda: chrome(
        'return [...document.querySelectorAll("#workspacesPopupContent [id^=workspace-]")].map(x=>x.id)'
    )
    original = ids()
    assert original
    chrome('document.getElementById("workspaces-toolbar-button").click()')
    assert wait(
        lambda: chrome(
            'return document.getElementById("workspacesToolbarButtonPanel")?.closest("panel")?.state==="open"'
        )
    )
    chrome('document.getElementById("workspacesCreateNewWorkspaceButton").click()')
    assert wait(lambda: len(ids()) == len(original) + 1)
    assert wait(lambda: chrome("return gBrowser.currentURI.spec") != url)
    chrome(
        'document.getElementById("workspacesToolbarButtonPanel")?.closest("panel")?.hidePopup()'
    )
    time.sleep(0.6)
    chrome('document.getElementById("workspaces-toolbar-button").click()')
    assert wait(
        lambda: chrome(
            'return document.getElementById("workspacesToolbarButtonPanel")?.closest("panel")?.state==="open"'
        )
    )
    chrome("document.getElementById(arguments[0]).click()", original[0])
    return wait(lambda: chrome("return gBrowser.currentURI.spec") == url)


os.environ["QA_STARTUP"] = "3"
base = url[:-5]


def js(script):
    return p.m.execute_script("return " + script)


def async_js(body):
    return p.m.execute_async_script(
        "const done=arguments[arguments.length-1]; (async()=>{"
        + body
        + "})().then(done,e=>done(String(e)))",
        script_timeout=12000,
    )


def visit(path):
    p.m.navigate(base + path)
    return wait(lambda: p.m.title == "QA /" + path)


def visited(path):
    return chrome(
        "const done=arguments[arguments.length-1];PlacesUtils.history.hasVisits(arguments[0]).then(done,()=>done(null))",
        base + path,
        async_=True,
    )


def private_round(write):
    m = p.m
    old = m.current_window_handle
    before = set(m.window_handles)
    chrome('document.getElementById("Tools:PrivateBrowsing").doCommand()')
    assert wait(lambda: set(m.window_handles) - before)
    m.switch_to_window(next(iter(set(m.window_handles) - before)))
    try:
        assert wait(
            lambda: (
                m.get_url() == "about:privatebrowsing"
                and chrome("return PrivateBrowsingUtils.isWindowPrivate(window)")
            )
        )
        assert visit("private-only")
        assert js(
            'localStorage.getItem("qa")===null && !document.cookie.includes("qa=")'
        )
        if write:
            js(
                '(()=>{localStorage.setItem("qa","private");document.cookie="qa=private; path=/"})()'
            )
            p.m.refresh()
            return js(
                'localStorage.qa==="private" && document.cookie.includes("qa=private")'
            )
        return True
    finally:
        m.close()
        m.switch_to_window(old)
        time.sleep(1)


def cancel():
    el("#slow").click()
    result = chrome(
        """
 const done=arguments[arguments.length-1];
 (async()=>{
 const {Downloads}=ChromeUtils.importESModule("resource://gre/modules/Downloads.sys.mjs");
 const list=await Downloads.getList(Downloads.ALL);
 for(let i=0;i<60;i++){
 const d=(await list.getAll()).find(x=>x.source.url.endsWith("/slow"));
 if(d && d.currentBytes>0 && !d.stopped){
 await d.cancel();await d.removePartialData();return d.stopped && d.canceled && !d.succeeded;
 }
 await new Promise(r=>setTimeout(r,100));
 }
 return false;
 })().then(done,e=>done(String(e)))""",
        async_=True,
    )
    print("cancel state", result)
    return result is True and wait(
        lambda: not list((profile / "Downloads").glob("cancel-qa.bin*"))
    )


def repeated():
    for i in range(2):
        el("#dl").click()
        assert wait(
            lambda: (
                len(list((profile / "Downloads").glob("floorp-smoke*.txt"))) == i + 1
                and all(
                    f.read_bytes() == b"Floorp QA 1240\n"
                    for f in (profile / "Downloads").glob("floorp-smoke*.txt")
                )
            )
        )
    return True


def tabs():
    m = p.m
    old = m.current_window_handle
    handles = []
    for i in range(10):
        h = m.open(type="tab", focus=True)["handle"]
        handles.append(h)
        m.switch_to_window(h)
        assert visit("stress" + str(i))
    for i in reversed(range(10)):
        m.switch_to_window(handles[i])
        assert m.title == "QA /stress" + str(i)
        m.close()
    m.switch_to_window(old)
    return m.get_url() == url and not set(handles).intersection(m.window_handles)


def ids():
    return chrome(
        'return [...document.querySelectorAll("#workspacesPopupContent [id^=workspace-]")].map(x=>x.id)'
    )


def switch(target, expected):
    chrome('document.getElementById("workspaces-toolbar-button").click()')
    assert wait(
        lambda: chrome(
            'return document.getElementById("workspacesToolbarButtonPanel")?.closest("panel")?.state==="open"'
        )
    )
    chrome("document.getElementById(arguments[0]).click()", target)
    assert wait(lambda: chrome("return gBrowser.currentURI.spec") == base + expected)
    return wait(
        lambda: (
            chrome("return gBrowser.selectedTab.linkedBrowser.contentTitle")
            == "QA /" + expected
        )
    )


def second():
    old = p.m.current_window_handle
    before = set(p.m.window_handles)
    assert workspace_switch()
    assert len(set(p.m.window_handles) - before) == 1
    new = next(iter(set(p.m.window_handles) - before))
    time.sleep(0.7)
    chrome('document.getElementById("workspaces-toolbar-button").click()')
    assert wait(
        lambda: chrome(
            'return document.getElementById("workspacesToolbarButtonPanel")?.closest("panel")?.state==="open"'
        )
    )
    chrome("document.getElementById(arguments[0]).click()", ids()[-1])
    assert wait(lambda: chrome("return gBrowser.currentURI.spec") != url)
    time.sleep(0.7)
    p.m.switch_to_window(new)
    assert visit("second-workspace")
    time.sleep(0.7)
    assert switch(ids()[0], "start")
    p.m.switch_to_window(old)
    return p.m.get_url() == url


def pin():
    m = p.m
    h = m.open(type="tab", focus=True)["handle"]
    m.switch_to_window(h)
    assert visit("pinned")
    chrome("gBrowser.pinTab(gBrowser.selectedTab)")
    assert chrome("return gBrowser.selectedTab.pinned")
    h = m.open(type="tab", focus=True)["handle"]
    m.switch_to_window(h)
    return visit("active")


def state():
    return chrome(
        "return Array.from(gBrowser.tabs,t=>[t.linkedBrowser.currentURI.spec,t.pinned,t.hidden])"
    )


def idb(write):
    return (
        async_js(
            """
 const o=indexedDB.open("qa",1);o.onupgradeneeded=()=>o.result.createObjectStore("pages");
 const db=await new Promise((resolve,reject)=>{o.onsuccess=()=>resolve(o.result);o.onerror=reject});
 const tx=db.transaction("pages","readwrite"),store=tx.objectStore("pages");
 """
            + ('store.put("日本語","mark");' if write else "")
            + """
 const req=store.get("mark");await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=reject});db.close();return req.result==="日本語";
 """
        )
        is True
    )


def normal():
    return js('localStorage.qa==="normal" && document.cookie.includes("qa=normal")')


def canvas():
    return js(
        """(()=>{let c=document.createElement("canvas").getContext("2d");c.fillStyle="#ff6600";c.fillRect(0,0,30,30);return c.getImageData(5,5,1,1).data.join(",")==="255,102,0,255"})()"""
    )


def edit():
    el("input").send_keys("日本語の編集123")
    el("button").click()
    return el("output").text == "日本語の編集123"


try:
    p.start(exe, profile)
    m = p.m
    assert m.session_capabilities["moz:buildID"] == "20261216170733"
    m.navigate(base + "redirect")
    test("redirect", lambda: m.get_url() == base + "landed" and m.title == "QA /landed")
    test("http404-recovery", lambda: visit("missing") and visit("start"))
    test("japanese-edit", edit)
    test("canvas-pixel", canvas)
    test(
        "http-fetch",
        lambda: (
            async_js(
                'const r=await fetch("/missing");return r.status===404 && (await r.text()).includes("日本語")'
            )
            is True
        ),
    )
    test(
        "web-worker",
        lambda: (
            async_js(
                """const w=new Worker(URL.createObjectURL(new Blob(['onmessage=e=>postMessage(e.data*2)'],{type:"text/javascript"})));const result=new Promise(resolve=>w.onmessage=e=>resolve(e.data));w.postMessage(21);const n=await result;w.terminate();return n===42"""
            )
            is True
        ),
    )
    test("indexeddb-write", lambda: idb(True))
    m.execute_script(
        'localStorage.qa="normal"; document.cookie="qa=normal; Max-Age=3600; path=/"'
    )
    assert normal()
    test("private-write-reload", lambda: private_round(True))
    test("private-after-close", lambda: private_round(False))
    test("private-normal-intact", normal)
    test(
        "private-history",
        lambda: visited("start") is True and visited("private-only") is False,
    )
    test("cancel-download", cancel)
    test("duplicate-download", repeated)
    test("ten-tabs", tabs)
    test("workspace-roundtrip", second)
    initial = ids()
    test("pin-and-new-tab", pin)
    time.sleep(2)
    print("before", state())
    p.stop()
    assert p.proc.returncode == 0
    p.start(exe, profile)
    m = p.m
    print("after", state())
    test(
        "active-tab-restored",
        lambda: wait(
            lambda: m.get_url() == base + "active" and m.title == "QA /active"
        ),
    )
    test(
        "pinned-restored",
        lambda: any(u == base + "pinned" and pin for u, pin, hidden in state()),
    )
    test("original-tab-restored", lambda: any(u == url for u, pin, hidden in state()))
    test(
        "workspace-ids-restored",
        lambda: len(initial) == 2 and set(ids()) == set(initial),
    )
    test("workspace-page-restored", lambda: switch(initial[-1], "second-workspace"))
    test("workspace-return-restored", lambda: switch(initial[0], "active"))
    assert visit("start")
    test("indexeddb-restart", lambda: idb(False))
    test(
        "private-history-restart",
        lambda: visited("private-only") is False and visited("active") is True,
    )
    test("normal-data-restart", normal)
finally:
    p.stop()
    server.shutdown()
    test(
        "clean-shutdown",
        lambda: p.proc.returncode == 0 and not list(profile.rglob("*.dmp")),
    )
assert len(out) == 26 and set(out.values()) == {"PASS"}, out
