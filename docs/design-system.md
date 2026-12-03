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

## 3. 实现方式

启动器和 Studio 用同一套技术栈：Tailwind 3、`cn()`（clsx + tailwind-merge）、lucide 图标。`packages/launcher-ui/tailwind.config.js` 从 Studio 的配置复制，工具类同名同值（`bg-surface-raised`、`text-fg-muted`、`border-edge`、`bg-fill`、`text-2xs`、`font-normal` = 300）。组件里只写工具类，`styles.css` 只放 token 值、主题切换和少数文档级规则（焦点、滚动条、拖动区）。

`src/ui/` 是从 Studio `lib/components/elements` 移植的基础件，类名与 Studio 保持一致：

| 文件 | 内容 |
|---|---|
| `controls.tsx` | `Button` / `IconButton`、`Input`、`Select`（原生 select 套 Studio 触发器外观）、`Badge`、`InfoField`、`dialogFooterButtonClass`、尺寸刻度与 `TEXT` 文字层级 |
| `Modal.tsx` | Studio `Modal` 的布局、配色与动效 |
| `ContextMenu.tsx` | Studio 菜单：`px-3 py-1.5 text-sm` 行，悬停与键盘焦点同一种 `bg-fill` |
| `Tooltip.tsx` | `data-tip` 提示，替代原生 `title` |
| `Toasts.tsx` | Studio 通知卡：`surface-overlay`、左侧 2px 类型色条 |

新写组件先在 Studio 找对应件照搬类名，不要自造颜色、圆角或字号。

在浏览器里改界面：`yarn workspace @narraleaf/player-launcher-ui dev`。页面没有宿主时会装上 `src/dev/mockLauncher.ts` 的内存数据（只在开发构建里）；`?empty` 看空库，`?platform=windows` 看非 macOS 的窗口框架。

## 4. 形状与尺寸

| 场景 | 值 |
|---|---|
| 控件、卡片、磁贴 | `rounded-md` |
| 浮层（模态、菜单、提示、通知） | 模态与通知 `rounded-lg`，菜单与提示 `rounded-md` |
| 控件高度 | `sm` 28px / `md` 36px / `lg` 40px，用 `min-h-*` |
| 图标按钮 | 同一刻度的正方形 |
| 模态宽度 | `sm` 500px、`md` 512px、`lg` 672px、`xl` 896px |

同一行控件传同一个 `size`，不要再手钉高度。

## 5. 文字层级与交互态

采用 Studio 的 page 密度（`TEXT`）：title 16px semibold，section 14px semibold，item 14px，label 12px `fg-muted`，meta 12px `fg-subtle`；最小字号 `text-2xs`（11px）。title、section、item 一律 `text-fg`。

- hover：行与图标按钮 `hover:bg-fill`；卡片提一档边框与填充。
- focus：原生控件的 outline 被全局清掉，改用 `focus:border-primary`；需要可见焦点圈的用 `.nl-focus-ring`。
- selected：侧栏当前项 `bg-fill text-fg`；菜单里的值项画勾。
- disabled：`disabled:opacity-50 disabled:cursor-not-allowed`。
- 动效：小交互 `duration-150`，浮层 200ms（`animate-fade-in` / `animate-scale-in`）。`prefers-reduced-motion` 下压到 0.01ms。
- 媒体例外：封面、遮罩、模态背板、封面上的状态角标保留硬编码深色，不跟随主题。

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

照 Studio 启动器（`NavigationLayout`）排：

- 窗口无边框。左侧 240px 侧栏铺 `fill-subtle`，右侧顶部 40px 标题条 `surface-sunken`。macOS 的红绿灯落在侧栏顶部 40px 拖动区里；Windows / Linux 用原生窗口按钮叠在标题条右端，颜色随主题由主进程更新。
- 侧栏：产品标记与版本号，分隔线，「游戏库」，「最近游玩」最多 5 个（点一下按默认方式启动，右键同磁贴菜单），底部「设置」。
- 游戏库：头部是无边框搜索框和主按钮「导入游戏」，下面是 `minmax(220px, 1fr)` 自适应网格，间距 16px。
- 磁贴：上面 16:9 封面，下面在主题表面上写标题和一行事实（作者 · 上次游玩 · 存档数），文字不压在图上。悬停时封面上显示这次点击会用的启动方式；右下角 `⋮` 与右键打开同一菜单。运行中的磁贴边框用成功色，封面左上角有「正在运行」角标。
- 空库：Studio 的欢迎块，标题、一行说明、一个方形操作块，下方一行拖放提示。
- 设置：页面而不是模态，与 Studio 设置窗口同样的行：左边名称和一句说明，右边 `w-56` 控件列。
- 存档管理、游戏信息：`Modal`，底栏左边是次要操作，右边是「完成」。
