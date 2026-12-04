<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-transparent.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
    <img alt="NarraLeaf Project" src="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
  </picture>
</p>

<h1 align="center">NarraLeaf Player</h1>

<h4 align="center">Multi-game launcher for NarraLeaf visual novels on Windows, macOS, Android and iOS</h4>

<p align="center">English | <a href="README.zh-CN.md">简体中文</a></p>

NarraLeaf Player runs compiled game packages (`.nlgame`) only. It does not read the editable project packages that Studio works on.

Current progress: P0 contracts and the P1 Studio export pipeline are complete. The P2 desktop MVP has the launcher, game library, game window, SQLite saves and save management. macOS packaging and `.nlgame` file association are verified in a release build; the Windows installer and file association are not yet verified. The P3 Android app (Android 8.0 / API 26 and later) runs the same launcher, each game in its own WebView origin, and saves with import and export; on an API 35 emulator a desktop-exported `.nlsave` imports with the same slots and captures, and an Android export reads back on the desktop.

## Layout

```
docs/spec/                  P0 contracts: package format, Host API v1, gameId and saves
docs/design-system.md       Launcher tokens, sizes, copy and i18n rules
packages/host-protocol/     manifest, Host API and shared validation (@narraleaf/player-protocol)
packages/package-format/    reading, writing and validating .nlgame (@narraleaf/player-format)
packages/launcher-protocol/ IPC contract between the launcher page and each host
packages/launcher-i18n/     en / zh / ja interface copy and translator
packages/launcher-ui/       React tile launcher shared by every host
apps/desktop/               Electron host for Windows and macOS
apps/android/               Android host: :core (format, saves, Host API, library; JVM tests) and :app
fixtures/                   Shared packages, a desktop-written save and an end-to-end test game
```

## Development

Node 22 is required.

```sh
yarn install
yarn workspace @narraleaf/player-desktop rebuild:native
yarn dev:desktop
```

`rebuild:native` builds `better-sqlite3` against the installed Electron ABI. Repeat it after an Electron upgrade.

```sh
yarn build
yarn test
yarn typecheck
```

### Android

JDK 17 and the Android SDK (platform 36) are required. The APK carries the launcher page and the message catalogs, so build those first:

```sh
yarn build:packages
yarn workspace @narraleaf/player-launcher-ui build
cd apps/android
./gradlew :core:test :app:assembleDebug
```

The debug APK is written to `apps/android/app/build/outputs/apk/debug/`. The `:core` tests run on the JVM against `fixtures/` and need no emulator.

## Related repositories

- [NarraLeaf Studio](https://github.com/NarraLeaf/NarraLeaf-Studio): the editor; P1 adds the `player` export target there
- [Studio-Shell](https://github.com/NarraLeaf/Studio-Shell): reference implementation of the Android/iOS WebView shell template

License: MPL-2.0
