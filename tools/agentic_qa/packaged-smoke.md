# Packaged Floorp smoke test

Run `common.smoke` on a fresh disposable profile for every PR and Stable
target in the frozen plan. Check the package and running build identities
against that target. Require all three observations in order.

1. **startup / ready** — Wait for browser startup to finish, a selected
   browser and the URL bar. Require production startup mode, an empty startup
   error and the development HTTP loader disabled.
2. **navigate / loaded** — Bind the selected tab, navigate once to First
   on the loopback server, wait for the visible link and click it once.
   Require the visible Last document, the exact URL on the original selected
   panel and the HTTP receipts First then Last with no duplicates.
3. **tabs / tab_roundtrip** — Open a tab with the browser command. Require
   one more tab and a different selection. Close it and verify both the
   original count and the original selected tab by identity.

Require the bound event log, screenshot and clean shutdown. Missing controls,
timeouts or a partial observation cannot pass. See browser.py, actions.js.txt,
contract.py and the foreground, navigation and receipt tests in test_browser.py.

The separate required Firefox product cohort is a CI-only job outside the
packaged case matrix. It verifies the matching Daily Debug Runtime and test
archives, discovery, all 289 original cases, batch exits, leak checks and
assertion controls. Its own workflow firefox_product_gate.yml and tests
test_product_cohort.py and test_run_product_cohort.py enforce the contract
in docs/development/firefox-product-cohort.md. Neither result substitutes
for the other.
