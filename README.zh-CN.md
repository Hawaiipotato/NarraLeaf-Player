<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-transparent.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
    <img alt="NarraLeaf Project" src="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
  </picture>
</p>

<h1 align="center">NarraLeaf Player</h1>

<h4 align="center">多游戏启动器，运行 Windows、macOS 与 Android 上的 NarraLeaf 视觉小说</h4>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

Player 只运行编译后的游戏包（`.nlgame`），不读取 Studio 的可编辑工程包。iOS 端尚未开始。

## 下载、安装与反馈

1.0.0 的正式下载发布在 [NarraLeaf Player 仓库](https://github.com/NarraLeaf/NarraLeaf-Player)的 Releases 中：

- Windows x64：NSIS 安装包或便携 exe。
- macOS Apple Silicon：DMG 或 ZIP。
- Android 8.0 / API 26 及以上：通用 APK；AAB 用于应用商店分发。
- 下载后请用 `SHA256SUMS` 校验。下载、兼容范围与已知限制见 [RELEASE_NOTES.md](RELEASE_NOTES.md)。
- 1.0 使用手动更新，不包含 Linux、iOS、Windows ARM64 或 macOS Intel 产物。
- Player 的问题与使用反馈请到 [GitHub Issues](https://github.com/NarraLeaf/NarraLeaf-Player/issues)；Studio 编辑器或 `.nlgame` 导出问题请到 [NarraLeaf Studio Issues](https://github.com/NarraLeaf/NarraLeaf-Studio/issues/new/choose)。安全漏洞请通过 [GitHub 私密漏洞报告](https://github.com/NarraLeaf/NarraLeaf-Player/security/advisories/new) 提交。
- 支持、安全、隐私与版本历史分别见 [SUPPORT.md](SUPPORT.md)、[SECURITY.md](SECURITY.md)、[PRIVACY.md](PRIVACY.md) 与 [CHANGELOG.md](CHANGELOG.md)。

当前进度：P0 契约、P1 Studio 导出管线已完成；P2 桌面 MVP 的启动器、游戏库、游戏窗口、SQLite 存档与存档管理已落地。macOS 打包与 `.nlgame` 文件关联已在发布构建中验证；Windows 的 NSIS 安装包、便携 exe 与文件关联尚未在真实 Windows 上验证。桌面端另有面向漫展与社团活动的展台模式：全屏展台运行，退出需要密码；无操作时提前 30 秒预告并清除数据重开，可配置清理范围与声音策略，也可按队列在多款游戏之间轮播。游戏信息里保留最近几个已安装版本，可切回旧版本做快速测试；安装包与解包目录的体积由 `yarn measure:release` 按预算核对。P3 Android 端（Android 8.0 / API 26 起）已有同一套启动器、每个游戏独立的 WebView origin、存档与导入导出；在 API 35 模拟器上验证过桌面导出的 `.nlsave` 导入后槽位与截图一致，Android 导出的文件桌面也能读回。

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
apps/android/               Android 宿主：:core（包格式、存档、Host API、游戏库，JVM 测试）与 :app
fixtures/                   共享夹具：游戏包、桌面写出的存档、端到端测试游戏
```

## 开发

需要 Node 22。

```sh
yarn install
yarn workspace @narraleaf/player-desktop rebuild:native
yarn dev:desktop
```

`rebuild:native` 把 `better-sqlite3` 编译到当前 Electron 的 ABI；升级 Electron 后需要重新执行。

### 桌面端命令行

- `--portable`：把数据写到程序旁的 `data/`（任何平台；在可执行文件旁放一个 `portable` 文件等效）
- `--data-dir <path>`：把数据放到指定目录
- `--profile <name>`：在用户数据目录的 `profiles/<name>/` 下建独立测试档案
- `--clean`：启动前清空 `--profile` 或 `--data-dir` 指定的目录

把 `.nlgame` 作为命令行参数或双击打开时，安装成功后直接按默认启动方式进入游戏。非展台游戏窗口按 F12 或 Ctrl/Cmd+Shift+I 打开 DevTools，按 F5 或 Ctrl/Cmd+R 重新载入。

```sh
yarn build
yarn test
yarn typecheck
yarn measure:release
```

`measure:release` 读取 `apps/desktop/release` 下的安装包与解包目录，按体积预算核对并打印结果。

### Android

需要 JDK 17 与 Android SDK（platform 36）。APK 内置启动器页面和文案目录，先构建它们：

```sh
yarn build:packages
yarn workspace @narraleaf/player-launcher-ui build
cd apps/android
./gradlew :core:test :app:assembleDebug
```

调试版 APK 输出到 `apps/android/app/build/outputs/apk/debug/`。`:core` 的测试在 JVM 上直接读 `fixtures/`，不需要模拟器。

## 相关仓库

- [NarraLeaf Studio](https://github.com/NarraLeaf/NarraLeaf-Studio)：编辑器，P1 在此新增 `player` 导出目标
- [Studio-Shell](https://github.com/NarraLeaf/Studio-Shell)：Android/iOS WebView 壳模板的参考实现

许可证：MPL-2.0
