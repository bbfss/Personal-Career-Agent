# 骑手招聘控制台 Design System

修改界面前先读本文件。控制台面向需要同时跟进多位骑手的招聘客服，整体视觉体系采用 **Chatwoot Next 设计系统**（浅色与深色两套配色均取自 `chatwoot/chatwoot` 开源主题 `_next-colors.scss` 与 `theme/colors.js`）+ **shadcn/ui（Radix UI + Tailwind CSS）** 统一组件规范，做到“Chatwoot 的皮肤 + 骑手招聘业务”。

## 核心视觉原则（7 条基线）

1. **底色与分区**：大面积纯白（`#FFFFFF`）；左侧导航栏仅略灰（`#FCFCFD`），各区域仅用 `1px` 浅灰分隔线（`#EAEAEC`）区分，不使用重阴影与粗边框。
2. **颜色克制**：全站只使用一种强调色——**Chatwoot 蓝**（`#2781F6` / 文字 `#086DE0`），仅用于选中标签、链接、主发送按钮和计数徽章；其余全部使用 Slate 中性灰阶。红（Ruby）、黄（Amber）、绿（Teal）只用于表达状态（紧急/删除、内部备注/警告、在线/已启用）。
3. **聊天气泡**：客户消息使用浅灰底（`#EEEFF2`），我方回复（AI / 人工）使用极浅蓝底（`#DAECFF`），内部备注使用浅黄底（`#FFE8B3`）；统一 `16px` 大圆角（贴边角 `4px`）、宽松内边距（`12px 16px`），时间与已读/锁图标以浅灰小字内嵌在气泡底部。
4. **字体与密度**：正文 `14–14.5px`，列表标题 `15px` 中粗，页面标题 `18–22px`，主文字使用深灰（`#1C2024`）而非纯黑；行距宽松、留白充足。
5. **图标与操作按钮**：统一使用 `lucide-react` 线性细图标（`16–18px`，`strokeWidth={1.75}`，默认灰色 `#60646C`）；辅助操作按钮使用浅灰圆角方块（`variant="secondary"`，`rounded-lg`），减少冗余描边按钮。
6. **卡片与输入框**：右侧分组卡片（Accordion）、聊天输入框与设置页分区均为大圆角（`12–16px`）、浅色 `1px` 边框、白底加极轻阴影（`0 1px 2px rgb(0 0 0 / 0.03)`）。
7. **整体气质**：干净、轻盈、现代；无渐变、无花哨徽章、无多余解释文案，每屏或每个表单区域仅保留一个实色主按钮。

## 颜色 Token（Chatwoot Next）

CSS 变量定义于 [index.css](src/index.css)，并在 [tailwind.config.ts](tailwind.config.ts) 映射为语义类。组件一律使用语义 token（`bg-background`、`text-foreground`、`text-muted-foreground`、`bg-primary` 等），禁止写死原始色值或手写 `dark:` 覆盖。

| 语义变量 | 浅色 (`:root`) | 深色 (`.dark`) | 用途 |
| --- | --- | --- | --- |
| `--background` / `--card` | `#FFFFFF` / `#FFFFFF` | `#141517` / `#18191B` | 主画布、列表、聊天区、右侧档案、卡片 |
| `--sidebar` / `--sidebar-accent` | `#FCFCFD` / `#F0F1F4` | `#111113` / `#212225` | 左侧导航栏底色、选中/悬停胶囊 |
| `--foreground` / `--muted-foreground` / `--faint` | `#1C2024` / `#60646C` / `#80838D` | `#EDEEF0` / `#B0B4BA` / `#7D828C` | 主文字、次级说明与图标、占位与时间 |
| `--border` / `--input` | `#EAEAEC` / `#E0E1E6` | `#2E3135` / `#363A3F` | 1px 分隔线、输入框边框 |
| `--primary` / `--primary-hover` / `--primary-text` | `#2781F6` / `#1073E9` / `#086DE0` | `#2781F6` / `#3B8FFA` / `#7EB6FF` | Chatwoot 蓝主按钮、激活标签与链接 |
| `--primary-soft` | `#E9F3FF` | `#0F2748` | 选中计数徽章、面试提醒浅底 |
| `--secondary` / `--muted` | `#F0F0F3` / `#F4F4F6` | `#272A2D` / `#212225` | 圆角方块图标按钮、分段轨道、系统事件胶囊 |
| `--destructive` / `--destructive-text` / `--destructive-soft` | `#E54666` / `#CA244D` / `#FEEAED` | `#E54666` / `#FF949D` / `#3A141E` | 删除操作、紧急待人工与错误提示 |
| `--success` / `--success-text` / `--success-soft` | `#12A594` / `#008573` / `#E0F8F3` | `#12A594` / `#0BD8B6` / `#0D2D2A` | 在线状态点、已启用、在招名额 |
| `--warning` / `--warning-text` / `--warning-soft` | `#E2A336` / `#AB6400` / `#FFF7C2` | `#FFC53D` / `#FFCA16` / `#302008` | 待人工提醒、需要授权、名额待确认 |
| `--bubble-incoming` / `--bubble-outgoing` | `#EEEFF2` / `#DAECFF` | `#272A2D` / `#0F3966` | 客户消息气泡 / 我方回复气泡 |
| `--bubble-note` / `--bubble-note-fg` / `--composer-note` | `#FFE8B3` / `#3A260E` / `#FEFBE9` | `#383229` / `#FFE7B3` / `#262118` | 内部备注气泡与备注编辑态底色 |

## 字体与尺寸体系

- **字体栈**：`Inter` 优先，后接 macOS / Windows / Linux 系统无衬线与中文字体（`PingFang SC`、`Hiragino Sans GB`、`Microsoft YaHei`、`Noto Sans CJK SC`）；数字统一 `tabular-nums`，代码与工具名使用系统等宽字体。
- **字号阶梯**：
  - 辅助元数据 / 时间 / 徽章：`12px`
  - 正文与表单标签：`14px`（聊天气泡与输入正文 `14.5px`，行高 `1.6`）
  - 列表项标题 / 折叠卡片标题：`15px`（`font-semibold` / `font-medium`）
  - 聊天顶栏姓名 / 表单分区标题：`16px`
  - 页面与面板主标题：`18–22px`（`font-semibold tracking-tight`）
- **布局与控件尺寸**：
  - 左侧导航栏：`236px`（收起 `60px`），导航条目高 `36px`，子项带左侧 `1px` 竖向树线。
  - 会话列表栏：`308px`（宽屏 `344px`），顶栏 `56px`，会话项 `px-4 py-3.5`，头像 `40px`。
  - 聊天顶栏：`64px`，头像 `40px`。
  - 右侧档案栏：`336px`（`2xl: 360px`），头部头像 `60px`，快捷操作为 `36px` 圆角方块。
  - 控件高度：按钮默认 `36px`（`sm: 32px`、`lg: 40px`、`icon: 36px`、`icon-sm: 32px`），输入框 `36px`（表单页 `40px`）。
  - 圆角体系：控件与按钮 `8px`（`rounded-lg`），卡片与折叠项 `12px`（`rounded-xl`），聊天气泡与输入框容器 `16px`（`rounded-2xl`），系统事件与切换开关 `9999px`。
  - 触屏适配：粗指针设备保持 `44px` 最小触控目标与 `16px` 输入字号。

## shadcn/ui 组件规范

项目通过 [components.json](components.json) 管理 shadcn/ui（Radix UI 原语 + Tailwind CSS），组件位于 `src/components/ui/`，业务适配与工具封装位于 [ui.tsx](src/ui.tsx)：

- **Button**（`button.tsx`）：`default`（Chatwoot 蓝主按钮，禁用态保持柔和浅蓝）、`secondary`（浅灰圆角方块/次级按钮）、`outline`（顶栏 Resolve 等轻量边框场景）、`ghost`（图标与轻交互）、`destructive`（浅红底红字危险按钮，用于档案删除与表单危险区）、`destructive-solid`（确认弹窗内的确认删除按钮）、`link`；尺寸 `default` / `sm` / `lg` / `icon` / `icon-sm` / `icon-xs`。
- **Tabs**（`tabs.tsx`）：`default`（右侧 `档案 | AI 助手` 与主题切换分段器，白底激活胶囊 + 蓝字）、`pill`（输入框 `回复 | 内部备注` 胶囊切换）、`line`（会话列表 `AI 接待 | 待人工 | 全部` 底部蓝线标签页）。
- **Accordion**（`accordion.tsx`）：独立圆角白底卡片式折叠分组，标题 `15px` 中粗，右侧为 Chatwoot 蓝 `+` / `-` 图标，卡片间 `10px`（`gap-2.5`）间距。
- **Select**（`select.tsx`）：统一下拉选择（负责员工、会话状态、招聘阶段、城市、模型服务、渠道、工具参数），所有 `SelectItem` 均置于 `SelectGroup` 内。
- **Dialog**（`dialog.tsx`，经 `Modal` 封装）：快速跳转（`⌘K`）、新建骑手、模拟消息、添加 MCP、删除确认及窄屏档案弹层，均含无障碍 `DialogTitle` 与 `DialogDescription`。
- **DropdownMenu**（`dropdown-menu.tsx`）：工作区切换、会话筛选与新建、顶栏 Resolve 状态下拉、输入框表情/附件/AI 帮写菜单。
- **Tooltip**（`tooltip.tsx`，经 `Tip` 封装）：所有图标按钮与折叠侧栏项均带提示；根组件由 `TooltipProvider` 包裹。
- **Switch / Input / Textarea / Badge / Avatar / Separator / Skeleton**：全站表单控件、状态徽章、头像与骨架屏均统一采用对应 shadcn 组件。
- **Markdown 渲染**：通过 `src/components/MarkdownView.tsx` 懒加载 `marked` + `DOMPurify`，避免占用首屏 JS 体积。

## 四大区域与业务页面规范

1. **左侧栏**：顶部圆形 Chatwoot 蓝标 + 工作区切换菜单；搜索触发条 + 新建骑手圆角方块按钮；独立「待人工」入口（My Inbox 风格）；可折叠的「会话」「AI 员工」「知识库」「设置」分组树（含树形竖线）；「骑手档案」「插件」一级直达；底部固定本机客服头像、在线绿点及连接状态（演示模式标签内联展示，不遮挡内容）。
2. **会话列表**：顶栏为标题 + 状态胶囊 + 筛选/排序/新建/收起图标按钮；下方是搜索框与带计数的下划线标签页；列表行以细线分隔，依次展示渠道图标与名称（含待人工提示）、40px 头像、姓名与相对时间、带回复/锁图标的预览与蓝底未读圆点、带小方色块的标签胶囊。
3. **聊天区**：顶栏含 40px 头像、姓名（带待人工图标）、渠道与紧邻的「关闭/显示详情」链接，右侧为静音、导出与 Resolve 组合下拉按钮；待人工横幅置顶；气泡按客户/我方/内部备注三色区分，时间与双勾/锁内嵌在气泡右下或左下；系统事件与工具记录居中胶囊显示；底部大圆角输入框带回复/内部备注切换、表情/附件/AI 圆角方块按钮与右下角 Chatwoot 蓝「发送 (↵)」。
4. **右侧档案栏**：顶部无多余横线的 `档案 | AI 助手` 分段切换；60px 头像、姓名 + `ⓘ` + 外链图标、副标题、带复制按钮的信息行、一排浅灰圆角方块按钮（删除为浅红底）；已约面试摘要卡置于折叠组上方；下方为 6 张独立圆角 Accordion 卡片（会话操作默认展开）。
5. **非会话页面（AI 员工、插件、岗位、知识库、骑手档案、模型服务、通用设置）**：统一沿用纯白画布、`18–22px` 标题栏、大圆角浅边框白底卡片、14px 表格与 40px 表单控件，保持与会话页一致的视觉节奏。

## 兼容与约束

- `web/src/core/` 与 `web/src/platform/` 保持纯逻辑与平台适配不变；
- 保留 `#/inbox/:id`、`#/chat/:id`、`#/plugins/:id`、`#/tools/:id` 等 hash 路由、`?mock=1` 演示模式、可配置 `apiBase`、手机端底部导航与单栏聊天、Electron 桌面端检测与打包构建。
