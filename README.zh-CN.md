<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-transparent.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
    <img alt="NarraLeaf Project" src="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
  </picture>
</p>

<h1 align="center">NarraLeaf Player</h1>

<h4 align="center">多游戏启动器，运行 Windows、macOS、Android 与 iOS 上的 NarraLeaf 视觉小说</h4>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

Player 只运行编译后的游戏包（`.nlgame`），不读取 Studio 的可编辑工程包

当前进度：P0 契约、P1 Studio 导出管线已完成；P2 桌面 MVP 的启动器、游戏库、游戏窗口、SQLite 存档与存档管理已落地。macOS 打包与 `.nlgame` 文件关联已在发布构建中验证；Windows 安装包与文件关联尚未验证。

## 目录结构

```
docs/spec/                  P0 契约：包格式、Host API v1、gameId 与存档
docs/design-system.md       启动器 UI 的 token、尺寸、文案与 i18n 规范
packages/host-protocol/     manifest、Host API 与共享校验（@narraleaf/player-protocol）
packages/package-format/    .nlgame 读写与校验（@narraleaf/player-format）
packages/launcher-protocol/ 启动器页面与各端宿主之间的 IPC 契约
packages/launcher-i18n/     en / zh / ja 界面文案与翻译器
packages/launcher-ui/       React 磁贴启动器，四端共用
apps/desktop/               Electron 宿主（Windows / macOS）
```

## 开发

需要 Node 22。

```sh
yarn install
yarn workspace @narraleaf/player-desktop rebuild:native
yarn dev:desktop
```

`rebuild:native` 把 `better-sqlite3` 编译到当前 Electron 的 ABI；升级 Electron 后需要重新执行。

```sh
yarn build
yarn test
yarn typecheck
```

## 相关仓库

- [NarraLeaf Studio](https://github.com/NarraLeaf/NarraLeaf-Studio)：编辑器，P1 在此新增 `player` 导出目标
- [Studio-Shell](https://github.com/NarraLeaf/Studio-Shell)：Android/iOS WebView 壳模板的参考实现

许可证：MPL-2.0
