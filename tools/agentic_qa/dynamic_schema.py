# SPDX-License-Identifier: MPL-2.0
"""Closed vocabulary shared by the planner, independent auditor and packaged runner."""

ADDRESS_OPS = ("pwa_copy_address", "pwa_copy_selection")

ADDRESS_PREFIX = ("navigate_first", "navigate_last", "inspect_active", "inspect_accessibility", "restart")


def check_address_sequence(ops):
    # The app takes over focus and owns the final screenshot. No further
    # ordinary browser actions or private/multi-window targeting are valid.
    if any(op in ADDRESS_OPS for op in ops):
        if ops[-1] not in ADDRESS_OPS or any(op not in ADDRESS_PREFIX for op in ops[:-1]):
            raise ValueError("design-invalid-address-sequence")


SCHEMA = {
    "inspect_workspace": {"named": [True], "tablist": [True], "private": [False],
                          "startup": [True], "readyState": ["complete"], "mainPopupSet": [True],
                          "tabContainer": [True], "selectedTab": [True], "workspaceSelected": [True],
                          "workspaceMatched": [True], "visibleTabs": [1, 2, 3, 4, 5, 6, 7, 8],
                          "windows": [1, 2, 3, 4]},
    "pwa_copy_address": {"named": [True], "tablist": [True], "readonly": [True],
                         "expanded": [True], "pastedFull": [True]},
    "pwa_copy_selection": {"named": [True], "tablist": [True], "readonly": [True],
                           "preserved": [True], "pastedSelection": [True]},
    "inspect_accessibility": {"named": [True], "tablist": [True], "page": ["first", "last"],
                              "accessibleName": ["First", "Last"], "selectedState": [True],
                              "tabRole": [True], "listRole": [True]},
    "inspect_sidebar": {"named": [True], "tablist": [True], "private": [False, True],
                        "vertical": [False, True], "panel": [False, True],
                        "panelEnabled": [False, True], "sidebar": [False, True],
                        "sidebarOpen": [False, True], "sidebarVisible": [False, True]},
    "inspect_tab_style": {"named": [True], "tablist": [True],
                          "tabbarStyle": ["horizontal", "vertical", "multirow"],
                          "vertical": [False, True], "revamp": [False, True]},
    "inspect_active": {"named": [True], "tablist": [True], "active": [True],
                       "docShellIsActive": [True], "loaded": [True], "linkedPanel": [True],
                       "label": ["First", "Last"], "page": ["first", "last"]},
    "navigate_first": {"named": [True], "tablist": [True], "page": ["first", "last"], "private": [False, True]},
    "navigate_last": {"named": [True], "tablist": [True], "page": ["first", "last"], "private": [False, True]},
    "tab_new": {"named": [True], "tablist": [True], "tabs": [1, 2, 3, 4, 5, 6, 7, 8], "selected": [1, 2, 3, 4, 5, 6, 7, 8], "page": ["blank", "first", "last", "other"]},
    "tab_close": {"named": [True], "tablist": [True], "tabs": [1, 2, 3, 4, 5, 6, 7, 8], "selected": [1, 2, 3, 4, 5, 6, 7, 8], "page": ["blank", "first", "last", "other"]},
    "tab_first": {"named": [True], "tablist": [True], "tabs": [1, 2, 3, 4, 5, 6, 7, 8], "selected": [1, 2, 3, 4, 5, 6, 7, 8], "page": ["blank", "first", "last", "other"]},
    "tab_last": {"named": [True], "tablist": [True], "tabs": [1, 2, 3, 4, 5, 6, 7, 8], "selected": [1, 2, 3, 4, 5, 6, 7, 8], "page": ["blank", "first", "last", "other"]},
    "tab_previous": {"named": [True], "tablist": [True], "tabs": [1, 2, 3, 4, 5, 6, 7, 8], "selected": [1, 2, 3, 4, 5, 6, 7, 8], "page": ["blank", "first", "last", "other"]},
    "tab_next": {"named": [True], "tablist": [True], "tabs": [1, 2, 3, 4, 5, 6, 7, 8], "selected": [1, 2, 3, 4, 5, 6, 7, 8], "page": ["blank", "first", "last", "other"]},
    "window_new": {"named": [True], "tablist": [True], "windows": [1, 2, 3, 4], "private": [False, True]},
    "window_private": {"named": [True], "tablist": [True], "windows": [1, 2, 3, 4], "private": [False, True]},
    "window_back": {"named": [True], "tablist": [True], "windows": [1, 2, 3, 4], "private": [False, True]},
    "window_close": {"named": [True], "tablist": [True], "windows": [1, 2, 3, 4], "private": [False, True]},
    "sidebar_open": {"named": [True], "tablist": [True], "sidebar": [False, True]},
    "sidebar_close": {"named": [True], "tablist": [True], "sidebar": [False, True]},
    "panel_on": {"named": [True], "tablist": [True], "panel": [False, True]},
    "panel_off": {"named": [True], "tablist": [True], "panel": [False, True]},
    "vertical_on": {"named": [True], "tablist": [True], "vertical": [False, True]},
    "vertical_off": {"named": [True], "tablist": [True], "vertical": [False, True]},
    "restart": {"named": [True], "tablist": [True], "page": ["blank", "first", "last", "other"], "tabs": [1, 2, 3, 4, 5, 6, 7, 8], "selected": [1, 2, 3, 4, 5, 6, 7, 8], "vertical": [False, True], "windows": [1, 2, 3, 4], "private": [False]},
}


SUPPLEMENT_SCHEMA = {
    **SCHEMA,
    "panel_burst": {"named": [True], "tablist": [True], "panel": [True],
                    "panelEnabled": [True], "vertical": [True], "writes": [4], "notifications": [2]},
}


def check_burst_sequence(ops):
    if "panel_burst" not in ops:
        return
    prefix = ops[:ops.index("panel_burst")]
    vertical = next((op for op in reversed(prefix) if op in ("vertical_on", "vertical_off")), None)
    panel = next((op for op in reversed(prefix) if op in ("panel_on", "panel_off")), None)
    if ops.count("panel_burst") != 1 or vertical != "vertical_on" or panel != "panel_on":
        raise ValueError("design-invalid-panel-burst-sequence")
