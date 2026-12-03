# 进度传递 v1

同一作品的两个版本（例如体验版与正式版）通常有不同的 gameId，因此存档互相读不到——这是有意的。作者需要携带的不是存档，而是一份小的、显式的「玩家有什么」：持久化变量、停在哪一场、看过哪些场景。作者用两个蓝图节点决定何时导出、何时导入。

这份文档和 Studio 的 `gameProgressFile.ts` 是同一份格式；同一作品无论由 Studio 桌面目标打包还是由 Player 安装，读写的是同一个文件。

## 文件

| 平台 | 路径 |
|---|---|
| Windows | `%APPDATA%\NarraLeaf\progress\<progressKey>.json` |
| macOS | `~/Library/Application Support/NarraLeaf/progress/<progressKey>.json` |
| Linux | `$XDG_DATA_HOME/NarraLeaf/progress/<progressKey>.json`；`XDG_DATA_HOME` 未设置或为相对路径时用 `~/.local/share/NarraLeaf/progress/<progressKey>.json` |

- 目录不在任何一端的 userData 下：两个版本的 userData 正是它们不共享的东西。
- 桌面便携模式不改变进度目录。进度文件的意义是跨版本共享，跟着 portable 目录走反而读不到另一版写的文件。
- 文件名由 `progressKey` 机械映射，扩展名固定 `.json`。
- 写入用临时文件 + rename 原子替换；读取时先解析再校验。
- 移除游戏不删除进度文档：它属于作品，不属于某一次安装。

## progressKey

- 来自安装包的 `pack.json` 的 `progressKey` 字段；缺失表示「这个构建不支持进度传递」，两个方向都返回失败，宿主不猜一个 key。
- **不接受游戏 JS 传入的 key**。宿主按「这个游戏窗口装的是哪个包」判定，否则 `progress.write` 就成了写入其他作品文档的通道。
- key 必须能安全地作为一个文件名：非空、不超过 200 字符、不以 `.` 开头、不含 `/`、`\`、控制字符和 Windows 非法字符、不以点或空格结尾。不合规的 key 按缺失处理。
- key 在作品级别稳定，不随体验版覆盖 `identifier` 而变；这是同一作品的两个版本能读到同一文件的原因。

## 文档

```json
{
  "schemaVersion": 1,
  "progressKey": "com.example.sablehours",
  "writtenAt": "2026-12-03T00:00:00.000Z",
  "storyId": "story-1",
  "savedVariables": { "points": 3 },
  "persistentVariables": { "seen": true },
  "anchor": { "sceneId": "scene-2", "sceneRuntimeName": "第二章" },
  "visitedSceneIds": ["scene-1", "scene-2"]
}
```

- `schemaVersion` 必须精确匹配；更高版本拒绝，不降级读取。
- `anchor` 为 `null` 表示没有进行中的剧情，但持久化变量仍可携带。
- `savedVariables`、`persistentVariables` 以变量的 `storageKey` 为键，跨版本重命名仍能落位。
- 这是明文 JSON，不加密、不签名。它的用途就是让读不到对方存档的版本仍能读它。

## Host API

| 方法 | 参数 | 结果 |
|---|---|---|
| `progress.read` | — | `PlayerProgressImportResult` |
| `progress.write` | `PlayerProgressExportRequest` | `PlayerProgressExportResult` |

能力字符串：`progress.transfer`。

结果里的 `outcome` 区分三种情况：

- `missing`：文件不存在。这是「从未导出过」的正常状态，不是错误。
- `found`：读到并校验通过。
- `failed`：读不了、解析失败、版本更高，或文档属于另一个作品。`write` 只有 `written` / `failed`。

`write` 的请求只包含游戏知道的事实（`storyId`、变量、锚点、已访问场景）；`progressKey`、`schemaVersion`、`writtenAt` 由宿主写入。宿主用写入时刻的 ISO 时间覆盖 `writtenAt`。

## 兼容

- 新增可选字段不升 `schemaVersion`；字段含义变化或读取端无法安全忽略的结构变化必须升。
- Player 的 `progress.*` 是 Host API v1 的加法扩展；旧 Host 返回 `unsupported`，`player.js` 转成 `failed`，作者的失败分支照常工作。
- 与 Studio 的桌面构建共用路径和文档格式；因此同一玩家在 Studio 打包的桌面版与 `.nlgame` 之间可以继续携带进度。
