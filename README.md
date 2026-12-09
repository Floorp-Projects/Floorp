<div align="center">
  <img src="https://avatars.githubusercontent.com/u/94953125?s=200&v=4" alt="" width="96" height="96">

  <h1>Floorp Browser</h1>

  <p>A customizable, open-source browser built on Firefox for an open, private, and sustainable web.</p>

  <p>
    <a href="https://floorp.app/download"><strong>Download</strong></a>
    · <a href="https://floorp.app">Website</a>
    · <a href="https://docs.floorp.app">Documentation</a>
    · <a href="https://blog.floorp.app">Blog &amp; Release Notes</a>
    · <a href="https://discord.floorp.app">Discord</a>
  </p>

  <p>
    <a href="https://github.com/Floorp-Projects/Floorp/releases/latest"><img src="https://img.shields.io/github/v/release/Floorp-Projects/Floorp" alt="Latest release"></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/Floorp-Projects/Floorp" alt="MPL 2.0 license"></a>
    <a href="https://crowdin.com/project/floorp-browser"><img src="https://badges.crowdin.net/floorp-browser/localized.svg" alt="Crowdin translation status"></a>
  </p>
</div>

## Features

- **[Workspaces](https://docs.floorp.app/docs/features/workspaces/)** — Group tabs by project or task and optionally assign Firefox containers.
- **[Split View](https://docs.floorp.app/docs/features/split-view/)** — View multiple pages side by side in the same window.
- **[Web Panels](https://docs.floorp.app/docs/features/panel-sidebar/)** — Keep sites and tools accessible in the sidebar while you browse.

## ⚡ Get Started

### 📥 Download & 📦 Install

You can download the latest version of Floorp Browser from the official website: [Floorp.app](https://floorp.app/download) or from the [GitHub Releases](https://github.com/Floorp-Projects/Floorp/releases) page.

### 💻 Supported Operating Systems & Requirements

Floorp Browser is available for Windows, macOS, and Linux. You can install it by running the installer or by extracting the archive.

#### Windows

- Windows 10 or later. (Windows 7 and 8 are not supported)

- x86_64 CPU architecture. AArch64 is not supported.

- Floorp provides a `.exe` installer, `winget`, and `Scoop` installation options.

Winget install command:

```
winget install Ablaze.Floorp
```

Winget repository provided by [@Hibi_10000](https://github.com/Hibi-10000)

Scoop install command:

```
scoop bucket add extras
scoop install extras/floorp
```

Scoop repository provided by [@SegoCode](https://github.com/SegoCode)

**Floorp has obtained a Certum Open Source Code Signing Certificate. The official Floorp installer is signed by "Open Source Developer, Ryosuke Asano".**

#### macOS

- macOS 10.15 or later.

- x86_64 CPU & ARM64 CPU architecture. Floorp provides a Universal build for both architectures.

Homebrew install command:

```
brew install --cask floorp
```

**After version 11.0.0, Floorp has obtained Apple Notarization & Certification. This means that you can install Floorp without any warning messages. Additionally, Floorp now includes an auto-update system.**

#### Linux

- Debian-based distributions (such as Ubuntu and Linux Mint) and Arch-based distributions (such as Manjaro) are supported.

- x86_64 & AArch64 CPU architecture.

- Floorp Browser Requirements: [Firefox system requirements](https://www.mozilla.org/firefox/system-requirements/)

Supported package managers:

- PPA (Ubuntu, Linux Mint, etc.): https://ppa.floorp.app
- Flatpak (most Linux distributions): https://flathub.org/apps/one.ablaze.floorp
- Tarball (most Linux distributions): https://github.com/Floorp-Projects/Floorp/releases/latest
- AUR bin (Arch-based distributions): https://aur.archlinux.org/packages/floorp-bin/ **Unofficial**
- AUR (Arch-based distributions): https://aur.archlinux.org/packages/floorp/ **Unofficial**
- SBo bin (Slackware-based distributions): https://slackbuilds.org/repository/15.0/network/floorp-bin/ **Unofficial**

---

## 📖 Documentation

For more detailed information and guidance, check out our [Floorp Documentation Wiki](https://docs.floorp.app).

- [Explore the repository with DeepWiki](https://deepwiki.com/Floorp-Projects/Floorp)

### 📝 License

[Mozilla Public License 2.0](https://www.mozilla.org/en-US/MPL/2.0/)

- Floorp's name is a registered trademark of Floorp's developer, and Floorp's logo is protected by copyright

- Floorp Browser is based on Mozilla Firefox. Floorp Browser is not affiliated with Mozilla & Mozilla Firefox.

- Floorp uses Mozilla Firefox's source code and other open-source projects. See [Floorp License Notices](#-Floorp-License-Notices-)

### 📧 Contact

- [Official Floorp Twitter](https://twitter.com/Floorp_Browser)

- [Official Floorp Projects Discord](https://discord.floorp.app)

### 📜 Privacy Policy

- [Floorp Privacy Policy](https://floorp.app/privacy)

### 📜 About Forks

- Floorp is independent of Mozilla Firefox. Floorp is not affiliated with Mozilla & Mozilla Firefox.

- We are also unaffiliated with the browser that is forking Floorp and we are developing it on our own.

- We are not affiliated with any organization other than Ablaze.

---

## 🌟 Contributing

Please also check [`CONTRIBUTING.md`](https://github.com/Floorp-Projects/Floorp/blob/main/.github/CONTRIBUTING.md) for more details on how to contribute.

For localization contributions, see [Localization](.github/CONTRIBUTING.md#localization).

### 🧰 How to Start Development

Floorp's dev workflow is orchestrated by `feles-build` (a Deno task).

To build and run Floorp, follow the [Building section of the documentation](https://docs.floorp.app/docs/building/).

For architecture, tests, and feature-specific guides, see the [repository documentation](docs/README.md).

#### Useful commands

- `deno task feles-build stage` (build production assets, run browser in dev mode)
- `deno task feles-build build --phase before-mach` (production assets step)
- `deno task feles-build build --phase after-mach` (post-build injection step)

### 🐛 Reporting Bugs

- If you find a bug, please report it to the [Issues](https://github.com/Floorp-Projects/Floorp/issues) page.

---

<a name="infrastructure-sponsors"></a>

## Sponsors & Technical Support

| Supporter | Contribution |
| --- | --- |
| <a href="https://www.cube-soft.jp/"><img src="https://avatars.githubusercontent.com/u/346808?s=200&v=4" alt="" width="42" height="42"><br>CubeSoft</a> | Development funding through GitHub Sponsors. |
| <a href="https://ishosting.com/en"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/sponsors/ishosting-light.svg"><img src="docs/assets/sponsors/ishosting-dark.svg" alt="" width="128" height="26"></picture><br>is*hosting</a> | VPS hosting for development, builds, and testing through Hosting for Good. |
| <a href="https://signpath.org/projects/floorp-browser"><img src="https://avatars.githubusercontent.com/u/34448643?s=200&v=4" alt="" width="42" height="42"><br>SignPath Foundation</a> | Code signing for Windows releases. |
| <a href="https://1password.com/"><img src="https://avatars.githubusercontent.com/1Password?s=200&v=4" alt="" width="42" height="42"><br>1Password</a> | A team password manager through 1Password for Open Source. |

[Support Floorp on GitHub Sponsors](https://github.com/sponsors/Ryosuke-Asano) to help fund development and server costs. You may advertise if you continuously sponsor a minimum of $100 per month.

---

## 📄 Floorp License Notices 📄

Floorp utilizes various open-source projects. Below is a comprehensive list of the open-source projects used in Floorp.

Please note that while some of the software listed below is not included in Floorp itself, it is instead downloaded from the internet. Additionally, Floorp provides a list of recommended add-ons for users to install.

### 🦊 Mozilla Firefox

- [Mozilla Firefox](https://www.mozilla.org/en-US/firefox/new/)
- [Mozilla Public License 2.0](https://www.mozilla.org/en-US/MPL/2.0/)
- Authors: [Mozilla & Contributors](https://www.mozilla.org/credits/)

### 🐈 NyanRus Noraneko (Testhead of Floorp 12)

- [Noraneko](https://github.com/nyanrus/noraneko-runtime)
- [Mozilla Public License 2.0](https://github.com/nyanrus/noraneko-runtime/blob/main/LICENSE)
- Author: [NyanRus](https://github.com/nyanrus)

### 🎨 Firefox UI FIX (Lepton)

- [Firefox UI FIX (Lepton)](https://github.com/black7375/Firefox-UI-Fix)
- [Mozilla Public License 2.0](https://github.com/black7375/Firefox-UI-Fix/blob/master/LICENSE)
- Author: [black7375](https://github.com/black7375)

### 📦 userChromeCSS Loader

- [userChromeCSS Loader](floorp/browser/base/content/browser-chromeCSS.js)
- [MIT](floorp/browser/base/content/browser-chromeCSS.js)
- Author: Griever

Notice: if you are a developer of "userChromeCSS Loader", please contact us so that we can add your name and website to the list.

### 📦 Paxmod

- [Paxmod](https://github.com/numirias/paxmod)
- [MIT](https://github.com/numirias/paxmod/blob/master/LICENSE)
- Author: [numirias](https://github.com/numirias/)

Notice: If you are a maintainer of any listed component and your name or license is missing or incorrect, please contact us.

### 📦 Fushra Pulse

- [Fushra Pulse](https://pulsebrowser.app/)
- [Mozilla Public License 2.0](https://github.com/pulse-browser/browser/blob/main/LICENSE)
- Author: [Fushra](https://github.com/Fushra)

## Star History

[![Star History Chart](https://star-history.dera.page/svg?repos=Floorp-Projects/Floorp&type=date&legend=top-left)](https://star-history.dera.page/#Floorp-Projects/Floorp&type=date&legend=top-left)
