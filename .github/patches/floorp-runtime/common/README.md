# Common Runtime patches

These patches are applied on every platform by `package.yml`, after checking out
Floorp and before the artifact build. Keep Runtime changes here rather than
editing a sibling Floorp-Runtime checkout. Validate patches against the source
commit in `floorp-runtime.lock.json`, using an isolated checkout or source fixture.

Packaging skips an exact reverse-applicable common patch that was already applied
by the Runtime's upstream patch step. A missing patch is applied normally, while
partially applied patches still fail validation. Native changes still require
freshly compiled Runtime artifacts.

`update-timer-shutdown.patch` prevents queued update-timer callbacks from creating
or notifying consumers after shutdown is confirmed. It includes the native
timermanager xpcshell regression from Floorp-Runtime PR #103. The matching
`tools/patches/modules-UpdateTimerManager.sys.patch` covers extracted development
builds. Only JavaScript changes; native recompilation is not required.

`windows-uninstall-publisher.patch` gives official and Daylight Floorp branding
an explicit uninstall Publisher. `SetUninstallKeys` uses that value both during
installation and post-update registration; other branding retains its default.
The PE CompanyName and signing identity are separate and unchanged. An existing
Runtime patch writes Publisher under the application's main registration key,
which does not fix the Programs and Features uninstall entry.
Generate the isolated native NSIS regression with
`python .github/scripts/test-windows-uninstall-publisher.py --runtime <checkout> --output <temporary-directory>`,
compile its three `.nsi` files with `makensis`, then run the resulting executables
on Windows. They exercise actual Runtime macros against unique per-user QA keys:
new registration, replacement of an existing Mozilla value, display-name
preservation and the guard against duplicating an existing machine install.
The key locators are fixtures; this is not full installer/update validation.
Windows packaging must regenerate both setup and `uninstall/helper.exe` from the
patched sources. A prebuilt old helper alone cannot deliver the post-update fix.

`workspace-external-containers.patch` chooses the workspace container before
creating a browser for external URL opens, including cold launch and new windows.
It changes only the existing BrowserContentHandler and BrowserDOMWindow JavaScript
modules; native rebuilding is not required. The matching `tools/patches` patch
maps BrowserContentHandler to the unpacked artifact's
`moz-src/browser/components` path on Firefox 159; BrowserDOMWindow remains in
`browser/modules`. Both paths import the helper through its native
`moz-src:///browser/components/BrowserContentHandler.sys.mjs` module URI.
Host policy/patch-parity tests and real HTTP hot/cold isolation runners are described
in `browser-features/chrome/common/workspaces/test/external-container-regression.md`.
Container-capable builds set `floorp.workspaces.containerSync.enabled`; while the
workspace default is unresolved, external requests remain on owned `about:blank`
placeholders until `floorp-workspace-container-ready`. The target URL and request
parameters remain local to the window. Explicit Firefox container guesses,
including 0, and current-tab navigation bypass this implicit-default guard.
Navigation/typing in a placeholder cancels replay without closing the user's tab.
An exception after a replay starts never automatically resubmits a POST body.

`workspace-container-lifecycle.patch` lets the workspace engine persist removal
protection before settings deletion, extension deletion, or container disabling
can destroy tabs. `prepareRemoval` and `finishRemoval` await observer-provided
blockers; the synchronous `remove` path exposes a guard for mapped identities.
The preference observer owns disabling so direct preference changes are covered.
Ordinary close-all operations do not enter this lifecycle. The patch changes four
existing JavaScript resources and needs no native rebuild. The corresponding
`tools/patches` patch targets their extracted Firefox 159 resource paths.
`tools/src/workspace_container_lifecycle_patch.test.ts` executes the lifecycle and
caller bodies from the shipping patch and verifies development/packaging parity;
actual browser/Sync isolation remains a separate acceptance requirement.

`tab-state-and-split-view.patch` preserves Floorp workspace/private-container
session state and N-way split layouts on Firefox 159. The tabbrowser and
sessionstore implementations now live in `moz-src` modules; SessionStore is a
class with private methods. Matching `tools/patches` files cover local builds.
Packaging checks for an exact reverse-applicable patch before applying it, so
JavaScript already included by the source build is not patched twice. Missing
or partially applied patches still fail the build.

`session-closed-tab-notification.patch` keeps pending closed-tab notifications
on the matching closing record. A final state update that beats the timer
delivers the change before reporting shutdown flush completion. The timer
still handles tabs without a final update. The extracted build uses
`tools/patches/browser-modules-sessionstore-closed-tab-notification.patch`.
Run `tools/src/session_notification_patch.test.ts` for both event orders.

`session-docshell-capabilities.patch` constrains the optional `disallow` string
declared by `tab-state-and-split-view.patch` for open and closed tabs. The
anchored property matcher avoids a second declaration. The pattern follows
both native `CollectDocShellCapabilities` implementations,
including an empty reset. Unknown tab keys remain invalid. Apply the same
schema change to extracted builds via
`tools/patches/browser-modules-sessionstore-session-capabilities.schema.patch`.
Check the emitted
names in `SessionStoreListener.cpp` and `SessionStoreUtils.cpp` when updating
the Runtime and run `tools/src/session_schema_patch.test.ts`.

`crashed-tab-session-history.patch` collects a tab's session history from the
parent when its content process crashes, before SessionStore starts ignoring the
crashed browser. Otherwise a navigation made less than
`browser.sessionstore.interval` (15 s) before the crash was not yet in the tab
state, and "Restore This Tab" reopened the previous page (Floorp's new tab page,
or `about:blank`) instead. It changes only SessionStore JavaScript and needs no
native rebuild; it applies before or after `tab-state-and-split-view.patch`.
The matching `tools/patches` file covers local builds, and
`tools/src/runtime_compatibility.test.ts` checks that both stay identical.

`contextual-search-initialization.patch` lazily loads the selector configuration
for contextual engine lookups. Floorp's fixed default engine list can initialize
SearchService without loading that configuration. If it is unavailable, the
optional lookup returns no match so OpenSearch and other address-bar actions
can continue. The matching `tools/patches` patch covers extracted local builds;
the host parity test and browser `contextualSearch.test.ts` cover both paths.
This changes JavaScript only and does not require native recompilation.

`macos-artifact-app-shim.patch` carries the Runtime's native App Shim executable
from the macOS Runtime DMG into the artifact build. The package manifest already
requires that executable; omitting it prevents the final app from being built.

`macos-app-shim-pwa-input-and-compositor.patch` propagates the macOS Widget's
native-compositor policy and keeps the reported backend consistent with it.
PWA windows therefore composite video into their BGRA surface. It also aligns
Shim world coordinates with the sender's int32 domain, preserves IME composition
and selection ranges, and routes phased trackpad input through Gecko's APZ,
overscroll, and history-swipe handling. PWA widgets bypass host-process AppKit
popup menus, which require a local NSView, and use Gecko popups presented by the
Shim instead. Ordinary browser menus keep their existing behavior and native
menu preferences remain enabled. PWA context-menu input uses Gecko's pointer
event class so that remote content processes accept the event without an IPC
deserialization failure. The canonical Shim files in
`native/macos-app-shim/` must stay in sync with this patch. Native View regressions
are covered by `deno task app-shim:build --test`; Runtime phase conversion is
covered by `./mach gtest MacWebAppPanGesture.*`. The isolated
`tools/app-shim/test-popups-and-overscroll.py` runner checks popup positioning,
zoom, option commands, and APZ overscroll against a source-built Runtime.
`tools/app-shim/test-context-menu.py` checks repeated trusted right-click menu
delivery and content-process survival through the PWA input adapter.
The Shim retains the IME's selected conversion clause while Gecko acknowledges
a collapsed caret; repeated Space presses continue Japanese conversion. The
selection override ends on commit, unmark, cancellation, empty marked text,
leaving an editable element, or disconnection. Candidate geometry uses that same
selection. `tools/app-shim/test-ime.py` covers real native Japanese input in both
textarea and contenteditable fixtures, using an isolated browser profile.
Empty marked text from Escape or Backspace cancels through an empty commit;
the test requires `compositionend` and a fresh visible composition on retyping.

This patch requires a freshly compiled native Runtime, including XUL and
`floorp-app-shim`. Applying it while packaging older prebuilt native artifacts
does not update those binaries. Existing installed PWAs also need their verified
Shim executable refreshed or reinstalled to receive the coordinate and IME fixes.

`release-notes-guards.patch` adds the confirmed release-notes choice to the existing
extension guard mechanism and includes an xpcshell regression test. It composes
the Floorp guard with existing enterprise guards without replacing their settings.
It uses the Runtime's existing `enterprise-per-extension` source enum value as
guard metadata; no enterprise policy is written. This avoids adding a WebIDL enum
value that would require rebuilding native bindings. The packaging workflow uses
prebuilt native artifacts, so native/WebIDL changes cannot be delivered by this
source-patch step alone.

The default remains unrestricted. A target extension is restricted on
`https://blog.floorp.app` only when `floorp.releaseNotes.choiceConfirmed` is true
and `floorp.releaseNotes.mode` is `support`.

After applying the patch in a Runtime test build, run:

```sh
./mach xpcshell-test toolkit/components/extensions/test/xpcshell/test_ext_floorp_release_notes.js
```

Local development uses the matching `tools/patches/release-notes-guards.patch`
through the existing development patcher. It contains the same JavaScript
changes mapped to the unpacked artifact's `modules/` paths. The host tests check
that the development and packaging patches stay in sync.

The support restriction also covers webRequest/DNR requests and script/CSS
injection in third-party frames whose top document is the HTTPS Floorp blog.
webRequest uses the request ancestor snapshot. Content injection queries the
parent for the top WindowContext before scripts/CSS execute, caching only the
document identity result. Neither uses the currently selected tab.
Changing away from support restores future access; reload open blog pages to
remove already injected content and retry requests.

`picture-in-picture-app-window.patch` accounts for embedded chrome documents in
PiP activity ownership. Panel and ordinary-tab players share the containing
AppWindow's active-state reference count and window/selection listeners. Closing
one player keeps that AppWindow active until its final player closes. This avoids
an invalid nested-context setter that aborted registration and later cleanup.
The extracted `moz-src` patch has a parity test; native embedded-chrome regressions
cover both opening orders in `pictureInPictureActivity.test.ts`. This changes
JavaScript only and requires no native rebuild.

`shell-service-unavailable-contract.patch` resolves the
`@mozilla.org/browser/shell-service;1` contract defensively in
`ShellService.sys.mjs`. In builds where the contract is not registered (observed
on Linux), XPCOMUtils' lazy service getter threw a TypeError on access instead
of returning null, defeating every `if (this.shellService)` guard in the module
and surfacing as uncaught startup errors during default-browser checks. Returning
null when the contract is absent restores the behaviour the guards were written
for. JavaScript only; no native rebuild required. The matching extracted patch
is `tools/patches/moz-src-browser-components-shell-ShellService.sys.patch`, and
`tools/src/runtime_compatibility.test.ts` checks parity.

`default-browser-check-window-guard.patch` makes
`DefaultBrowserCheck.prompt()` and `willCheckDefaultBrowser()` tolerate a null
top window. `BrowserWindowTracker.getTopWindow()` returns null during early
startup and shutdown (including short-lived SSB-only processes); the existing
guard only covered a missing shell service, so the startup check crashed on
`win.getShellService()`. JavaScript only; no native rebuild required. The
matching extracted patch is
`tools/patches/moz-src-browser-components-DefaultBrowserCheck.sys.patch`, with
the same parity test.

`aiwindow-main-window-guard.patch` makes `AIWindow.updateImmersiveView()` return
early when the window has no `#main-window` root (secondary/taskbar windows and
windows already closing). It previously dereferenced the null root in
`toggleAttribute`, throwing on those window types. JavaScript only; no native
rebuild required. The matching extracted patch is
`tools/patches/moz-src-browser-components-aiwindow-ui-modules-AIWindow.sys.patch`,
with the same parity test.
