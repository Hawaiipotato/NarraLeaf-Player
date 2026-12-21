# gameId 与 `.nlsave` 存档 v1

## gameId

格式：`@<发行者>/<游戏>`，例如 `@mewbaka/my-game`。

- 每段只允许小写字母、数字和 `-`；首尾不能是 `-`；每段 1–63 字符。
- `<游戏>` 默认取工程已有的 `identifier`（`.nlproj` 必填、建好后不可改）。
- `<发行者>` 来自项目设置新增的「发行者 ID」，默认按 `metadata.author` 转 slug，作者可以改；导出前必须确认。
- 同一个 gameId 是同一个游戏，无论版本号。发布后不可修改：存档、磁贴、更新判断都绑定它。
- App Tag（体验版等）如果覆盖了 `identifier`，自然得到不同的 gameId 和不同的存档文件，与现有语义一致。
- 跨版本继承进度仍由 `pack.progressKey` 负责，不由 gameId 负责。

### 冲突

没有中心注册表，宿主不阻止别人冒用 gameId。安装一个 gameId 相同但发行者信息不同的包时，弹窗让用户选「替换」或「取消」。包带发行者签名时，宿主按 gameId 记住签名公钥，换钥或去掉签名都会警告，见 [player-package.md](./player-package.md#发行者签名可选) 的「首次信任」。

### 文件名

存档文件名由 gameId 机械映射：

```
<发行者>__<游戏>.nlsave
```

`@` 不进入文件名，`/` 变成 `__`。例：`@mewbaka/my-game` → `mewbaka__my-game.nlsave`。

## 存档文件

每个游戏一个 SQLite 文件，文件内同时记录 gameId。选 SQLite 是因为游戏每 5 秒自动存档、每档带约 50–150 KB 截图：JSON 单文件每次都要整文件重写，SQLite 能局部更新、原子提交，而且仍然是一个文件。

### 文件头

```sql
PRAGMA application_id = 0x4E4C5356; -- "NLSV"
PRAGMA user_version = 1;            -- schema 版本
PRAGMA journal_mode = DELETE;       -- 保证用户看到的始终是一个 .nlsave
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
```

`application_id` 让读取端在打开前就能区分「这不是存档」和「存档损坏」。`user_version` 是迁移入口。

**不用 WAL**：WAL 会生成 `-wal`/`-shm` 旁文件。iOS 的「文件」App 会把 `Documents/Saves` 暴露给用户，用户手动拷走 `.nlsave` 时不会带上旁文件，最近几次自动存档就丢了。导出用 `VACUUM INTO`，运行中也能拿到一致快照。

### 表

```sql
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- schemaVersion / gameId / createdAt / lastPlayerVersion

CREATE TABLE slots (
  id              TEXT PRIMARY KEY,
  header_json     TEXT NOT NULL,  -- SaveHeader，含 line/speaker
  saved_game_json TEXT NOT NULL,  -- 引擎序列化结果，Player 不解释
  capture         BLOB,           -- 截图原始字节；无截图为 NULL
  capture_mime    TEXT,           -- image/png / image/jpeg / image/webp
  updated_at      INTEGER NOT NULL -- epoch 毫秒，UTC
);
CREATE INDEX slots_updated_at ON slots(updated_at DESC);

CREATE TABLE persistence (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);
```

- 时间戳统一为 INTEGER 毫秒，避免三端字符串格式差异；展示层自己转 ISO。
- JSON 一律 UTF-8 TEXT，不使用 SQLite JSONB，保持 Kotlin/Swift/TS 读取一致。
- `slots.id` 直接使用 Studio 的槽位 id，保留 `@autosave.N`、`@locale.restart` 等保留 id 的语义（见 `src/shared/types/saves.ts`）。
- `saved_game_json` 与 Studio 的 `RuntimeSaveFileRecord.savedGame` 同构；读取时仍要按不可信输入校验。
- `header_json` 由写入端从 `metadata` 派生，至少包含 `id`、`createdAt`、`updatedAt`、可选的 `compatibility` 与 `playtimeSeconds`；Player 额外写 `line` / `speaker`。

### 写入

每次自动存档一个事务：先写 `slots`（`INSERT … ON CONFLICT(id) DO UPDATE`），再更新 `updated_at`。宿主把同一游戏的写操作串行化，游戏侧不需要锁。

`capture` 从 Host API 的 data URL 解出 MIME 与字节；`saved_game_json` 直接存 JSON 文本。读回时把 `capture` 重新编码为 data URL 填进 `metadata.capture`，游戏侧看到的记录与 Studio 桌面/Web 端一致。

### 导出

```sql
VACUUM INTO '/path/to/export.nlsave';
```

`VACUUM INTO` 需要 SQLite ≥ 3.27。Android 10（API 29）及更早的系统 SQLite 不满足（API 29 自带 3.22，Android 11 起才是 3.28），所以 Android Player 使用随应用打包的 SQLite（`androidx.sqlite:sqlite-bundled`），minSdk 26，不依赖系统版本。iOS 15+ 与 Electron 38 自带的 SQLite 都满足。

导出后写入游戏名与时间作为建议文件名，并校验新文件可打开。

### 导入

1. 复制到临时目录，只读打开。
2. 校验 `application_id`、`user_version`、`integrity_check` 与 `meta.gameId`。
3. gameId 不一致直接拒绝；schema 版本更高提示更新 Player。
4. 备份当前存档（同样用 `VACUUM INTO`）。
5. 关闭当前连接，原子 rename 替换，重新打开。
6. 游戏运行中禁止导入；导入完成后刷新槽位列表。

### 位置

| 平台 | 路径 |
|---|---|
| Windows | `%APPDATA%\NarraLeaf Player\saves\`；exe 旁有 `portable` 标记文件时用 `PORTABLE_EXECUTABLE_DIR` 下的 `data\saves\` |
| macOS | `~/Library/Application Support/NarraLeaf Player/saves/`（不能放进 .app，会破坏签名） |
| Android | 应用私有目录下的 `files/saves/`；不可更改，通过系统文件选择器（SAF）导入导出 |
| iOS | `Documents/Saves/`，开启 `UIFileSharingEnabled` |

上表是默认位置。备份放在存档目录下的 `backups/`。

### 自定义存档目录（桌面端）

玩家可以在设置里把存档目录换到任意可写文件夹，例如同步盘或另一块磁盘。选择存在 `launcher-settings.json` 的 `savesDirectory`（绝对路径，缺省即默认位置），快照里以 `saveLocation` 报给启动器。

- **迁移**：更改或恢复默认时，把旧目录的全部 `.nlsave`（包括已移除游戏保留下来的存档）和 `backups/` 搬到新目录。分两步：先把每个文件以隐藏临时名复制到新目录并核对大小，任何一步失败就删掉临时文件，两边保持原样；全部复制成功后再在新目录内 rename 就位，最后删除旧文件。启动时清理中断留下的临时文件。迁移、启动清理、单档写入、导入导出和删除游戏存档都使用存档目录与 `backups/` 目录内的 `.nlplayer-lock` 合作锁；发现锁被另一实例占用时保留文件并报错，不继续修改。
- **冲突**：新目录里已有同名存档时只问一次：使用新位置的存档，或用当前存档替换。落选的一份改名为 `<stem>-relocated-<时间>.nlsave` 或 `<stem>-replaced-<时间>.nlsave` 放进新目录的 `backups/`，不删除任何数据。
- **限制**：有游戏在运行时不能更改。不能选游戏目录（更新时会整体替换）或当前的备份目录。
- **不可用**：自定义目录不存在时（磁盘未连接）不自动创建，以免在原处建出空目录、开始第二套存档。此时启动游戏会报错，设置页提示连接磁盘或改用其他位置；改用其他位置时没有可搬的文件，确认后直接切换。

## 验收

- 同一 `.nlsave` 在四端打开后槽位、截图、最后一句台词一致。
- 运行中导出，导出的快照能打开且不包含半次写入。
- 篡改一个字节或改 gameId 后导入必须失败。
- 自动存档连续写 100 次后文件仍只有一个，无旁文件。
