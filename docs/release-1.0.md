# NarraLeaf Player 1.0 发布说明

## 更新策略

NarraLeaf Player 1.0 **不包含应用内自动更新、后台下载或强制升级**。用户通过 GitHub Releases 手动下载并安装新版本。

- 设置页只显示当前版本和平台，不检查更新服务器。
- 发布说明必须写清存档兼容性、支持平台和已知限制。
- 从 Beta/开发版本升级前，建议先导出重要存档备份。
- 后续版本如加入自动更新，必须另行实现更新源、签名验证、失败回退和迁移测试，不能复用 1.0 的手动更新假设。

## 1.0 支持范围

| 平台 | 架构 | 发布产物 | 最低版本 |
|---|---|---|---|
| Windows | x64 | NSIS 安装包、portable exe | Electron 38 支持的 Windows 版本 |
| macOS | Apple Silicon | DMG、ZIP | Electron 38 支持的 macOS 版本 |
| Android | universal APK（arm64-v8a / armeabi-v7a / x86 / x86_64） | 已签名 release APK、AAB | Android 8.0 / API 26 |

1.0 不发布 Linux、iOS、Windows ARM64 或 macOS Intel 产物。它们可以继续使用源码构建，但不在正式 Release 资产范围内。

## GitHub Actions 发布凭据

正式 tag 发布要求以下 Secrets。缺少任一必需凭据时，Release workflow 必须失败，不能发布未签名资产。

### macOS 签名和公证

- `MAC_CSC_LINK`：Developer ID Application 证书的 base64 或可下载链接
- `MAC_CSC_KEY_PASSWORD`：证书密码
- 公证二选一：
  - App Store Connect API：`APPLE_API_KEY_BASE64`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`
  - Apple ID：`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`

### Windows 签名

- `WIN_CSC_LINK`
- `WIN_CSC_KEY_PASSWORD`

### Android 签名

- `ANDROID_KEYSTORE_BASE64`
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`
- `ANDROID_KEY_PASSWORD`

不要把证书、keystore 或密码提交到仓库或写进发布说明。轮换凭据后要同时记录受影响版本。

## 发布检查表

1. 确认工作区没有未提交的 tracked 修改；不要提交 `.claude/` 和审计截图等本地资料。
2. 运行 `yarn version:check`，确认根目录、desktop、workspace packages、Android `versionName` 都是 `1.0.0`，且 `apps/android/version-history.json` 的 `versionCode` 单调递增并与 Gradle 当前值一致。
3. 运行 `yarn typecheck`、`yarn style:ratchet`、`yarn test`。
4. 构建桌面端和 launcher UI，运行桌面 packaged smoke：
   - 打包 Electron 能加载 `better-sqlite3`
   - 真实打包应用能启动并挂载交互式启动器
5. 运行 `yarn measure:release`，超过 100 MiB 压缩包、250 MiB macOS 解包目录或 300 MiB Windows/Linux 解包目录必须失败。
6. 运行 Android `:core:test :app:lint :app:assembleRelease :app:bundleRelease`，并验证 APK 使用 release 证书签名。
7. 在已连接的 Android 模拟器或真机运行 `yarn smoke:android <apk> --fresh --screenshot /tmp/player-android.png`，再人工验证导入游戏、启动游戏、存档、重启恢复和返回键。
8. 在 Windows 和 macOS 真实安装/解压验证首次启动、`.nlgame` 文件关联、导入、启动游戏、存档和退出。
9. 将 1.0 变更合入默认分支 `main` 后，触发 `Release` 的 `workflow_dispatch` dry-run；确认三平台产物都生成后再创建 `v1.0.0` tag。
10. 检查 GitHub Release 中同时存在 Windows、macOS、Android 资产，且版本号和文件名一致。

## 真机/模拟器人工验收

### Windows

- NSIS 安装、升级覆盖安装和卸载
- portable exe 与程序旁 `portable` 标记
- `.nlgame` 双击文件关联
- 100%、125%、150%、200% DPI
- 深色、浅色和焦点环

### macOS

- 首次打开通过 Gatekeeper
- DMG 拖入 Applications 后启动
- `.nlgame` 文件关联
- 红绿灯、拖动区、全屏与展台退出组合键
- 原生打开/保存/冲突对话框

### Android

- API 26、30、35
- 首次启动、系统返回和预测性返回手势
- 外接键盘焦点、TalkBack、长按/可见更多菜单
- 文件选择器导入 `.nlgame`、`.nlsave`
- SAF 导出成功提示与 limited durability 风险提示
- 强制浅色/深色主题和系统字体缩放
- 外部 Intent 打开 `.nlgame`

## 已知限制

- 1.0 使用手动更新，没有应用内更新检查或后台下载。
- Android 不提供展台模式、拖放调整、在文件管理器中显示、移动存档目录、版本回滚或跨版本进度传递。
- Android 文件提供方可能无法识别 `.nlgame` 自定义 MIME 类型；应用内导入会校验内容。
- 发布包未包含自动崩溃上报或遥测；问题需通过 GitHub Issues 反馈。
- Android 的 SAF 提供方不保证文件在返回后已经持久化；导出结果会区分“已确认”和“有限持久性”，后者请稍后检查文件。
- 公开签名和 macOS 公证依赖发布 Secrets；缺少凭据时只允许生成内部 dry-run 产物，不允许创建正式 Release。
