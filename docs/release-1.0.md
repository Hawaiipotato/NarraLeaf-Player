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

1.0 的签名策略：macOS 使用项目自签证书，Windows 不签名，Android 使用项目 release keystore。

### macOS 自签证书

- `MAC_SIGNING_P12`：自签代码签名证书 `NarraLeaf Player Self-Signed`（证书与私钥，PKCS#12）的 base64 编码
- `MAC_SIGNING_P12_PASSWORD`：导出该 `.p12` 时设置的密码

仓库没有 Apple Developer ID，因此 1.0 不做 Apple 公证：应用会带上有效的项目签名，但首次打开仍会被 Gatekeeper 拦下，需要右键“打开”或在“系统设置 → 隐私与安全性”中放行。workflow 在 tag 构建时把证书导入临时 keychain、加入 codeSign 信任后，用 `NarraLeaf Player Self-Signed` 明确签名；缺少上述任一 Secret 时 tag 发布直接失败，不会发布未签名或 ad-hoc 签名的 macOS 资产。

如果以后获得了 Developer ID 与公证凭据，可另外配置：

- App Store Connect API：`APPLE_API_KEY_BASE64`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`
- Apple ID：`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`

workflow 检测到这些凭据时会额外启用 `stapler validate` 与 `spctl` 校验。

### Windows 未签名构建

1.0 没有 Windows 代码签名证书，NSIS 安装包和 portable exe 都是未签名产物，SmartScreen 会提示“未知发布者”，用户需选择“更多信息 → 仍要运行”。Release workflow 在 tag 构建时只校验产物数量与随包文档，不要求 Authenticode 签名。

如果以后拿到证书，可配置 `WIN_CSC_LINK` 与 `WIN_CSC_KEY_PASSWORD`（必须成对出现）；workflow 会自动启用签名并在发布前校验 Authenticode 状态为 `Valid`。

### Android 签名

正式 tag 发布要求以下 Secrets，缺少任一凭据时 Release workflow 必须失败，不能发布未签名 APK/AAB：

- `ANDROID_KEYSTORE_BASE64`：release keystore 的 base64 编码
- `ANDROID_KEYSTORE_PASSWORD`：keystore 密码
- `ANDROID_KEY_ALIAS`：签名密钥别名
- `ANDROID_KEY_PASSWORD`：签名密钥密码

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
8. 在 Windows 和 macOS 真实安装/解压验证首次启动、`.nlgame` 文件关联、导入、启动游戏、存档和退出。Windows 未签名产物需确认 SmartScreen 提示可通过“更多信息 → 仍要运行”继续；macOS 自签产物需确认右键“打开”后能启动，且 `codesign --verify --deep --strict` 通过。
9. 将 1.0 变更合入默认分支 `main` 后，触发 `Release` 的 `workflow_dispatch` dry-run；确认三平台产物都生成（已配置 Secrets 时 macOS 自签与 Android 签名在 dry-run 中也会生效，Windows 保持未签名）后再创建 `v1.0.0` tag。
10. 检查 GitHub Release 中同时存在 Windows、macOS、Android 资产，且版本号和文件名一致。

## 真机/模拟器人工验收

### Windows

- NSIS 安装、升级覆盖安装和卸载
- 首次运行 SmartScreen 提示后可通过“更多信息 → 仍要运行”继续
- portable exe 与程序旁 `portable` 标记
- `.nlgame` 双击文件关联
- 100%、125%、150%、200% DPI
- 深色、浅色和焦点环

### macOS

- 首次打开触发 Gatekeeper 提示后可通过右键“打开”（或系统设置 → 隐私与安全性 → 仍要打开）启动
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
- macOS 1.0 使用项目自签证书，未经过 Apple 公证，首次打开需右键“打开”或在“系统设置 → 隐私与安全性”中放行。
- Windows 1.0 安装包与 portable exe 未做 Authenticode 签名，SmartScreen 会提示未知发布者。
- macOS 自签证书与 Android release keystore 依赖发布 Secrets；缺少任一必需凭据时 tag 发布失败，只允许生成内部 dry-run 产物。
