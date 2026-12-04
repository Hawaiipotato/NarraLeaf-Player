# 夹具

三端读取器（TS / Kotlin / Swift）都读这里的三份包。它们是**字节级契约**：改动其中任何一份都必须同步 `packages/package-format/src/package.test.ts` 里的 sha256。

| 文件 | 由谁生成 | 用途 |
|---|---|---|
| `minimal.nlgame` | `packages/package-format` 的 `writePlayerPackage` | 最小包：manifest、入口、一个资源 |
| `minimal-signed.nlgame` | 同上，`writePlayerPackage({ signingKey })` | 与 `minimal.nlgame` 正文相同、带发行者签名；公钥 `pGny6KCTG4UXFKjDZWyMNRVumbGfD-Icc0hEV3Z5wI8`，指纹 `B692 B234 BEE2 409D 105C 1BD0 E4F9 7B06` |
| `studio-export.nlgame` | NarraLeaf Studio 的 `packagePlayerGame`（P1 导出管线） | 证明 Studio 写出的包能被 Player 读取器接受 |

`minimal/` 是 `minimal.nlgame` 的源目录。重新生成：

```sh
yarn build
node --input-type=module -e "import { writePlayerPackage } from './packages/package-format/dist/node.js'; await writePlayerPackage({ sourceDir: 'fixtures/minimal', packagePath: 'fixtures/minimal.nlgame', createdAt: '2026-01-01T00:00:00.000Z' })"
```

`minimal-signed.nlgame` 的私钥生成后即丢弃，没有进仓库：夹具不需要重签，只需要被校验。要换一份签名夹具，用新钥匙重新生成并同步测试里的公钥、指纹与 sha256。

Kotlin/Swift 读取器应同时跑正常包与测试里构造的坏包（截断、篡改一个字节、路径穿越、大小写冲突、换掉签名公钥、未知签名算法），不要只读正常包。

## 存档夹具

`saves/desktop.nlsave` 由桌面端自己的 `SaveStore` 写出（`apps/desktop/scripts/save-fixture.ts`），其他端的读取器拿它验证「桌面写的存档我能读」。内容：`@narraleaf/fixture` 的两个槽位（`slot-1` 带 PNG 截图、兼容戳、`playtimeSeconds: 754.5`、用户 metadata 和中日文台词；`@autosave.0` 只有台词）以及两条持久化键值。SQLite 文件里带时间戳，字节不稳定，测试只比内容。

```sh
node apps/desktop/scripts/save-fixture.mjs write fixtures/saves/desktop.nlsave
node apps/desktop/scripts/save-fixture.mjs read <某个 .nlsave> [gameId]   # 用桌面读取器检查别的端写出的文件
```

脚本用 Electron 自带的 Node 运行（`better-sqlite3` 在 `rebuild:native` 之后按 Electron ABI 编译）。
