# SPDX-License-Identifier: MPL-2.0
"""Context-menu customization browser scenarios."""

import json
import time

from settings_ui import ControlUnavailable, Mismatch


EXPERIMENT_ID = "context_menu_customization"
MANIFEST_URL = (
    "data:application/json,%7B%22experiments%22%3A%5B%7B%22id%22%3A%22context_menu_customization%22%2C%22name%22%3A%22Context%20Menu%20Customization%22%2C%22description%22%3A%22Enables%20context-menu%20customization%20QA%22%2C%22salt%22%3A%22context-menu-qa-v1%22%2C%22rollout%22%3A0%2C%22variants%22%3A%5B%7B%22id%22%3A%22enabled%22%2C%22weight%22%3A100%7D%5D%7D%5D%7D"
)
CONFIG_PREF = "floorp.contextMenu.config"
ENABLED_PREF = "floorp.contextMenu.enabled"
COPY_KEY = "content.selection.copy"
VIEW_SOURCE_KEY = "firefox.context-viewsource"
COPY_ELEMENT = "context-copy"
VIEW_SOURCE_ELEMENT = "context-viewsource"


def _require(condition, label):
    if not condition:
        raise Mismatch(label)


def _wait(label, predicate, timeout=10, interval=0.1):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            if predicate():
                return
        except (RuntimeError, TimeoutError):
            pass
        time.sleep(interval)
    raise Mismatch(label)


def _prepare(ctx):
    ctx.prefs.update({
        "intl.locale.requested": "en-US",
        "floorp.experiments.manifestUrl": MANIFEST_URL,
        "floorp.experiments.participationPolicy": "default",
    })


def _experiment_state(client):
    client.context("chrome")
    return client.script("""
        const {Experiments} = ChromeUtils.importESModule(
            "resource://noraneko/modules/experiments/Experiments.sys.mjs");
        const experiment = Experiments.getAllExperiments().find(entry => entry.id === arguments[0]);
        return experiment ? {
            status: experiment.enrollmentStatus,
            active: experiment.isActive === true,
            ready: experiment.isReady === true,
            variant: experiment.currentVariantId,
            initializing: Experiments.initializing,
            manifest: Experiments.manifestAvailable,
        } : null;
    """, EXPERIMENT_ID)


def _wait_experiment(client, status, variant):
    def ready():
        state = _experiment_state(client)
        return (state and state["manifest"] and not state["initializing"]
                and state["status"] == status and state["variant"] == variant
                and state["active"] and state["ready"])
    _wait("experiment-state-" + status, ready, 15)
    return _experiment_state(client)


def _navigate_settings(client, route):
    client.context("content")
    client.navigate("about:hub#" + route)
    _wait("settings-document", lambda: client.script(
        "return document.readyState === 'complete' && document.body && document.body.innerText.length > 0"
    ), 15)


def _xpath_literal(text):
    if "'" not in text:
        return "'" + text + "'"
    if '"' not in text:
        return '"' + text + '"'
    return "concat(" + ", '\'', ".join("'" + part + "'" for part in text.split("'")) + ")"


def _webdriver_click(client, using, value, label):
    try:
        element = client.command("WebDriver:FindElement", {"using": using, "value": value})["value"]
        client.command("WebDriver:ElementClick", {
            "id": element["element-6066-11e4-a52e-4f735466cecf"],
        })
    except RuntimeError:
        raise ControlUnavailable(label) from None


def _click_exact_button(client, text, *, dialog=False):
    result = client.script("""
        const [label, inDialog] = arguments;
        const root = inDialog ? document.querySelector('[role="alertdialog"]') : document;
        if (!root) return {count: -1};
        const normalize = value => value.replace(/\\s+/g, " ").trim();
        return {
            count: Array.from(root.querySelectorAll("button")).filter(button =>
                normalize(button.innerText || button.textContent || "") === label &&
                !button.disabled && button.getClientRects().length > 0).length,
        };
    """, text, dialog)
    slug = text.lower().replace(" ", "-")
    _require(result.get("count") == 1, "missing-button-" + slug)
    xpath = "//button[normalize-space()=" + _xpath_literal(text) + "]"
    if dialog:
        xpath = "//*[@role='alertdialog']" + xpath
    _webdriver_click(client, "xpath", xpath, "click-" + slug)


def _click_selector(client, selector, label):
    _webdriver_click(client, "css selector", selector, label)


def _type_selector(client, selector, text, label):
    try:
        element = client.command("WebDriver:FindElement", {"using": "css selector", "value": selector})["value"]
        element_id = element["element-6066-11e4-a52e-4f735466cecf"]
        client.command("WebDriver:ElementClick", {"id": element_id})
        client.command("WebDriver:ElementClear", {"id": element_id})
        client.command("WebDriver:ElementSendKeys", {"id": element_id, "text": text})
    except RuntimeError:
        raise ControlUnavailable(label) from None


def _settings_navigation_visible(client):
    client.context("content")
    mobile = client.script('return matchMedia("(max-width: 1100px)").matches') is True
    if mobile:
        _click_selector(client, 'button[aria-label="Open navigation"]', "open-settings-navigation")
        _wait("settings-navigation-dialog", lambda: client.script(
            "return Boolean(document.querySelector('dialog[open] nav'))"), 5)
    try:
        return client.script("""
            return Array.from(document.querySelectorAll('a[href="/features/context-menu"]'))
                .some(link => !link.closest("#settings-content") && link.getClientRects().length > 0);
        """) is True
    finally:
        if mobile:
            _click_selector(client, 'dialog[open] button[aria-label="Close navigation"]',
                            "close-settings-navigation")
            _wait("settings-navigation-dialog-open", lambda: not client.script(
                "return Boolean(document.querySelector('dialog[open]'))"), 5)


def _settings_search_link_visible(client):
    return client.script("""
        return Array.from(document.querySelectorAll(
            '#settings-content a[href="/features/context-menu"]'))
            .some(link => link.getClientRects().length > 0);
    """) is True


def _settings_search_exposure(client, expected):
    client.context("content")
    _type_selector(client, "#settings-search-input", "context", "type-settings-search")
    _wait("settings-search-navigation", lambda: client.script("""
        return location.hash.startsWith('#/search') && location.hash.includes('q=context') &&
            document.getElementById('settings-search-input')?.value === 'context' &&
            document.body.innerText.includes('Search results for "context"');
    """), 10)
    if expected:
        _wait("missing-context-search-result", lambda: _settings_search_link_visible(client), 10)
        return True
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        if _settings_search_link_visible(client):
            return True
        time.sleep(0.1)
    return False


def _experiment_row(client):
    return client.script("""
        const heading = Array.from(document.querySelectorAll("h3")).find(node =>
            (node.textContent || "").trim() === "Context Menu Customization");
        const row = heading?.closest("div.rounded-lg");
        if (!row) return null;
        const normalize = value => value.replace(/\\s+/g, " ").trim();
        const buttons = Array.from(row.querySelectorAll("button")).map(button =>
            normalize(button.innerText || button.textContent || ""));
        const status = Array.from(row.querySelectorAll("span")).map(node =>
            normalize(node.textContent || "")).find(text =>
            ["Not in rollout", "Enrolled", "Control", "Disabled"].includes(text));
        return {
            status: status || "",
            enroll: buttons.includes("Enroll"),
            remove: buttons.includes("Remove Override"),
        };
    """)


def _set_force_enrollment(client, enrolled):
    expected_status = "force_enrolled" if enrolled else "not_in_rollout"
    expected_variant = "enabled" if enrolled else None
    action = "Enroll" if enrolled else "Remove Override"
    initial_status = "Not in rollout" if enrolled else "Enrolled"

    _navigate_settings(client, "/about/updates")
    _wait("missing-experiment-row", lambda: _experiment_row(client) is not None, 15)
    row = _experiment_row(client)
    _require(row["status"] == initial_status, "wrong-initial-enrollment-status")
    _require(row["enroll" if enrolled else "remove"], "missing-enrollment-action")
    _click_exact_button(client, action)
    _wait("missing-enrollment-modal", lambda: client.script(
        "return Boolean(document.querySelector('[role=\\\"alertdialog\\\"]'))"), 5)
    _click_exact_button(client, action, dialog=True)
    state = _wait_experiment(client, expected_status, expected_variant)
    _require(state["status"] == expected_status, "enrollment-not-applied")
    client.context("content")
    expected_text = "Enrolled" if enrolled else "Not in rollout"
    expected_action = "remove" if enrolled else "enroll"

    def row_updated():
        current = _experiment_row(client)
        return (current is not None and current["status"] == expected_text
                and current[expected_action])
    _wait("enrollment-row-not-updated", row_updated, 10)
    return state


def _context_settings_state(client, check_exposure=False):
    _navigate_settings(client, "/features/context-menu")

    def settled():
        return client.script("""
            const text = document.body.innerText;
            return location.hash === "#/overview/home" ||
                (location.hash === "#/features/context-menu" && text.includes("Menu and context"));
        """)
    _wait("context-settings-state", settled, 15)
    visible = client.script("""
        return location.hash === "#/features/context-menu" &&
            document.body.innerText.includes("Menu and context");
    """)
    _require(visible is True or client.script("return location.hash") == "#/overview/home",
             "ambiguous-context-settings-state")
    if check_exposure:
        navigation_visible = _settings_navigation_visible(client)
        search_visible = _settings_search_exposure(client, visible)
        _require(navigation_visible is visible, "context-navigation-exposure-mismatch")
        _require(search_visible is visible, "context-search-exposure-mismatch")
    return visible is True


def _enable_customization(client):
    _require(_context_settings_state(client), "context-settings-not-visible")
    state = client.script("""
        const input = document.querySelector('input[role="switch"][aria-label="Use customized context menus"]');
        if (!input) return {found: false};
        return {found: true, checked: input.checked, disabled: input.disabled};
    """)
    _require(state.get("found") is True and not state.get("disabled"), "missing-enable-switch")
    if state.get("checked") is not True:
        _click_selector(client, 'input[role="switch"][aria-label="Use customized context menus"]',
                        "click-enable-switch")

    def enabled():
        client.context("chrome")
        return client.script("return Services.prefs.getBoolPref(arguments[0], false)", ENABLED_PREF)
    _wait("context-customization-not-enabled", enabled, 10)
    client.context("content")
    return True


def _select_surface_and_profile(client, profile):
    selected = client.script("""
        const select = Array.from(document.querySelectorAll("select")).find(candidate =>
            Array.from(candidate.options).some(option => option.value === "browser.content"));
        if (!select) return {found: false};
        if (select.value !== "browser.content") {
            select.value = "browser.content";
            select.dispatchEvent(new Event("change", {bubbles: true}));
        }
        return {found: true, value: select.value};
    """)
    _require(selected.get("found") is True, "missing-web-page-surface")
    _wait("surface-not-selected", lambda: client.script("""
        const select = Array.from(document.querySelectorAll("select")).find(candidate =>
            Array.from(candidate.options).some(option => option.value === "browser.content"));
        return select?.value === "browser.content";
    """), 5)
    _click_exact_button(client, profile)
    _wait("profile-not-selected", lambda: client.script("""
        const normalize = value => value.replace(/\\s+/g, " ").trim();
        return Array.from(document.querySelectorAll("button")).some(button =>
            normalize(button.innerText || button.textContent || "") === arguments[0] &&
            button.getAttribute("aria-pressed") === "true");
    """, profile), 5)


def _profile_independent_saved(value, profile):
    try:
        config = json.loads(value or "{}")
    except json.JSONDecodeError:
        return False
    return (config.get("surfaces", {}).get("browser.content", {})
            .get("profiles", {}).get(profile, {}).get("independent") is True)


def _independent_switch_state(client):
    return client.script("""
        const input = document.querySelector(
            'input[role="switch"][aria-label="Use an independent layout for this context"]');
        if (!input) return {found: false};
        return {found: true, checked: input.checked, disabled: input.disabled};
    """)


def _ensure_profile_independent(client, profile):
    key = profile.lower()
    _wait("missing-independent-switch-" + key,
          lambda: _independent_switch_state(client).get("found") is True, 5)
    state = _independent_switch_state(client)
    _require(state.get("found") is True and not state.get("disabled"),
             "missing-independent-switch-" + key)
    if state.get("checked") is not True:
        _click_selector(client,
                        'input[role="switch"][aria-label="Use an independent layout for this context"]',
                        "click-independent-switch-" + key)
    _wait("independent-profile-not-saved-" + key,
          lambda: _profile_independent_saved(_config_text(client), key), 10)
    client.context("content")


def _row_state(client, key, label):
    return client.script("""
        const [expectedKey, expectedLabel] = arguments;
        const rows = Array.from(document.querySelectorAll(
            "[data-context-menu-sortable-row], [data-context-menu-plain-row]"));
        const row = rows.find(candidate =>
            (candidate.querySelector("span.font-medium")?.textContent || "").trim() === expectedLabel);
        const rowKey = row?.getAttribute("data-context-menu-sortable-row") ||
            row?.getAttribute("data-context-menu-plain-row");
        const input = row?.querySelector('input[role="switch"]');
        return row && input ? {
            found: rowKey === expectedKey,
            key: rowKey,
            checked: input.checked,
            disabled: input.disabled,
            label: expectedLabel,
        } : {found: false};
    """, key, label)


def _config_text(client):
    client.context("chrome")
    return client.script(
        "return Services.prefs.getStringPref(arguments[0], '')", CONFIG_PREF)


def _hidden_in_config(value, key, profile=None):
    try:
        config = json.loads(value or "{}")
    except json.JSONDecodeError:
        return False

    if profile is not None:
        containers = (config.get("surfaces", {}).get("browser.content", {})
                      .get("profiles", {}).get(profile, {}).get("containers", {}))
        hidden = containers.get("root", {}).get("hidden", [])
        return isinstance(hidden, list) and key in hidden

    def walk(node):
        if isinstance(node, dict):
            hidden = node.get("hidden")
            if isinstance(hidden, list) and key in hidden:
                return True
            return any(walk(child) for child in node.values())
        if isinstance(node, list):
            return any(walk(child) for child in node)
        return False

    return walk(config)


def _wait_hidden_pref(client, key, profile):
    _wait("hidden-row-not-saved-" + key,
          lambda: _hidden_in_config(_config_text(client), key, profile), 10)
    client.context("content")


def _hide_editor_row(client, key, label, profile):
    state = _row_state(client, key, label)
    if not state.get("found"):
        for refresh_label in ("Refresh list", "Retry"):
            try:
                _click_exact_button(client, refresh_label)
                break
            except Mismatch:
                pass
        _wait("missing-editor-row-" + key, lambda: _row_state(client, key, label).get("found") is True, 10)
        state = _row_state(client, key, label)
    _require(state.get("found") is True, "missing-editor-row-" + key)
    _require(state.get("label") == label, "wrong-editor-row-label-" + key)
    _require(not state.get("disabled"), "disabled-editor-row-" + key)
    if state.get("checked") is True:
        selector = (f'[data-context-menu-sortable-row="{key}"] input[role="switch"],'
                    f'[data-context-menu-plain-row="{key}"] input[role="switch"]')
        _click_selector(client, selector, "click-row-switch-" + key)
    _wait_hidden_pref(client, key, profile)
    _wait("editor-row-still-visible-" + key,
          lambda: _row_state(client, key, label).get("checked") is False, 5)


def _configure_rows(client, rows):
    _require(_context_settings_state(client), "context-editor-unavailable")
    _enable_customization(client)
    for profile, key, label in rows:
        _select_surface_and_profile(client, profile)
        profile_key = profile.lower()
        _ensure_profile_independent(client, profile_key)
        _hide_editor_row(client, key, label, profile_key)


def _navigate_first(client, url):
    client.context("content")
    client.navigate(url)
    _wait("missing-first-page", lambda: client.script("""
        return location.href === arguments[0] && document.readyState === "complete" &&
            document.title === "First" && document.querySelector("h1")?.textContent === "First";
    """, url), 10)


def _menu_state(client, element_id):
    client.context("chrome")
    return client.script("""
        const popup = document.getElementById("contentAreaContextMenu");
        const element = document.getElementById(arguments[0]);
        const selected = window.gContextMenu?.isContentSelected === true;
        const style = element ? element.ownerDocument.defaultView?.getComputedStyle(element) : null;
        const popupRect = popup?.getOuterScreenRect?.();
        const visible = Boolean(element) &&
            element.hidden !== true && element.collapsed !== true &&
            style?.display !== "none" && style?.visibility !== "hidden" &&
            style?.visibility !== "collapse" && element.getClientRects().length > 0;
        return {
            state: popup?.state || "closed",
            popupVisible: popup?.state === "open" && Boolean(popupRect) &&
                popupRect.width > 0 && popupRect.height > 0,
            selected,
            exists: Boolean(element),
            visible,
            nativeHidden: !element || element.hidden === true || element.collapsed === true,
            overlayHidden: element?.hasAttribute("data-floorp-context-hidden") === true,
        };
    """, element_id)


def _perform_pointer(client, x, y):
    client.context("content")
    client.command("WebDriver:PerformActions", {"actions": [{
        "type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"},
        "actions": [
            {"type": "pointerMove", "duration": 0, "origin": "viewport", "x": x, "y": y},
            {"type": "pointerDown", "button": 2},
            {"type": "pointerUp", "button": 2},
        ],
    }]})


def _dismiss_menu(client):
    client.context("chrome")
    client.command("WebDriver:PerformActions", {"actions": [{
        "type": "key", "id": "keyboard",
        "actions": [
            {"type": "keyDown", "value": "\ue00c"},
            {"type": "keyUp", "value": "\ue00c"},
        ],
    }]})
    _wait("menu-not-dismissed", lambda: _menu_state(client, COPY_ELEMENT)["state"] == "closed", 2)


def _prepare_menu_target(client, selection):
    client.context("content")
    return client.script("""
        const selectionMode = arguments[0];
        const selection = getSelection();
        selection.removeAllRanges();
        if (selectionMode) {
            const heading = document.querySelector("h1");
            if (!heading) return null;
            const range = document.createRange();
            range.selectNodeContents(heading);
            selection.addRange(range);
            const rect = range.getBoundingClientRect();
            return [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)];
        }
        return [Math.max(20, innerWidth - 30), Math.max(20, innerHeight - 30)];
    """, selection)


def _measure_menu(client, *, selection, element_id, expect_hidden):
    point = _prepare_menu_target(client, selection)
    _require(isinstance(point, list) and len(point) == 2, "missing-menu-target")
    started = time.monotonic()
    _perform_pointer(client, point[0], point[1])
    deadline = started + 2.0
    matched = None
    while time.monotonic() < deadline:
        state = _menu_state(client, element_id)
        if state["state"] == "open" and state["exists"] and state["popupVisible"]:
            actual_hidden = not state["visible"]
            if actual_hidden == expect_hidden:
                matched = state
                break
        time.sleep(0.05)
    _require(matched is not None, "menu-observation-timeout")
    elapsed = time.monotonic() - started
    _require(elapsed <= 2.0, "menu-open-too-slow")
    _require(matched["selected"] is selection, "wrong-menu-profile")
    _dismiss_menu(client)
    return {"elapsed": elapsed, "state": matched}


def _expect_hidden_saved(client, key, profile):
    _require(_hidden_in_config(_config_text(client), key, profile), "saved-layout-missing-" + key)
    client.context("content")


def _hidden_row_stability(ctx):
    stages = {}
    with ctx.launch() as client:
        enrollment = _set_force_enrollment(client, True)
        _require(enrollment["status"] == "force_enrolled", "not-force-enrolled")
        settings_visible = _context_settings_state(client, True)
        enabled = _enable_customization(client)
        _require(settings_visible and enabled, "settings-not-ready")
        stages["settings_ready"] = ["force-enrolled", "settings-visible", "enabled"]

        _configure_rows(client, [
            ("Selection", COPY_KEY, "Copy"),
            ("Page", VIEW_SOURCE_KEY, "View Page Source"),
        ])

        _navigate_first(client, ctx.pages.first)
        first = _measure_menu(client, selection=True, element_id=COPY_ELEMENT,
                              expect_hidden=True)
        repeats = [
            _measure_menu(client, selection=True, element_id=COPY_ELEMENT,
                          expect_hidden=True)
            for _ in range(3)
        ]
        _require(first["elapsed"] <= 2.0 and all(row["elapsed"] <= 2.0 for row in repeats),
                 "selection-repeat-degraded")
        stages["selection_open"] = ["shown", "copy-hidden", "responsive"]
        stages["selection_repeat"] = ["copy-hidden", "responsive", "stable"]
        page = _measure_menu(client, selection=False, element_id=VIEW_SOURCE_ELEMENT,
                             expect_hidden=True)
        _require(page["elapsed"] <= 2.0, "page-menu-unresponsive")
        stages["page_open"] = ["shown", "viewsource-hidden", "responsive"]

    with ctx.launch() as client:
        _navigate_first(client, ctx.pages.first)
        selection = _measure_menu(client, selection=True, element_id=COPY_ELEMENT,
                                  expect_hidden=True)
        _require(selection["elapsed"] <= 2.0, "restarted-selection-unresponsive")
        stages["restarted_selection"] = ["copy-hidden", "responsive"]
        page = _measure_menu(client, selection=False, element_id=VIEW_SOURCE_ELEMENT,
                             expect_hidden=True)
        _require(page["elapsed"] <= 2.0, "restarted-page-unresponsive")
        stages["restarted_page"] = ["viewsource-hidden", "responsive"]
        ctx.capture("contact")
    return dict(stages=stages)


def _enrollment_gate(ctx):
    stages = {}
    with ctx.launch() as client:
        initial_state = _wait_experiment(client, "not_in_rollout", None)
        _require(initial_state["status"] == "not_in_rollout", "initially-enrolled")
        settings_hidden = not _context_settings_state(client, True)
        _navigate_first(client, ctx.pages.first)
        initial_menu = _measure_menu(client, selection=True, element_id=COPY_ELEMENT,
                                     expect_hidden=False)
        _require(settings_hidden and initial_menu["elapsed"] <= 2.0, "initial-gate")
        stages["initial"] = ["settings-hidden", "copy-visible", "not-in-rollout"]

        _set_force_enrollment(client, True)
        _require(_context_settings_state(client, True), "enrolled-settings-hidden")
        _enable_customization(client)
        _configure_rows(client, [("Selection", COPY_KEY, "Copy")])
        _navigate_first(client, ctx.pages.first)
        enrolled_menu = _measure_menu(client, selection=True, element_id=COPY_ELEMENT,
                                      expect_hidden=True)
        _require(enrolled_menu["elapsed"] <= 2.0, "enrolled-menu-unresponsive")
        stages["enrolled"] = ["settings-visible", "copy-hidden", "force-enrolled"]

        _set_force_enrollment(client, False)
        _require(not _context_settings_state(client, True), "removed-settings-visible")
        _navigate_first(client, ctx.pages.first)
        removed_menu = _measure_menu(client, selection=True, element_id=COPY_ELEMENT,
                                     expect_hidden=False)
        _require(removed_menu["elapsed"] <= 2.0, "removed-menu-unresponsive")
        stages["removed"] = ["settings-hidden", "copy-visible", "not-in-rollout"]

        _set_force_enrollment(client, True)
        _require(_context_settings_state(client, True), "re-enrolled-settings-hidden")
        _expect_hidden_saved(client, COPY_KEY, "selection")
        _navigate_first(client, ctx.pages.first)
        reenrolled_menu = _measure_menu(client, selection=True, element_id=COPY_ELEMENT,
                                        expect_hidden=True)
        _require(reenrolled_menu["elapsed"] <= 2.0, "re-enrolled-menu-unresponsive")
        stages["re_enrolled"] = ["settings-visible", "copy-hidden", "force-enrolled"]
        ctx.capture("contact")
    return dict(stages=stages)


def run(ctx):
    if ctx.key not in ("context-menu.hidden-row-stability", "context-menu.enrollment-gate"):
        raise ValueError("Unsupported context-menu case")
    _prepare(ctx)
    if ctx.key == "context-menu.hidden-row-stability":
        return _hidden_row_stability(ctx)
    return _enrollment_gate(ctx)
