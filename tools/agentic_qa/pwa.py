# SPDX-License-Identifier: MPL-2.0
"""Exercise only the cancellation path in the installed Floorp Settings UI."""
import hashlib
import json
import time


URL = "https://example.invalid/floorp-qa"
NAMES = ("QA Blue App", "QA Red App")
# Match buildSsbKey(start_url, userContextId). No native app or shortcut is
# installed. Disable launcher management before Floorp first sees the profile.
PREFS = {"floorp.browser.ssb.enabled": False, "intl.locale.requested": "en-US"}
STORE = json.dumps({
    f"{URL}:{i}": dict(id=f"qa-sample-{i}", name=name, short_name=name, start_url=URL,
                        scope=URL, userContextId=i,
                        icon="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E")
    for i, name in enumerate(NAMES)
}, sort_keys=True, separators=(",", ":")).encode()
STORE_DIGEST = hashlib.sha256(STORE).hexdigest()


class Mismatch(Exception):
    """A missing or unexpected visible state during normal Settings use."""


class ControlUnavailable(RuntimeError):
    """A fixed action label, without the browser's exception text."""


def check_store(path):
    if (path.parent.is_symlink() or path.is_symlink() or not path.is_file()
            or path.stat().st_size != len(STORE) or path.read_bytes() != STORE):
        raise Mismatch("pwa-store-changed")
    return STORE_DIGEST


def cancel(client, on_prompt):
    def see(expression):
        return client.script(f"return Boolean({expression})") is True

    def wait(label, expression):
        end = time.monotonic() + 15
        while time.monotonic() < end:
            if see(expression):
                return True
            time.sleep(0.15)
        raise Mismatch(label)

    def click(label, xpath):
        try:
            element = client.command("WebDriver:FindElement", {"using": "xpath", "value": xpath})["value"]
            client.command("WebDriver:ElementClick", {"id": element["element-6066-11e4-a52e-4f735466cecf"]})
        except RuntimeError:
            raise ControlUnavailable(label) from None

    if not see('!Services.prefs.getBoolPref("floorp.browser.ssb.enabled")'):
        raise Mismatch("unexpected-launcher-management")
    listed = """location.hash === '#/features/webapps' &&
        typeof window.NRGetInstalledApps === 'function' &&
        document.body.innerText.includes('QA Blue App') && document.body.innerText.includes('QA Red App') &&
        !document.querySelector('dialog[open], [role=dialog]')"""
    try:
        client.context("content")
        client.navigate("about:hub")
        # Settings keeps the links in a closed dialog on narrow windows.
        # Follow the rendered UI without resizing or jumping to the route.
        link = """document.querySelector('a[href="/features/webapps"]')"""
        visible = f"{link}?.getClientRects().length"
        wait("missing-web-apps-link", link)
        layout = "sidebar"
        if not see(visible):
            layout = "menu"
            wait("missing-settings-menu", f"""{link}?.closest('dialog:not([open])') &&
                document.querySelector('button[aria-label="Open navigation"][aria-expanded="false"]')
                    ?.getClientRects().length""")
            click("open-settings-menu", '//button[@aria-label="Open navigation" and @aria-expanded="false"]')
            wait("settings-menu-did-not-open", f"{link}?.closest('dialog[open]') && {visible}")
        click("open-web-apps", '//a[@href="/features/webapps"]')
        both = wait("missing-apps", listed)
        click("open-removal-prompt", '//p[normalize-space(.)="QA Blue App"]/ancestor::div'
              '[.//button[normalize-space(.)="Uninstall App"]][1]//button[normalize-space(.)="Uninstall App"]')
        # The dialog text is available while the opening animation is still
        # translucent. Capture the visible, settled prompt before cancelling.
        selected = wait("wrong-app", """(() => {
            const dialog = document.querySelector('[role=dialog]');
            return dialog?.checkVisibility({visibilityProperty:true, opacityProperty:true}) &&
                getComputedStyle(dialog).opacity === '1' && !dialog.getAnimations().some(a => a.playState === 'running') &&
                dialog.innerText.includes('QA Blue App') && !dialog.innerText.includes('QA Red App');
        })()""")
        width = client.script("return window.innerWidth;")
        if type(width) is not int or width <= 0:
            raise Mismatch("missing-viewport")
        on_prompt(layout, width)
        click("cancel-removal", '//*[@role="dialog"]//button[normalize-space(.)="Cancel"]')
        cancelled = wait("cancel-did-not-keep-apps", listed)
        client.navigate("about:robots#return")
        client.navigate("about:hub#/features/webapps")
        reloaded = wait("lost-apps-after-return", listed)
        client.script("""Array.from(document.querySelectorAll('p')).find(
            p => p.innerText === 'QA Blue App')?.scrollIntoView({block:'center',behavior:'instant'});""")
        return dict(apps_listed=both, app_selected=selected, removal_cancelled=cancelled, apps_reloaded=reloaded)
    finally:
        client.context("chrome")
