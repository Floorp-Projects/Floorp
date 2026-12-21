# Read-only PWA address selection

Use a fresh, disposable graphical VM for each target. Disable shared clipboard,
shared folders and host integration. Allow loopback only. Use the candidate
package with Web Apps enabled and its toolbar visible. Do not reuse the
management-test profile or a real site.

## Packaged automation

The protected runner uses the same test journey with a seeded guest app.
Serve the random loopback /address fixture and seed its exact URL as both
scope and start URL for QA Blue App in the default container. Give it its own
ID (qa-address-0). On Windows seed the existing app with pinPromptShown set
to true to avoid a one-time taskbar prompt during address gestures. Leave
the separate management and rename tests unchanged. No real site
or host clipboard is allowed. Start at width 940 and restart at width 880.
Use the browser menu to launch the same app each time. On Linux the
isolated Xvfb guest needs Openbox and xdotool for native pointer input.
Windows uses Win32, and macOS uses Quartz with explicit double-click counts.

For Stable, controller.prepare selects cases.local() by the stable mode.
agentic_qa.yml passes the adapted plan artifact and Stable matrix to the gate
job in agentic_qa_product.yml. Its Linux step checks the downloaded plan.json
for pwa.readonly-address and installs both packages on linux-x64 and linux-arm64.
The PR gate uses this same job. The controller test checks the serialized Stable
case and both target bindings. Actual guest execution is still required.

Capture contact, initial_selection, initial_paste, restarted_selection and
restarted_paste as separate images. Record the following boolean checkpoints
with both initial_ and restarted_ prefixes. Each must be true.

- readonly and styles show both read-only flags, a selectable no-drag input
  receiving pointer events and a transparent pointer target on the overlay.
- double_click and selection require completed, trusted mouse actions with
  stable, distinct nonempty selection ranges. On both launches right-click
  inside the dragged range and verify both offsets while the native menu
  is open with Copy enabled. Dismiss it before the separate full URL test.
- copied requires a fresh context-menu copy and a trusted paste into an empty
  textarea matching the loopback URL. Select all on the first launch. After
  restart, collapse the selection before opening the context menu. The product
  configurePwaAddress capture listener must expand it during the trusted
  contextmenu event. A later listener observes that transition. The runner
  must never select text on restart before Copy. Require the full URL in the
  open menu selection and again in the trusted paste.
- unchanged requires a trusted x keydown on the field without an edit or
  navigation.
- stationary and moved distinguish a stationary field drag from a horizontal
  toolbar movement of at least 12 CSS pixels.

The colocated test also checks forward and backward selection in the DOM.
The packaged test observes the dragged range before dismissing the menu.
Only the separate full-address Copy step writes to the guest clipboard.

The run requires two launches and two clean exits on the same profile.
The following diagnostic procedure is supplemental and cannot replace
the required packaged evidence.

## Local app

Create an empty directory containing these two UTF-8 files.

`index.html`

```html
<!doctype html>
<title>Selection Fixture</title>
<link rel="manifest" href="/app.webmanifest">
<p>Selection Fixture</p>
<textarea aria-label="Paste check"></textarea>
```

`app.webmanifest`

```json
{"name":"Selection Fixture","short_name":"Selection","start_url":"/index.html","scope":"/","display":"standalone"}
```

Run `python3 -m http.server 8765 --bind 127.0.0.1` from that directory.
Use the platform Python 3 launcher on Windows. In a new candidate profile
visit `http://127.0.0.1:8765/index.html`, install it as a Web App and open
the installed app. Use a non-maximized window. Confirm the app name, URL and
PWA toolbar. Missing prerequisites or a normal browser tab are not a pass.

## Evidence for both launches

Inspect the app chrome with the Browser Toolbox inspector. Record the input's
value, readOnly property and aria-readonly attribute. Capture the computed
pointer-events for #urlbar::after and #urlbar-input, plus user-select and
-moz-window-dragging for the input and toolbar. When CSSOM hides this chrome-only
property, inspect the computed --floorp-pwa-window-dragging value used by the
declaration on each element. Require no-drag on the field and drag on the bar.
Both native movement checks remain mandatory.
Close the toolbox before interaction. Double-click a word and drag across the
URL text. Verify selection without moving the window. Select the full displayed
text and use its context menu Copy. Paste into the fixture textarea and compare
to the input value. Attempt to type into the address field. Check that its value
and the loaded document have not changed. Drag empty toolbar space and check
that the window moves. Repeat everything after a normal application quit and
relaunch of the installed app using the same profile. On this second launch,
collapse the selection before opening the context menu and confirm that
Copy still yields the full URL. Separately select only a substring and check
that the menu preserves the selected range. A screenshot of a settings
row or an HTML-only input cannot substitute for these checks.
