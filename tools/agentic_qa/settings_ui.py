# SPDX-License-Identifier: MPL-2.0
"""Fixed Settings controls used by the local product checks."""
import time


class Mismatch(Exception):
    """A missing or unexpected visible state during normal Settings use."""


class ControlUnavailable(RuntimeError):
    """A fixed action label, without the browser's exception text."""


def controls(client):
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

    def open_page(page):
        label = {"webapps": "web-apps", "backup": "backup"}[page]
        client.navigate("about:hub")
        # Settings keeps the links in a closed dialog on narrow windows.
        # Follow the rendered UI without resizing or jumping to the route.
        link = f"""document.querySelector('a[href="/features/{page}"]')"""
        visible = f"{link}?.getClientRects().length"
        wait("missing-" + label + "-link", link)
        layout = "sidebar"
        if not see(visible):
            layout = "menu"
            wait("missing-settings-menu", f"""{link}?.closest('dialog:not([open])') &&
                document.querySelector('button[aria-label="Open navigation"][aria-expanded="false"]')
                    ?.getClientRects().length""")
            click("open-settings-menu", '//button[@aria-label="Open navigation" and @aria-expanded="false"]')
            wait("settings-menu-did-not-open", f"{link}?.closest('dialog[open]') && {visible}")
        click("open-" + label, f'//a[@href="/features/{page}"]')
        return layout

    return see, wait, click, open_page
