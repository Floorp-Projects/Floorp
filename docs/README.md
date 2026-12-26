# Floorp repository documentation

See the [build guide](https://docs.floorp.app/docs/building/) to set up Floorp locally and the [contribution guide](../.github/CONTRIBUTING.md) for contribution and localization workflows.

## Development

- [Architecture](development/architecture-overview.mdx) covers Gecko, the startup bridge, browser chrome, and full-page UIs.
- [Browser feature catalog](development/features/browser-features/overview.mdx) points to features, internal pages, and Window Actors.
- [Commands](development/reference/command-reference.mdx) and [CI and testing](development/reference/ci-test-reference.mdx) describe the available build and test entry points.

The [docs pipeline](../.github/workflows/docs_pipeline.yml) collects source inventory, validates the MDX reference pages under `development/`, and generates documentation artifacts.

## Feature and platform references

- [Context menu customization](context-menu-customization.md)
- [Settings and Welcome UI library](../libs/ui/README.md) and [regression tests](../libs/ui/test/README.md)
- [Workspace and tab Sync](development/workspace-sync/ADR-001-workspace-tab-sync.md) and [container support](development/workspace-container-sync/README.md)
- [Floorp Notes Sync contract](development/floorp-notes-sync/ADR-001-floorp-notes-sync-contract.md)
- [macOS web app shim](macos-web-app-shim.md) and [privileged helper signing](development/macos-helper-trust.md)
- [Floorp OS native click contract](development/native-click-contract.md)
- [Firefox product test cohort](development/firefox-product-cohort.md)
