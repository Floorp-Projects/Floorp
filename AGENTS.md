# Floorp development

Floorp adds browser features to Firefox. Start with the [build guide](https://docs.floorp.app/docs/building/), the [contribution guide](.github/CONTRIBUTING.md), and the [repository documentation](docs/README.md).

## Commands

Run these from the repository root with Deno 2.

```sh
deno install
deno task feles-build dev
deno task feles-build --artifact /path/to/runtime-artifact dev
deno task test --near browser-features/pages-settings
deno task test --layer chrome
deno task test:host
deno task test:smoke
```

Use `--near` with the affected file or directory for a focused run. Colocated Chrome, ESM, and page tests run inside Floorp. Host tooling tests run in Deno. See the [command reference](docs/development/reference/command-reference.mdx) and [CI and testing reference](docs/development/reference/ci-test-reference.mdx).

Use `deno task dev-tool --help` for local browser inspection. `deno task dev-tool stop` stops this checkout's development processes. Reserve `stop --all` for machine-wide recovery.

For local Runtime iteration, `--artifact <path>` (dev only) installs a platform-appropriate unpacked `.zip` / `.tar.xz` / `.dmg` artifact instead of downloading and lock-verifying one. Debug FTP container zips ending in `-artifacts.zip` are also accepted. Local artifacts skip signature and provenance verification.

## Feature placement

- **Browser chrome** lives in [browser-features/chrome](browser-features/chrome/README.md). The [common loader](browser-features/chrome/common/mod.ts) discovers `browser-features/chrome/common/*/index.ts` and the [static loader](browser-features/chrome/static/mod.ts) discovers `browser-features/chrome/static/*/index.ts`. Use `@noraComponent(import.meta.hot)` with the existing SolidJS/XUL lifecycle and reactive primitives for common features.
- **Privileged Firefox modules** use `.sys.mts` under [browser-features/modules](browser-features/modules). Register Window Actors in `JS_WINDOW_ACTORS` in [BrowserGlue.sys.mts](browser-features/modules/modules/BrowserGlue.sys.mts).
- **Full-page UIs** use React. Start with the existing routes under [pages-settings](browser-features/pages-settings/src/App.tsx) or the relevant page package. Settings and Welcome share components and tokens in [libs/ui](libs/ui/README.md).

Use explicit types or `unknown` in place of `any`. Keep feature types in `types.ts`. Firefox ESM modules may define types inline. Follow the [localization workflow](.github/CONTRIBUTING.md#localization) for new or changed strings.

## Runtime changes

Keep Runtime changes as patches in this repository. Cross-platform patches go in [.github/patches/floorp-runtime/common](.github/patches/floorp-runtime/common/README.md). Validate them against the source commit in [floorp-runtime.lock.json](floorp-runtime.lock.json) in isolation. The [package workflow](.github/workflows/package.yml) uses prebuilt native artifacts. Changes that require recompilation need a rebuilt Runtime.
