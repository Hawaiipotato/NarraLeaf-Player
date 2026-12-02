<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-transparent.png">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
  <img alt="NarraLeaf Project" src="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
</picture>

<h1 align="center">NarraLeaf Player</h1>

<h4 align="center">Multi-game launcher for NarraLeaf visual novels on Windows, macOS, Android and iOS</h4>

<p align="center">English | <a href="README.zh-CN.md">简体中文</a></p>

NarraLeaf Player runs compiled game packages (`.nlgame`) only. It does not read the editable project packages that Studio works on.

Current progress: P0 contracts and the P1 Studio export pipeline. Studio can produce `.nlgame` packages; the desktop and mobile hosts have not started yet.

## Layout

```
docs/spec/                 P0 contracts: package format, Host API v1, gameId and saves
packages/host-protocol/    manifest, Host API and shared validation (@narraleaf/player-protocol)
packages/package-format/   reading, writing and validating .nlgame (@narraleaf/player-format)
```

## Development

```sh
yarn install
yarn build
yarn test
yarn typecheck
```

## Related repositories

- [NarraLeaf Studio](https://github.com/NarraLeaf/NarraLeaf-Studio): the editor; P1 adds the `player` export target there
- [Studio-Shell](https://github.com/NarraLeaf/Studio-Shell): reference implementation of the Android/iOS WebView shell template

License: MPL-2.0
