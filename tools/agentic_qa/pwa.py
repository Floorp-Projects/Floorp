# SPDX-License-Identifier: MPL-2.0
"""Automatic cancellation check and separate offline guest edit fixture."""
from datetime import datetime, timezone
import hashlib
import json

from settings_ui import ControlUnavailable, Mismatch, controls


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


def reset_fixture():
    """Give Red a distinct URL so resetting it to container zero cannot collide with Blue."""
    apps = json.loads(STORE)
    red = apps.pop(f"{URL}:1")
    red["scope"] = red["start_url"] = URL + "-red"
    apps[red["start_url"] + ":1"] = red
    return json.dumps(apps, sort_keys=True, separators=(",", ":"))


def edit_preferences():
    """Disposable offline VM only. Never apply to the automated cancellation profile."""
    assignments = {"pwa_container_support": dict(installId="floorp-qa", variantId="enabled",
                                                    assignedAt=datetime.now(timezone.utc).isoformat())}
    return {
        "floorp.browser.ssb.enabled": True,
        "floorp.experiments.participationPolicy": "default",
        "floorp.experiments.disabled": "[]",
        "floorp.experiments.assignments.v1": json.dumps(assignments),
        "intl.locale.requested": "en-US",
    }


def write_edit_fixture(profile, *, same_page=False):
    """Create only a new disposable profile, never modify an existing profile."""
    profile.mkdir(mode=0o700)
    (profile / "ssb").mkdir()
    with (profile / "ssb" / "ssb.json").open("x", encoding="utf-8") as store:
        store.write(STORE.decode() if same_page else reset_fixture())
    with (profile / "user.js").open("x", encoding="utf-8") as prefs:
        for key, value in edit_preferences().items():
            print(f"user_pref({json.dumps(key)}, {json.dumps(value)});", file=prefs)


def check_store(path):
    if (path.parent.is_symlink() or path.is_symlink() or not path.is_file()
            or path.stat().st_size != len(STORE) or path.read_bytes() != STORE):
        raise Mismatch("pwa-store-changed")
    return STORE_DIGEST


def cancel(client, on_prompt):
    see, wait, click, open_page = controls(client)
    if not see('!Services.prefs.getBoolPref("floorp.browser.ssb.enabled")'):
        raise Mismatch("unexpected-launcher-management")
    listed = """location.hash === '#/features/webapps' &&
        typeof window.NRGetInstalledApps === 'function' &&
        ['QA Blue App', 'QA Red App'].every(name =>
            Array.from(document.querySelectorAll('p')).filter(p => p.innerText.trim() === name &&
                p.checkVisibility({visibilityProperty:true, opacityProperty:true}) &&
                p.getBoundingClientRect().width > 0 && p.getBoundingClientRect().height > 0).length === 1) &&
        !document.querySelector('dialog[open], [role=dialog]')"""
    try:
        client.context("content")
        layout = open_page("webapps")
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
