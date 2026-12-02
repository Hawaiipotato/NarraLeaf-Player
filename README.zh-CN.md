<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-transparent.png">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
  <img alt="NarraLeaf Project" src="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
</picture>

<h1 align="center">NarraLeaf Player</h1>

<h4 align="center">面向 Windows、macOS、Android 与 iOS 的 NarraLeaf 视觉小说多游戏启动器</h4>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

Player 只运行编译后的游戏包（`.nlgame`），不读取 Studio 的可编辑工程包

当前进度：P0 契约与 P1 Studio 导出管线。Studio 可以生成 `.nlgame`，桌面与移动宿主尚未开始

## 目录结构

```
docs/spec/                 P0 契约：包格式、Host API v1、gameId 与存档
packages/host-protocol/    manifest、Host API 与共享校验（@narraleaf/player-protocol）
packages/package-format/   .nlgame 读写与校验（@narraleaf/player-format）
```

## 开发

```sh
yarn install
yarn build
yarn test
yarn typecheck
```

## 相关仓库

- [NarraLeaf Studio](https://github.com/NarraLeaf/NarraLeaf-Studio)：编辑器，P1 在此新增 `player` 导出目标
- [Studio-Shell](https://github.com/NarraLeaf/Studio-Shell)：Android/iOS WebView 壳模板的参考实现

许可证：MPL-2.0
