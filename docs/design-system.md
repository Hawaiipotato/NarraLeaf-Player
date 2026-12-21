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

Android 原生资源拿不到 CSS 变量，accent 是受控重复：`apps/android/app/src/main/res/values/themes.xml` 的亮色 `android:colorAccent`（`#2D768A`，对应 `--nl-primary-ink`）、`values-night/themes.xml` 的暗色 `android:colorAccent`（`#40A8C4`，对应 `--nl-primary`）与 `values/colors.xml` 的 `launcher_icon_leaf`（`#40A8C4`）。修改 accent token 时必须同步这几处，不要只改一处。

## 2. 颜色 token

语义 token 与 Studio 完全一致，值定义在 `packages/launcher-ui/src/styles.css`。

| Token | 暗色 | 亮色 | 用途 |
|---|---|---|---|
| `--nl-primary` | `#40a8c4` | 同值 | 品牌锚点、主按钮填充 |
| `--nl-primary-ink` | `#40a8c4` | `#2d768a` | 画在表面上的强调色文字、发丝线与焦点圈 |
| `--nl-on-primary` | `#0f1115` | 同值 | 压在实心强调色上的字 |
| `--nl-surface-canvas` | `#05060a` | `#d7dbe2` | 最深底 |
| `--nl-surface-sunken` | `#0b0d12` | `#e3e6ec` | 下沉区 |
| `--nl-surface` | `#0f1115` | `#eef0f4` | 启动器页面 |
| `--nl-surface-raised` | `#1e1f22` | `#f8f9fb` | 卡片、菜单、模态 |
| `--nl-surface-overlay` | `#22242a` | `#ffffff` | 浮层、模态页脚 |
| `--nl-fg` | `#eef1f5` | `#1b2129` | 主文字 |
| `--nl-fg-muted` | `#9aa3ae` | `#505a68` | 次要文字、标签 |
| `--nl-fg-subtle` | `#8993a1` | `#5c6776` | 元信息、辅助文字 |
| `--nl-edge` / `-subtle` / `-strong` | 白 10% / 5% / 20% | 墨 13% / 7% / 22% | 边框与分隔线 |
| `--nl-fill` / `-subtle` / `-strong` | 白 10% / 5% / 20% | 墨 8% / 4% / 14% | 半透明填充与 hover |
| `--nl-danger` | `#da6958` | `#ac4939` | 删除、失败等状态文字 |
| `--nl-danger-solid` / `--nl-on-danger` | `#b2483b` / `#ffffff` | `#ac4939` / `#ffffff` | 实心危险按钮及其文字 |
| `--nl-success` | `#6db094` | `#3b725b` | 运行中、成功 |
| `--nl-warning` | `#ccaa5c` | `#7f672e` | 提醒 |

`edge` 只用于 `border`，`fill` 只用于 `background`。游戏磁贴里的图片遮罩、模态背板与阴影属于 Studio 明文列出的例外，保持硬编码。

## 3. 实现方式

启动器和 Studio 用同一套技术栈：Tailwind 3、`cn()`（clsx + tailwind-merge）、lucide 图标。`packages/launcher-ui/tailwind.config.js` 从 Studio 的配置复制，工具类同名同值（`bg-surface-raised`、`text-fg-muted`、`border-edge`、`bg-fill`、`text-2xs`、`font-normal` = 300）。组件里只写工具类，`styles.css` 只放 token 值、主题切换和少数文档级规则（焦点、滚动条、拖动区）。

`src/ui/` 是从 Studio `lib/components/elements` 移植的基础件，类名与 Studio 保持一致：

| 文件 | 内容 |
|---|---|
| `controls.tsx` | `Button` / `IconButton`、`Input`、`Select`（原生 select 套 Studio 触发器外观）、`Badge`、`InfoField`、`dialogFooterButtonClass`、尺寸刻度与 `TEXT` 文字层级 |
| `Switch`（`controls.tsx`） | Studio 的开/关切换：开启时轨道用 70% 主色，禁用时仍能看出当前状态 |
| `Modal.tsx` | Studio `Modal` 的布局、配色与动效 |
| `ContextMenu.tsx` | Studio 菜单：`px-3 py-1.5 text-sm` 行，悬停与键盘焦点同一种 `bg-fill`；`aria-activedescendant` 向读屏暴露当前项，支持 Home / End / 方向键 / Tab / Esc；`submenu` 项在行旁展开二级面板，右侧放不下时翻到左侧 |
| `BottomSheet.tsx` | 手机布局的底部面板 `BottomSheet` 与菜单形态 `MenuSheet`：scrim、返回、Esc 和下拖关闭 |
| `Tooltip.tsx` | `data-tip` 提示，替代原生 `title`；悬停与键盘 focus / blur 都会显示和隐藏；`data-tip-side` 支持 top / bottom / left / right，空间不足时翻到对侧 |
| `Toasts.tsx` | Studio 通知卡：`surface-overlay`、左侧 2px 类型色条 |

所有 portal 对话框（`Modal`、`FullPage`、`BottomSheet`、`MenuSheet`）共用 `ui/dialogLayer.ts` 的层栈：只有顶层接收 Escape 与 Tab，其他 body 子节点标为 `inert`，关闭顶层后恢复焦点。

新写组件先在 Studio 找对应件照搬类名，不要自造颜色、圆角或字号。

在浏览器里改界面：`yarn workspace @narraleaf/player-launcher-ui dev`。页面没有宿主时会装上 `src/dev/mockLauncher.ts` 的内存数据（只在开发构建里）；`?empty` 看空库，`?platform=windows` 看非 macOS 的窗口框架，`?static` 以关闭动态磁贴的状态启动，`?saves-missing` 看自定义存档目录不可用时的设置页。

## 4. 形状与尺寸

| 场景 | 值 |
|---|---|
| 控件、卡片、磁贴 | `rounded-md` |
| 浮层（模态、菜单、提示、通知） | 模态与通知 `rounded-lg`，菜单与提示 `rounded-md` |
| 控件高度 | `sm` 28px / `md` 36px / `lg` 40px，用 `min-h-*` |
| 图标按钮 | 同一刻度的正方形 |
| 模态宽度 | `sm` 500px、`md` 512px、`lg` 672px、`xl` 896px |

同一行控件传同一个 `size`，不要再手钉高度。

### 移动端触控布局

手机布局按触控目标排，下面是已登记的刻度例外；桌面布局仍用上面的 28/36/40 与 §5 的 14px item，不随这些值放宽：

| 场景 | 值 |
|---|---|
| AppBar 高度 | 56px |
| AppBar 标题 | 18px medium |
| AppBarButton | 48px 正方形 |
| BottomSheet 返回行、菜单行 | 48px 行高，16px 文字 |
| TouchRow（手机设置项） | 56px 行高，16px 标签 |
| 手机导入 FAB | 56px |
| 触屏图标按钮、分组操作、Toast 关闭 | 48px 正方形（图标视觉尺寸不变） |

这些值只属于手机布局。桌面页面、菜单与模态继续使用控件刻度（28/36/40）和 page 密度的 item，不用触控值反推桌面尺寸。


## 5. 文字层级与交互态

采用 Studio 的 page 密度（`TEXT`）：title 16px semibold，section 14px semibold，item 14px，label 12px `fg-muted`，meta 12px `fg-subtle`；最小字号 `text-2xs`（11px）。title、section、item 一律 `text-fg`。

- hover：行与图标按钮 `hover:bg-fill`；卡片提一档边框与填充。
- focus：原生控件的 outline 被全局清掉，改用 `focus:border-primary`；需要可见焦点圈的用 `.nl-focus-ring`。
- selected：侧栏当前项 `bg-fill text-fg`；菜单里的值项画勾。
- disabled：`disabled:opacity-50 disabled:cursor-not-allowed`。
- 动效：小交互 `duration-150`，浮层 200ms（`animate-fade-in` / `animate-scale-in`）。`prefers-reduced-motion` 下压到 0.01ms。
- 媒体例外：封面、遮罩、模态背板、封面上的状态角标保留硬编码深色，不跟随主题。
- 媒体排版例外：小磁贴的首字用 `text-[2.5rem]`，随磁贴尺寸取字号，不进文字层级；图标变体的首字下限 11px，随容器按 `max(11px, 0.6em)` 缩放。
- 功能性等宽文本例外：发行者指纹用 `tracking-wide` 拉开字符间距，便于逐字核对，不属于正文排版。

### 游戏内展台 overlay

展台 overlay（退出密码、空闲倒计时、清理进度、静音提示）注入游戏页面的 closed shadow root，拿不到启动器的 CSS 变量，因此 `apps/desktop/src/preload/game.ts` 的 `OVERLAY_CSS` 直接写与 §2 表格相等的字面值：面板 `#22242a`（`surface-overlay`，平涂）、文字 `#eef1f5` / `#9aa3ae` / `#8993a1`、白色 10% / 20% 的边框与 5% / 10% 的填充、主色 `#40a8c4` 配深色 `#0f1115` 按钮文字、警示 `#ccaa5c`、危险文字 `#f09586`。圆角用浮层 8px、控件 6px，控件高度 36px，字号只用 16 / 14 / 12 / 11。

overlay 的模态状态（退出、空闲、清理）把游戏页面其余 body 子节点设为 `inert`，将 Tab 焦点限制在面板内，关闭后恢复打开前的焦点。overlay 常暗，叠在游戏画面上，不跟随启动器的亮暗主题：这是已登记的主题例外。倒计时数字保留 48px，作为展台 overlay 的主信息展示例外；除此之外 overlay 不另立字号。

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
- 游戏库：头部是无边框搜索框和主按钮「导入游戏」。下面是自上而下排列的分组，每组一个标题加一张磁贴网格。网格是 60px 的正方形格子、8px 间距、`grid-auto-flow: row dense`，不同尺寸混排时由小磁贴填补空位。搜索时不分组，只平铺匹配的磁贴，并关闭拖动排序。
- 磁贴尺寸：小 1×1、中 2×2、宽 4×2、大 4×4（格），右键菜单「磁贴大小」切换。新装的游戏有宽幅图时默认宽，否则默认中。小磁贴只画图标，名字放在提示里；触屏布局没有悬停提示，改为在底部渐变遮罩上显示一行截断的名字。
- 磁贴画面：图铺满磁贴，名字写在底部的深色渐变遮罩上。磁贴与封面一样属于媒体例外，颜色不跟随主题。中磁贴与大磁贴优先用大幅图，宽磁贴优先用宽幅图；都没有时用强调色渐变加图标或首字。大磁贴没有大幅图时退回宽幅图并 `object-cover`，两侧会被裁切；这属于媒体例外，游戏作者应把主体放在画面中间。悬停时边框提一档并叠一层白色 6% 的提亮，按下缩到 97%。桌面端中及以上尺寸右上角有悬停显示的 `⋮`，与右键打开同一菜单；触屏端所有尺寸右上角都常驻 48px 的更多操作按钮，不能只依赖长按。运行中的磁贴边框用成功色，中及以上尺寸左上角有「正在运行」角标，小磁贴改为右上角圆点。
- 动态磁贴：中及以上尺寸、玩过或有存档台词的磁贴会定时翻面（图面 7 秒，信息面 4.5 秒，600ms 上滑）。信息面写上次游玩时间、最新存档的说话人与台词、标题。每块磁贴按 gameId 错开首次翻面，避免整屏同时翻转。悬停时停在当前面；`prefers-reduced-motion` 或设置里关闭「动态磁贴」时只显示图面。
- 分组：标题点一下原地改名，回车或失焦提交，Esc 取消。没有名字的分组显示「未命名分组」；只有一个分组时这行字只在悬停时出现。标题右侧 `⋯` 菜单有重命名、上移、下移。分组变空后自动消失，不需要手动删除。
- 拖动：磁贴拖到另一块磁贴的左半或右半，插入它前面或后面，用 2px 主色竖条提示落点；拖到分组网格的空白处表示放到该组末尾；拖动时列表底部出现虚线框「拖到这里新建分组」。右键菜单「移到分组」提供同样的操作，包括新建分组，新建后直接进入改名。
- 布局数据：`@narraleaf/player-launcher-protocol` 的 `LibraryLayout`（分组 → 磁贴 gameId 与尺寸）。UI 用同一个包里的纯函数（`moveTile`、`resizeTile`、`renameGroup`、`moveGroup`）算出新布局整份发给宿主，宿主用 `normalizeLayout` 按已安装的游戏校正后保存，四端共用这套规则。
- 空库：Studio 的欢迎块，标题、一行说明、一个方形操作块，下方一行拖放提示。
- 设置：页面而不是模态，与 Studio 设置窗口同样的行：左边名称和一句说明，右边 `w-56` 控件列。「数据」下的「存档位置」一行，控件列竖排「更改…」「打开文件夹」，自定义时再加一个 ghost 按钮「恢复默认」；路径写在行下方，目录不可用或有游戏在运行时用警告色写一句原因。
- 存档管理、游戏信息：`Modal`，底栏左边是次要操作，右边是「完成」。
- 游戏信息里的「发行者签名」：已签名时标签旁是 `success` 色的盾牌与「已签名」，下面是完整指纹（等宽、可选中、可复制）和一行「可与发行者公布的指纹核对」；未签名时是 `fg-subtle` 的问号盾牌与「未签名」，再加一行说明。未签名不是错误，不用 `danger`/`warning`。
- 签名相关的安装警告（换钥、去掉签名、借用已签名的发行者 ID）是宿主原生对话框，默认按钮是「取消」。
