# SPDX-License-Identifier: MPL-2.0
"""Closed vocabulary shared by the planner, independent auditor and packaged runner."""

SCHEMA = {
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
