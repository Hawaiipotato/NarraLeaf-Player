# `.nlgame` 游戏包格式 v1

Player 只消费**编译后的产物**，不读 `.nlspkg` 工程包。`.nlgame` 是 Studio 导出、Player 安装的容器；它和 `.nlspkg` v2 共享「正文首尾相接 + 尾部索引」的思路，但 magic、索引编码和完整性校验都不同，两种包不会被认错。

- 扩展名：`.nlgame`
- MIME：`application/vnd.narraleaf.game`
- 格式字符串：`narraleaf-player.game-package`
- 当前版本：1

## 字节布局

所有整数小端。

| 区间 | 内容 |
|---|---|
| `[0, 8)` | magic：ASCII `NLGAME\0`（7 字节）+ 格式版本号（1 字节） |
| `[8, bodyEnd)` | 文件正文，按索引顺序首尾相接，无填充 |
| `[bodyEnd, bodyEnd + n)` | UTF-8 JSON 索引 |
| `[bodyEnd + n, +4)` | uint32，索引字节长度 `n` |

正文从哪里开始、每个文件在哪个偏移，全部由索引里的 `size` 累加得出。写入端可以顺序流式写，不放不下整个包；读取端可以按偏移随机读一个文件，用来支撑音视频的 Range 请求。

## 索引

```json
{
  "format": "narraleaf-player.game-package",
  "version": 1,
  "gameId": "@mewbaka/my-game",
  "createdAt": "2026-12-02T00:00:00.000Z",
  "directories": ["assets", "assets/empty-folder"],
  "files": [
    { "path": "manifest.json", "size": 412, "sha256": "…64 hex…" },
    { "path": "index.html", "size": 1284, "sha256": "…" }
  ]
}
```

规则：

1. `format` 与 `version` 必须精确匹配；更大的 `version` 拒绝，并提示更新 Player。
2. `gameId` 必须符合 [game-id-and-save.md](./game-id-and-save.md) 的格式。
3. `files` 至少一项，必须包含根目录的 `manifest.json`。
4. 每个 `path` 是包内相对路径：`/` 分隔、无前导 `/`、无 `..` 或 `.` 段、无反斜杠、无 NUL、无盘符、无 Windows 保留名（`con`、`nul`、`com1` 等）、无结尾点或空格。
5. 所有路径（文件与目录）在**大小写不敏感**比较下必须唯一。`Assets/A.png` 和 `assets/a.png` 在 macOS/Windows 上会落成同一个文件，导出时就必须拒绝。
6. `sha256` 为小写十六进制 64 位。安装时逐文件校验。
7. 所有 `size` 之和必须精确等于正文长度；不符即拒绝，不尝试修补。
8. `L` 最大 16 MiB，文件数最大 100 000，单条路径最长 512 字节。超出由宿主拒绝，不分配无界内存。
9. `directories` 记录包内所有目录（含空目录）；读取端解包时逐个创建。它不参与正文长度计算，空目录靠它保留。

## manifest.json

位于包根，launcher 只读它就能画磁贴，不需要加载 `pack.json` 或编译游戏。

```json
{
  "schemaVersion": 1,
  "gameId": "@mewbaka/my-game",
  "title": "My Game",
  "author": "Mewbaka",
  "version": "1.0.0",
  "hostApi": 1,
  "capabilities": { "quickStart": true },
  "entry": "index.html",
  "icons": {
    "tile": "icons/tile.png",
    "wide": "icons/wide.png",
    "large": "icons/large.png"
  },
  "accentColor": "#40a8c4"
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `schemaVersion` | 是 | 当前为 1；更大的值拒绝 |
| `gameId` | 是 | 存档绑定它，发布后不可改 |
| `title` / `author` / `version` | 是 | 展示与更新判断；`version` 不参与语义比较 |
| `hostApi` | 是 | 游戏需要的 Host API major 版本 |
| `capabilities` | 是 | 作者声明，当前只有 `quickStart`；未知布尔键保留 |
| `entry` | 否 | 默认 `index.html`，必须是包内安全相对路径 |
| `icons` | 否 | 三档磁贴图；缺省时 launcher 用项目图标 + `accentColor` 生成 |
| `accentColor` | 否 | `#rrggbb` |

`manifest.json` 的 `gameId` 必须与索引一致。manifest 不允许声明 `gameId` 之外的包内路径段；所有路径同样受上面的路径规则约束。

## 包内必须存在的文件

容器读取器只要求 `manifest.json` 与 `manifest.entry`（默认 `index.html`）存在。安装宿主在落盘前还必须确认以下运行文件齐全，缺任一项即拒绝安装：

- `pack.json`（Studio 编译产物，游戏运行时读）
- `renderer.js`、`renderer.css`（游戏运行时，随包走）
- `player.js`（Host API 适配层）
- `plugin-api/`（ESM 插件 API 文件，如果游戏带插件）
- 其余 `assets/`、`plugins/` 原样携带

`missingPlayerRuntimeFiles()` 是这条规则的参考实现。Player 不执行包内任何安装脚本，不解压 symlink，不跟随包外路径。

## 安装与更新

1. 读 magic 与尾部索引，校验索引结构、路径与总长度。
2. 解包到 `<gameDir>/versions/<version>-<随机后缀>/tmp`，逐文件校验 sha256。
3. 全部通过后原子 rename 为正式版本目录。
4. 写 `current.json` 指针，再让 launcher 刷新。
5. 同一 `gameId` 的新包按「更新」处理；旧版本目录保留到下次启动清理，存档不动。
6. 安装失败删除临时目录，不触碰当前版本和存档。

## 兼容规则

- 新增可选字段不升版本。
- 字段含义变化、或读取端无法安全忽略的结构变化，必须升 `version`。
- 低版本 Player 遇到高版本包必须明确报「需要更新 Player」，不能尝试降级读取。
- v1 不接受加密包、压缩包、补丁包；这些是后续版本的事。

## 三端读取器

TS 实现见 `packages/package-format`。Kotlin/Swift 读取器必须实现同一套规则，并由 `fixtures/` 下的同一组包做往返测试：正常包、截断包、篡改一个字节、路径穿越、大小写冲突。

## Studio 的写入实现

P1 的导入管线在 Studio 仓的 `src/main/buildWorker/packagePlayerGame.ts`：它读取编译好的 Web 站点，覆盖 `manifest.json` 与 `index.html`，再按本规范写容器。它与 `packages/package-format` 由 `fixtures/studio-export.nlgame` 与同一组字节断言锁在一起；`@narraleaf/player-format` 发布后应改为直接依赖它，而不是继续维护两份写入代码。
