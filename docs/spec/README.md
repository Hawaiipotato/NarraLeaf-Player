# 契约目录

P0 最小集只固化 P1 立刻要用的三份契约。格式版本独立演进：包容器、manifest、Host API、存档 schema 各有自己的版本号。

| 文档 | 覆盖 | 实现 |
|---|---|---|
| [player-package.md](./player-package.md) | `.nlgame` 字节布局、索引、manifest、安装/更新、路径安全 | `packages/package-format`、`packages/host-protocol` 的 manifest；桌面安装管线在 `apps/desktop/src/main/library.ts` |
| [host-api-v1.md](./host-api-v1.md) | `window.__NL_PLAYER_HOST__`、方法表、错误码、origin 规则、启动方式 | `packages/host-protocol` 的 host-api；Electron 分发在 `apps/desktop/src/main/host-api.ts` |
| [game-id-and-save.md](./game-id-and-save.md) | gameId 规则、存档文件名、SQLite 表与导入导出 | `apps/desktop/src/main/save-store.ts` |

尚未覆盖、留给后续版本：包签名与发行者指纹、加密包、补丁包、动态磁贴、DLC。

界面规范见 [../design-system.md](../design-system.md)。
