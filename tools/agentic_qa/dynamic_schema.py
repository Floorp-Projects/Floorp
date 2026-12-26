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
    "inspect_window_controls": {"named": [True], "tablist": [True], "menubar": [False, True],
                                "controlsPresent": [False, True], "controlsDisplayed": [False, True]},
    "inspect_panel_chrome": {"named": [True], "tablist": [True], "panel": [False, True],
                             "panelSelected": [False, True], "labels": [False, True],
                             "customIcon": [False, True], "railTransparent": [False, True],
                             "panelTransparent": [False, True], "panelOpaque": [False, True],
                             "panelFloating": [False, True], "panelOverlay": [False, True]},
    "inspect_rounded_page": {"named": [True], "tablist": [True], "roundedEnabled": [False, True],
                             "sheetLoaded": [False, True], "splitView": [False, True],
                             "containerRounded": [False, True], "containerClipped": [False, True],
                             "containerFramed": [False, True], "containerShadowless": [False, True],
                             "innerRounded": [False, True], "innerSeparated": [False, True],
                             "legacyTransparent": [False, True]},
    "inspect_content_surface": {"named": [True], "tablist": [True],
                                "design": ["lepton", "photon", "proton", "protonfix", "fluerial", "other", "unknown"],
                                "fullyDark": [False, True], "tabboxTransparent": [False, True],
                                "panelsTransparent": [False, True], "containerOpaque": [False, True],
                                "pendingPaint": [False, True], "pendingPaintImage": [False, True]},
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
    "tabbar_multirow": {"named": [True], "tablist": [True], "tabbarStyle": ["multirow"]},
    "menubar_on": {"named": [True], "tablist": [True], "menubar": [True]},
    "menubar_off": {"named": [True], "tablist": [True], "menubar": [False]},
    "panel_web_fixture": {"named": [True], "tablist": [True], "panelFixture": [True], "panelSelected": [True]},
    "panel_overlay_on": {"named": [True], "tablist": [True], "panelOverlay": [True]},
    "panel_overlay_off": {"named": [True], "tablist": [True], "panelOverlay": [False]},
    "panel_float_on": {"named": [True], "tablist": [True], "panelFloating": [True], "floatLabelDynamic": [True]},
    "panel_float_off": {"named": [True], "tablist": [True], "panelFloating": [False], "floatLabelDynamic": [True]},
    "split_view_fixture": {"named": [True], "tablist": [True], "splitView": [True]},
    "rounded_page_on": {"named": [True], "tablist": [True], "roundedEnabled": [True], "sheetLoaded": [True]},
    "rounded_page_off": {"named": [True], "tablist": [True], "roundedEnabled": [False], "sheetLoaded": [False]},
    "lepton_fully_dark": {"named": [True], "tablist": [True], "design": ["lepton"], "fullyDark": [True]},
    "content_pendingpaint": {"named": [True], "tablist": [True], "pendingPaint": [True]},
    "restart": {"named": [True], "tablist": [True], "page": ["blank", "first", "last", "other"], "tabs": [1, 2, 3, 4, 5, 6, 7, 8], "selected": [1, 2, 3, 4, 5, 6, 7, 8], "vertical": [False, True], "windows": [1, 2, 3, 4], "private": [False]},
}
