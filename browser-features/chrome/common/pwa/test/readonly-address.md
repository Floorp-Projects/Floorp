# Read-only PWA address selection

Use a fresh, disposable graphical VM for each target. Disable shared clipboard,
shared folders and host integration. Allow loopback only. Use the candidate
package with Web Apps enabled and its toolbar visible. Do not reuse the
management-test profile or a real site.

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
-moz-window-dragging for the input. Inspect the enclosing toolbar drag region.
Close the toolbox before interaction. Double-click a word and drag across the
URL text. Verify selection without moving the window. Select the full displayed
text and use its context menu Copy. Paste into the fixture textarea and compare
to the input value. Attempt to type into the address field. Check that its value
and the loaded document have not changed. Drag empty toolbar space and check
that the window moves. Repeat everything after a normal application quit and
relaunch of the installed app using the same profile. A screenshot of a settings
row or an HTML-only input cannot substitute for these checks.
