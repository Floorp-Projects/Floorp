# Packaged Floorp restart contract

Use the packaged browser with a disposable profile for each case.
Never copy a snapshot into a running profile.

- For `common.session`, verify the extra normal window opens and closes.
  For `panel-sidebar.restored-tabs`, navigate locally, enable
  `sidebar.verticalTabs`, toggle `floorp.panelSidebar.enabled` off and on,
  and open and close a temporary tab. The selected tab, browser and URL
  must survive each toggle. Leave the panel enabled.
- In either case, and for `common.upgrade`, let M be
  `about:robots#agentic-` followed by 24 fresh hexadecimal digits. Change
  the homepage to M with `about:blank` replacing `about:robots`, and set
  `browser.startup.page` to 3. Append M-left and M-closed, close M-closed,
  then append and select M. Quit normally. Check the saved current entries,
  order and selection in sessionstore.jsonlz4. Relaunch on the same profile.
  For upgrade, seed on the bound previous Stable and relaunch on the candidate,
  verifying the build transition. Require the consumed previous.jsonlz4 to
  match the clean session digest. After the previous Stable exits cleanly,
  hash sessionstore.jsonlz4 before launching the candidate. After candidate
  shutdown, hash sessionstore-backups/previous.jsonlz4. The mandatory event
  fields session_sha256 and consumed_sha256 must be identical. These are
  artifact-dependent values checked by contract.py in addition to the
  Boolean UI observations. A matching tab list cannot substitute for them.
- Before interacting, both preferences must persist. The tracked open tabs
  must be exactly M-left then M, both visible, M active and M-closed absent
  from live and saved open tabs. For restored-tabs, require the vertical
  strip in the native sidebar and the visible panel selector with the panel
  box present (`layout_restored`). Without resetting preferences, move back
  one tab to M-left and forward to the original M tab. Verify each active URL
  and the layout after both switches (`tab_switch`).
- For `common.two-window-restart`, disable Workspaces and use the server in
  tools/agentic_qa/local_pages.py. With previous windows and tabs enabled,
  capture A with only First, Last (Last selected) and B with only One, Two
  (One selected). Quit the application with both windows open. Restart the
  same candidate without URL arguments. Capture both windows before input.
  Require the same two lists and selections with no extra tabs or windows.

- For `panel-sidebar.preference-roundtrip`, use a fresh normal window on every
  Stable target, including Linux ARM64 and Intel macOS. Observe the default
  enabled rail. Write the preference externally, first off and then on.
  After each write inspect the rail and the stored setting, quit cleanly,
  restart the same profile, and inspect again before any further write.
  Require an accessible horizontal tab strip, one selected blank tab on
  restart, no Bookmarks sidebar, nine screenshots and three clean exits.
  Keep the separate restored vertical layout and tab order checks.

Retain build identity, observations and images for the exact attempt.
Discard the profile after the case.
