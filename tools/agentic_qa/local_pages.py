# SPDX-License-Identifier: MPL-2.0
"""Loopback pages for packaged Floorp checks and the manual upgrade exercise."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import secrets
import threading
from typing import NamedTuple


class Pages(NamedTuple):
    first: str
    last: str
    other: str
    visits: list[str]


@contextmanager
def serve():
    prefix = "/" + secrets.token_hex(12)
    paths = {prefix + "/" + name.lower(): name for name in ("First", "Last", "Other", "Closed", "Left", "Right", "One", "Two")}
    visited = []

    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            title = paths.get(self.path)
            if not title:
                self.send_error(404)
                return
            visited.append(base + self.path)
            link = '<a href="last">Open next page</a>' if title == "First" else ""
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


if __name__ == "__main__":
    with serve() as pages:
        print(f"First   {pages.first}\nOther   {pages.other}\nReplace first with last, closed, left, right, one or two for additional pages.\nKeep running until the profile test ends. Use Ctrl+C to stop.",
              flush=True)
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            pass
