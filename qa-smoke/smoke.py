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
        self.send_response(200)
        if self.path == "/file":
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header(
                "Content-Disposition", 'attachment; filename="floorp-smoke.txt"'
            )
            body = b"Floorp QA 1240\n"
        else:
            self.send_header("Content-Type", "text/html; charset=utf-8")
            body = f"""<title>QA {self.path}</title><h1>日本語の表示</h1><input id="form"><button onclick="document.querySelector('output').textContent=document.querySelector('input').value">OK</button><output></output><a id="go" href="/next">Next</a><a id="dl" href="/file">File</a>""".encode()
        self.end_headers()
        self.wfile.write(body)


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = "http://127.0.0.1:%s/start" % server.server_port
name = "result"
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
        traceback.print_exc(limit=1)
    print(key, out[key], flush=True)
    Path(name + ".json").write_text(json.dumps(out, indent=2))


def chrome(code, *args, async_=False):
    with p.m.using_context("chrome"):
        return (p.m.execute_async_script if async_ else p.m.execute_script)(
            code, script_args=args, script_timeout=10000
        )


def el(selector):
    return p.m.find_element("css selector", selector)


def form():
    el("input").send_keys("Floorp 1240")
    el("button").click()
    return el("output").text == "Floorp 1240" and el("h1").text == "日本語の表示"


def nav():
    el("#go").click()
    assert wait(lambda: p.m.title == "QA /next")
    p.m.go_back()
    assert wait(lambda: p.m.get_url() == url)
    p.m.go_forward()
    assert wait(lambda: p.m.title == "QA /next")
    p.m.refresh()
    return p.m.title == "QA /next"


def tab():
    m = p.m
    old = m.current_window_handle
    h = m.open(type="tab", focus=True)["handle"]
    m.switch_to_window(h)
    m.navigate(url + "2")
    assert m.title == "QA /start2"
    m.switch_to_window(old)
    assert m.get_url() == url
    m.switch_to_window(h)
    m.close()
    m.switch_to_window(old)
    return h not in m.window_handles and m.title == "QA /start"


def bookmark(add):
    op = (
        'insert({parentGuid:PlacesUtils.bookmarks.toolbarGuid,url:arguments[0],title:"Floorp QA"})'
        if add
        else "fetch({url:arguments[0]})"
    )
    return chrome(
        "const done=arguments[arguments.length-1];PlacesUtils.bookmarks."
        + op
        + '.then(x=>done(x?.title==="Floorp QA"),e=>done(false))',
        url,
        async_=True,
    )


def hist():
    return chrome(
        "const done=arguments[arguments.length-1];PlacesUtils.history.hasVisits(arguments[0]).then(done,()=>done(false))",
        url,
        async_=True,
    )


def private():
    m = p.m
    old = m.current_window_handle
    before = set(m.window_handles)
    chrome('document.getElementById("Tools:PrivateBrowsing").doCommand()')
    assert wait(lambda: set(m.window_handles) - before)
    h = next(iter(set(m.window_handles) - before))
    m.switch_to_window(h)
    try:
        assert wait(
            lambda: (
                m.get_url() == "about:privatebrowsing"
                and chrome("return PrivateBrowsingUtils.isWindowPrivate(window)")
            )
        )
        m.navigate(url)
        assert wait(lambda: m.title == "QA /start")
        return m.execute_script(
            'return !document.cookie.includes("smoke=normal") && location.pathname==="/start"'
        ) and chrome("return PrivateBrowsingUtils.isWindowPrivate(window)")
    finally:
        m.close()
        m.switch_to_window(old)


def sidebar():
    chrome('SidebarController.show("viewBookmarksSidebar")')
    assert wait(
        lambda: chrome(
            'return SidebarController.isOpen && SidebarController.currentID==="viewBookmarksSidebar"'
        )
    )
    chrome("SidebarController.hide()")
    return wait(lambda: chrome("return !SidebarController.isOpen"))


def workspace():
    chrome('document.getElementById("workspaces-toolbar-button").click()')
    res = wait(
        lambda: chrome(
            'return document.getElementById("workspacesToolbarButtonPanel")?.closest("panel")?.state==="open"'
        ),
        3,
    )
    chrome(
        'document.getElementById("workspacesToolbarButtonPanel")?.closest("panel")?.hidePopup()'
    )
    return res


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


def restore():
    m = p.m
    old = m.current_window_handle
    h = m.open(type="tab", focus=True)["handle"]
    m.switch_to_window(h)
    m.navigate(url + "undo")
    assert m.title == "QA /startundo"
    m.close()
    m.switch_to_window(old)
    before = set(m.window_handles)
    chrome("document.getElementById('History:UndoCloseTab').doCommand()")
    assert wait(lambda: set(m.window_handles) - before)
    m.switch_to_window(next(iter(set(m.window_handles) - before)))
    assert wait(lambda: m.get_url() == url + "undo" and m.title == "QA /startundo")
    m.close()
    m.switch_to_window(old)
    return m.get_url() == url


def settings():
    p.m.navigate("about:preferences")
    print("settings", p.m.title, p.m.get_url())
    return wait(
        lambda: len(p.m.execute_script('return document.body?.innerText||""')) > 30
    )


def download():
    el("#dl").click()
    f = profile / "Downloads/floorp-smoke.txt"
    return wait(lambda: f.exists() and f.read_bytes() == b"Floorp QA 1240\n")


try:
    p.start(exe, profile)
    m = p.m
    test(
        "startup",
        lambda: (
            m.session_capabilities["browserVersion"] == "162.0.1"
            and m.session_capabilities["moz:buildID"] == "20261216170733"
        ),
    )
    m.navigate(url)
    test("render-form-js", form)
    test("navigation", nav)
    m.navigate(url)
    test("tabs", tab)
    test("undo-closed-tab", restore)
    test("bookmark", lambda: bookmark(True))
    test("history", hist)
    m.execute_script(
        'document.cookie="smoke=normal; path=/";localStorage.setItem("qa","normal")'
    )
    test(
        "cookie",
        lambda: m.execute_script('return document.cookie.includes("smoke=normal")'),
    )
    test("private-isolation", private)
    test("download", download)
    test("sidebar", sidebar)
    test("workspace-panel", workspace)
    test("workspace-create-switch", workspace_switch)
    test("settings", settings)
    p.stop()
    test("clean-quit", lambda: p.proc.returncode == 0)
    p.start(exe, profile)
    p.m.navigate(url)
    test("bookmark-after-restart", lambda: bookmark(False))
    test("history-after-restart", hist)
    test(
        "storage-after-restart",
        lambda: p.m.execute_script('return localStorage.getItem("qa")==="normal"'),
    )
finally:
    p.stop()
    server.shutdown()
    test(
        "no-crash", lambda: p.proc.returncode == 0 and not list(profile.rglob("*.dmp"))
    )
assert len(out) == 19 and all(v == "PASS" for v in out.values()), out
