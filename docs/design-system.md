# NarraLeaf Player 界面规范

启动器 UI 是四端共用的一份网页，视觉语言沿用 NarraLeaf Studio 的 `docs/design-system.md` 与 `docs/help-system.md`。本文只记录 Player 与 Studio 相同的部分和少数必要的差异，不另立一套 token。

## 1. 主题

主题只有一条链路：

```
设置 ▸ 外观 ▸ 跟随系统 / 浅色 / 深色
    → nativeTheme.themeSource
    → Chromium 翻转 prefers-color-scheme
    → styles.css 的 @media 覆盖 token
```

没有 `data-theme` 属性，没有 JS 监听 `matchMedia`。Electron 在 themeSource 变化时更新媒体查询的值但不派发 `change` 事件，任何 JS 镜像都会在第一次切换后失效。

窗口首帧背景在创建时按 `nativeTheme.shouldUseDarkColors` 取 `surface` 或亮色 `surface`，避免开启前的闪白或闪黑。

Studio 把亮色块限定在 `.nl-studio` 下，因为同一份 stylesheet 也打进游戏运行时，而游戏必须保持作者设定的外观。Player 的启动器文档不加载游戏代码，因此亮色块直接作用于 `:root`。

## 2. 颜色 token

语义 token 与 Studio 完全一致，值定义在 `packages/launcher-ui/src/styles.css`。

| Token | 暗色 | 亮色 | 用途 |
|---|---|---|---|
| `--nl-primary` | `#40a8c4` | 同值 | 品牌锚点、主按钮填充、焦点圈 |
| `--nl-primary-ink` | `#40a8c4` | `#2d768a` | 画在表面上的强调色文字与发丝线 |
| `--nl-on-primary` | `#ffffff` | 同值 | 压在实心强调色上的字 |
| `--nl-surface-canvas` | `#05060a` | `#d7dbe2` | 最深底 |
| `--nl-surface-sunken` | `#0b0d12` | `#e3e6ec` | 下沉区 |
| `--nl-surface` | `#0f1115` | `#eef0f4` | 启动器页面 |
| `--nl-surface-raised` | `#1e1f22` | `#f8f9fb` | 卡片、菜单、模态 |
| `--nl-surface-overlay` | `#22242a` | `#ffffff` | 浮层、模态页脚 |
| `--nl-fg` | `#eef1f5` | `#1b2129` | 主文字 |
| `--nl-fg-muted` | `#9aa3ae` | `#5a6472` | 次要文字、标签 |
| `--nl-fg-subtle` | `#6b7480` | `#707a87` | 元信息、辅助文字 |
| `--nl-edge` / `-subtle` / `-strong` | 白 10% / 5% / 20% | 墨 13% / 7% / 22% | 边框与分隔线 |
| `--nl-fill` / `-subtle` / `-strong` | 白 10% / 5% / 20% | 墨 8% / 4% / 14% | 半透明填充与 hover |
| `--nl-danger` | `#da6958` | `#ac4939` | 删除、失败 |
| `--nl-success` | `#6db094` | `#3b725b` | 运行中、成功 |
| `--nl-warning` | `#ccaa5c` | `#7f672e` | 提醒 |

`edge` 只用于 `border`，`fill` 只用于 `background`。游戏磁贴里的图片遮罩、模态背板与阴影属于 Studio 明文列出的例外，保持硬编码。

## 3. 形状与尺寸

| 场景 | 值 |
|---|---|
| 控件圆角（按钮、菜单项、卡片） | 6px（Studio `rounded-md`） |
| 浮层圆角（模态 8px；菜单 6px） | 8px / 6px |
| 磁贴 / 卡片圆角 | 6px |
| 普通控件高度 | 36px（`md`） |
| 紧凑控件 / 菜单行 | 28–30px（`sm`） |
| 图标按钮 | 36px 正方形，与同行控件等高 |
| 模态宽度 | 500px；宽版 896px |

同一行的按钮与选择框高度一致。磁贴按 16:9 排列，窄窗口降为 4:3 或单列。

## 4. 文字层级

采用 Studio 的 page 密度：

| 级别 | 字号 / 字重 | 用途 |
|---|---|---|
| title | 16px semibold | 窗口标题、模态标题 |
| section | 14px semibold | 设置分组、磁贴标题 |
| item | 14px regular | 列表主文字、字段值 |
| label | 12px regular，`fg-muted` | 字段名 |
| meta | 12px，`fg-subtle`；最小 11px | 时间、计数、说明 |

中文界面句末不加句号；英文提示句末加句号。三种语言的文案都由 catalog 提供。

## 5. 交互态

- hover：行与图标按钮使用 `--nl-fill`，卡片只改变边框到 `--nl-edge-strong`。
- focus：原生控件移除默认 outline，改用 `border-color: --nl-primary-ink`；磁贴与文字按钮保留可见焦点线。
- selected：强调色填充或左侧/底部强调线，不使用彩色底块。
- disabled：`opacity: 0.5`，光标 `not-allowed`。
- 动效：小交互 150ms，浮层 200ms。`prefers-reduced-motion` 下全部压到 0.01ms。

## 6. 文案与 i18n

文案规则以 Studio 的 `docs/help-system.md` 为准：

- 标签是名词短语，不加句号，不大写。
- 提示只写一句预期，不说实现机制，不说路线图，不写设计理由。
- 不用破折号（`—` / `——`）。
- 中文与日文界面句末不加句号；英文提示句末加句号。
- 不为占位或装饰加 badge / chip。

目录结构：

```
packages/launcher-i18n/src/
  en.ts        源语言，定义全部 key
  zh.ts        中文，satisfies LocaleMessages
  ja.ts        日文，satisfies LocaleMessages
  translator.ts  t / tn / Intl 格式化
  catalog.test.ts  parity、破折号、句末句号
```

UI 与主进程共用同一份 catalog。UI 用 `navigator.languages` 解析语言，主进程用 `app.getPreferredSystemLanguages()`，两边都落到 `en` / `zh` / `ja`，因此对话框、菜单和页面文案使用同一种语言。

`t("a.b.c")` 的 key 在编译期检查；`tn` 取复数形式。`catalog.test.ts` 要求 zh/ja 覆盖 en 的每个 key（复数 `.one` 除外），并检查破折号与句末句号。

## 7. 布局

- 顶栏：品牌标记 32px，标题 16px，副标题一行 meta；右侧导入按钮与设置图标。
- 游戏库：自适应磁贴网格，间距 12px，容器最大 1600px。
- 磁贴：图片或强调色生成的封面，底部遮罩上放标题与状态；运行中的磁贴用强调色边框和成功色圆点。
- 右键菜单：`surface-raised`、6px 圆角、268px 宽，分组标题用 11px `fg-subtle`，选中项画勾。
- 存档管理：宽版模态，槽位行由截图、标题、时间、最后一句台词组成；删除是两段式确认。
- 设置：分组用 1px 分隔线；多选项使用原生 `select`，不新造分段控件。
- 空状态：标题、一行说明、一个主操作按钮。
