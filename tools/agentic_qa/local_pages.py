# SPDX-License-Identifier: MPL-2.0
"""Loopback pages for packaged Floorp checks and the upgrade exercise."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import secrets
import threading
from typing import NamedTuple


class Pages(NamedTuple):
    first: str
    last: str
    other: str
    visits: list[str]


def settings_home(pages):
    """An ordinary starter document distinct from any document under test."""
    return {
        "browser.startup.page": 1,
        "browser.startup.homepage": pages.first,
        "startup.homepage_welcome_url": "",
        "startup.homepage_welcome_url.additional": "",
    }


def settings_ready(client, pages, source_page="first"):
    # Fixed settings tests still require First. Generated address tests bind
    # the page just measured, without navigating away to manufacture readiness.
    if source_page == "blank":
        return client.script("""
            const b = window.wrappedJSObject.gBrowser.selectedBrowser;
            return ["about:blank", "about:newtab", "about:home"].includes(b.currentURI.spec) &&
                b.browsingContext?.currentWindowGlobal?.isCurrentGlobal === true &&
                b.webProgress.isLoadingDocument === false;
        """) is True
    if source_page not in ("first", "last"):
        return False
    url = pages.first if source_page == "first" else pages.last
    return client.script("""
        const b = window.wrappedJSObject.gBrowser.selectedBrowser;
        return b.currentURI.spec === arguments[0] && b.contentTitle === arguments[1] &&
            b.browsingContext?.currentWindowGlobal?.isCurrentGlobal === true &&
            b.webProgress.isLoadingDocument === false;
    """, url, source_page.title()) is True and url in pages.visits


@contextmanager
def serve():
    prefix = "/" + secrets.token_hex(12)
    paths = {prefix + "/" + name.lower(): name for name in ("First", "Last", "Other", "Closed", "Left", "Right", "One", "Two")}
    paths[prefix + "/address"] = "Address"
    visited = []

    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            title = paths.get(self.path)
            if not title:
                self.send_error(404)
                return
            visited.append(base + self.path)
            link = '<a href="last">Open next page</a>' if title == "First" else ""
            if title == "Address":
                link = '<textarea aria-label="Paste address"></textarea>'
            body = f'<!DOCTYPE html><title>{title}</title><h1>{title}</h1>{link}'.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Page) as server:
        base = f"http://127.0.0.1:{server.server_port}"
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield Pages(*(base + path for path in list(paths)[:3]), visited)
        finally:
            server.shutdown()
            worker.join()


def container_profile(pages, profile=None):
    """Mirror the H-26 history in a new, separate packaged-browser profile."""
    profile = profile or Path(tempfile.mkdtemp(prefix="floorp-history-"))
    folder = profile / "workspaces" / "backup"
    folder.mkdir(parents=True)
    (profile / "user.js").write_text(
        'user_pref("floorp.workspaces.enabled", false);\n'
        'user_pref("privacy.userContext.enabled", true);\n'
        'user_pref("privacy.userContext.ui.enabled", true);\n', encoding="utf-8")
    now = datetime.now(timezone.utc)
    entries = [dict(url=url, title=url) for url in ("about:blank", pages.first, pages.last)]
    tab = dict(url=pages.last, title="Last", pinned=False, isSelected=True,
               userContextId=1, lastShownWorkspaceId=None,
               state=dict(entries=entries, index=3, userContextId=1))
    data = json.dumps(dict(version=2, kind="manual", mode="tabs",
                           capturedAt=int(now.timestamp()*1000),
                           windows=[dict(isFocused=True, tabs=[tab])])).encode()
    # One final LZ4 sequence consisting entirely of literals.
    extra, tail = divmod(len(data) - 15, 255)
    blob = b"mozLz40\0" + len(data).to_bytes(4, "little") + b"\xf0" + b"\xff"*extra + bytes([tail]) + data
    path = folder / f"backup-{now:%Y%m%d-%H%M%S}-{secrets.token_hex(4)}.jsonlz4"
    path.write_bytes(blob)
    return profile, path, hashlib.sha256(blob).hexdigest()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--container-profile", action="store_true")
    args = parser.parse_args()
    with serve() as pages:
        if args.container_profile:
            profile, record, checksum = container_profile(pages)
            print(f"New disposable profile {profile}\nRecord {record.name}\nSHA-256 {checksum}")
        print(f"First   {pages.first}\nOther   {pages.other}\nReplace first with last, closed, left, right, one or two for additional pages.\nKeep running until the profile test ends. Use Ctrl+C to stop.",
              flush=True)
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            pass
