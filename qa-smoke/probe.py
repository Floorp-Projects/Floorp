import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

from marionette_driver.marionette import Marionette

root = Path.cwd()


def start(exe, profile):
    global proc, m
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    prefs = {
        "marionette.port": port,
        "browser.shell.checkDefaultBrowser": False,
        "browser.startup.homepage": "about:blank",
        "browser.startup.page": int(os.getenv("QA_STARTUP", "0")),
        "browser.download.dir": str(profile / "Downloads"),
        "browser.download.folderList": 2,
        "browser.download.useDownloadDir": True,
        "browser.helperApps.neverAsk.saveToDisk": "application/octet-stream",
        "browser.sessionstore.resume_from_crash": False,
        "datareporting.policy.dataSubmissionEnabled": False,
    }
    (profile / "user.js").write_text(
        "".join(
            "user_pref(%s, %s);\n" % (json.dumps(k), json.dumps(v))
            for k, v in prefs.items()
        )
    )
    proc = subprocess.Popen(
        [
            str(exe),
            *(["-wait-for-browser"] if sys.platform == "win32" else []),
            "-headless",
            "-no-remote",
            "-profile",
            str(profile),
            "--marionette",
            "--remote-allow-system-access",
            *([] if os.getenv("QA_STARTUP") else ["about:blank"]),
        ],
        env={
            **os.environ,
            "HOME": str(profile.parent),
            "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1",
            "MOZ_HEADLESS": "1",
            "MOZ_HEADLESS_WIDTH": "1366",
            "MOZ_HEADLESS_HEIGHT": "900",
        },
        stdout=open(profile / "out.log", "a"),
        stderr=subprocess.STDOUT,
    )
    m = Marionette(port=port, startup_timeout=35, socket_timeout=35)
    m.start_session(timeout=35)
    time.sleep(3)
    print(
        "capabilities",
        m.session_capabilities.get("browserVersion"),
        m.session_capabilities.get("moz:buildID"),
        flush=True,
    )


def stop():
    try:
        m._send_message("Marionette:Quit", {"flags": ["eForceQuit"]})
    except Exception as e:
        print("quit", str(e)[:100])
    try:
        proc.wait(timeout=8)
    except:
        proc.terminate()
        proc.wait(timeout=8)
    print("exit", proc.returncode)
