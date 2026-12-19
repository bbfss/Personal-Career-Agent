// 开发进度：上方一行聚拢排列的功能更新方格（右侧为开发预告），下方按功能项展示更新记录与实机截图。
// 数据基于 commit 演进按功能单元归类整理，不展示日期或时间；截图直接引用仓库 docs/screenshots，不在 web/ 内复制。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ChevronLeft, ChevronRight, X } from "lucide-react";
import { platform } from "../core";
import { cx, href, TitlebarStrip } from "../ui";

// ---------------------------------------------------------------- 数据（最新在前）

const SHOT_FILES = import.meta.glob<string>("../../../docs/screenshots/*.png", { eager: true, query: "?url", import: "default" });
type Shot = { file: string; alt: string; portrait?: boolean };
type Update = { id: string; area: string; title: string; points: string[]; commits: string[]; shots?: Shot[] };
type Preview = { id: string; tag: string; stage: string; title: string; status: "开发中" | "计划中"; points: string[] };

const UPDATES: Update[] = [
  {
    id: "nearby-popup-one-click-approval", area: "跨设备", title: "附近设备免密弹窗一键批准（与 6 位密码双模式）",
    points: [
      "在「添加环境 › 附近设备」点击发现的局域网或 Tailscale 设备后，默认一键「请求对方批准」，无需查找或抄写密码",
      "被连设备收到请求后立即通过实时事件在窗口右上角弹出「附近设备请求连接」确认卡（后台时同步触发系统通知），展示设备名、来源 IP、双方一致的 4 位核对码与权限选择，点「允许连接」即刻单次签发令牌自动连上",
      "同时保留「输入 6 位密码」快捷切换，兼顾手边有人一键批准与无人值守远程接入两种场景",
    ],
    commits: [],
  },
  {
    id: "zero-config-device-discovery-and-code-pair", area: "跨设备", title: "附近设备自动发现、UU 远程风格设备码连接与极简添加环境",
    points: [
      "新增「附近设备」自动发现：打开添加环境自动并发扫描同局域网（UDP 广播/组播）与本机 Tailscale 在线 Peer，直接呈现可点击设备卡片与实测延迟，点击卡片输 6 位访问密码即连，无需手填 IP、端口或域名",
      "新增 UU 远程风格「9 位本机设备码 + 6 位动态访问密码」跨网连接：被连端在「环境与账号 › 本机设备码」直接展示并支持一键开关、刷新密码与一键复制全部；连接端输入或粘贴整段文本自动拆分填入，后端与云端目录均内置 5 次失败锁定防爆破，默认签发 24 小时临时权限（可勾选长期信任）",
      "重构「添加环境」弹窗为「同账号添加」「附近设备」「设备码连接」3 个面向普通用户的清晰入口，将原面向开发者的手动直连地址与 SSH 端口转发折叠收纳至弹窗底部「高级」区域",
    ],
    commits: [],
  },
  {
    id: "models-unified-wechat-slim-and-workspace-migration", area: "界面", title: "统一模型设置页风格、精简微信渠道卡片与工作区目录一键迁移",
    points: [
      "按 T3 Code 一体化卡片语言重设计「对话模型」「向量模型」「学习模型」及编辑子页：统一 760px 单列分组卡片、极简顶栏摘要与等宽模型元信息，去除冗余说明与多余装饰，并保留严格的设备范围筛选",
      "精简微信渠道浮起设置卡片：顶部收敛为单行在线状态条，主表单与飞书/钉钉统一仅保留高频基本设置，6 项防风控发送节奏参数（沿用统一默认安全值）、接入方式与设备解绑/重置密钥统一折叠进「高级设置」",
      "桌面端「状态与诊断 › 健康状态 › 工作区路径」新增一键「打开」与「迁移目录」：选择新的空文件夹后自动优雅停止本地服务、跨卷复制并校验全部工作区文件、切换配置重启验证就绪后再将原目录安全移入废纸篓，失败自动回滚",
    ],
    commits: [],
  },
  {
    id: "settings-scope-channels-and-security-redesign", area: "界面", title: "设置设备筛选修复、渠道秒出预热与「访问与安全」分层卡片重设计",
    points: [
      "修复设置右上角设备筛选器：多设备在线默认显示「全部设备」并与全局范围同步，切换到具体设备后对话模型、向量模型、学习模型、渠道、MCP 与插件均严格按所选设备筛选展示，不再串显其他设备数据",
      "优化「渠道」多设备加载体验：后台自动预热在线设备的已接入渠道账号，点击渠道即秒出；将多设备账号列表与慢驱动探测完全解耦，冷启动等待远端设备期间明确显示「刷新中」状态，不再出现先空白、2 秒后突然闪出的问题",
      "重设计「环境与账号 › 访问与安全」为独立分层折叠卡片：父级能力分卡排列、展开区使用内凹容器与子卡片清晰区隔层级，一眼看清归属关系",
      "为「其他设备确认登录」新增真实云端开关（默认开启，关闭后实时拦截推送登录请求并清理待批申请）；移除低效的「局域网访问」与手动「输入服务器设备码」，升级为 Linux 一键安装并自动登录脚本（install-linux.sh），上线后全部在客户端 GUI 完成配置",
    ],
    commits: [],
  },
  {
    id: "settings-modal-and-inline-search", area: "界面", title: "T3 Code 风格设置弹窗、内联模糊搜索与极简左下角工具栏",
    points: [
      "重构「设置」为居中浮起双栏弹窗，左侧按「偏好」「模型」「连接与扩展」「环境与系统」4 组 10 项分组导航，支持点击遮罩、关闭按钮或 Esc 返回原页面",
      "设置侧栏顶部内置实时模糊搜索（支持 / 与 ⌘F / Ctrl+F 快捷聚焦），支持中文、同义词、拼音、简称、无空格复合词与拼写容错，高亮匹配词并支持点击直达、自动展开折叠块与两次脉冲定位",
      "重设计「通用」为高实用高频入口：业务信息收敛为可展开摘要卡，新增外观模式快捷切换、收起侧栏、会话旁显示客户档案、实时运行状态与检查更新",
      "重设计「环境与账号」顶部账号资料卡：已登录直接呈现头像（支持裁剪上传与恢复默认）、可点击编辑昵称与绑定邮箱/设备数；连接拓扑地图所有连线中点清晰展示连接方式图标与状态（本机 / 局域网 / Tailscale / 公网直连 / SSH 隧道 / 云中继）并支持点击连线管理线路",
      "侧边栏左下角改为 T3 Code 风格单行极简工具栏：左侧紧凑排列设置、开发进度与更新图标，右侧胶囊清晰标识当前为「服务端」或「客户端」及在线状态，收起侧栏后同步保留角色图标与状态点",
      "优化「渠道」加载与交互：跨页面切换缓存已绑定渠道并将账号列表与驱动探测解耦并行，消除每次进入渠道页的卡顿与闪烁；点击渠道卡片不再替换设置页，改为原地弹出该渠道专属浮起设置卡片",
    ],
    commits: ["8447b08", "b75d12d", "d1a0bd4", "d050113"],
  },
  {
    id: "wiki-multiview-tables-and-ux", area: "界面", title: "知识库多维表格插件、多视图引擎、文档内嵌与人性化表格交互",
    points: [
      "新增独立内置插件「多维表格」，并在知识库顶部收口为统一「+ 新建」菜单（新建文档 / 新建多维表格），支持按公司业务自由建表、设置字段级 AI 读写权限及一键启停插件联动",
      "构建表格、看板、画廊、日历四视图引擎，支持货币/百分比/进度条/评分/链接等富单元格格式、底栏统计汇总、行级 Markdown 备注与侧滑详情抽屉（支持上下连续翻页与复制记录）",
      "支持通过 table-view 代码块在任意知识库文档中内嵌实时活视图并一键复制嵌入代码；将「联系人档案」收口至知识库「数据表」下，简化顶层导航",
      "升级筛选与录入体验：支持高频单选一键快捷筛选、相对日期筛选（今天/近 7 天/未来 7 天/本周/本月/已过期）、芯片原地编辑、独立「分组」与卡片字段配置；补全单选彩色直选、勾选/评分单击直改、Tab/Enter 连续录格、行内极速新建与 CSV/Excel 复制粘贴导入",
    ],
    commits: ["4e4c7c6", "6ce2e44", "027ddd6", "ea0fa61", "adf2f42", "d9be22c"],
  },
  {
    id: "decentralized-wiki-and-table-sync", area: "跨设备", title: "多设备去中心化知识库与多维表格逐行合并同步",
    points: [
      "知识库文档与共享多维表格接入多设备去中心化实时同步，支持离线补齐与确定性逐行、逐字段、逐视图合并",
      "顶部状态栏新增知识库同步动态弹窗，实时查看跨设备增改记录与冲突保留提示",
    ],
    commits: ["053afd1", "6ce2e44"],
  },
  {
    id: "general-assistant-and-learning-refactor", area: "AI 员工", title: "跨行业通用助理升级、动态知识目录与学习链路梳理",
    points: [
      "助理支持直接按需求创建多维表格、配置视图、新增字段及将活视图嵌入知识库文档，并接入空库早停与系统告警提醒",
      "知识库检索支持批量多词查询，单轮动态上下文自动附加轻量文档与数据表目录，并区分渠道昵称与真实姓名",
      "拆分在线学习与离线归纳命名，对齐提案契约并加固转人工底线规则",
    ],
    commits: ["5882ef9", "238cd04", "fbf0e8d", "86cd969", "3bb24a1"],
  },
  {
    id: "three-login-methods-and-approval-popup", area: "跨设备", title: "ChatGPT 风格三种登录方式、右上角一步批准弹窗与自动部署",
    points: [
      "重设计登录页为 ChatGPT 风格统一入口，支持邮箱验证码、Google 等第三方应用快捷登录、以及「其他设备确认登录」三种并列方式；彻底移除前后端旧版「新设备二次验证」开关与拦截，邮箱与第三方登录后自动入组，老账号无需手动关闭",
      "已登录设备收到新设备请求时在右上角弹出悬浮审批卡片，直接选权限并一键「批准」原位展示 6 位验证码与一键复制；支持后台系统通知与标签页标题提醒",
      "手机端 6 位验证码输入框全程可见、支持粘贴带空格验证码与自动聚焦，支持统一顶部返回按钮与手势返回并自动撤销远端弹窗，无在线设备时即时提示切换登录方式",
      "设置 › 环境与账号 › 登录方式改为三段极简展示：支持绑定多个邮箱、添加第三方应用及查看其他设备确认登录状态",
      "接入 GitHub Actions 自动部署流程：合并 main 后自动跑全量测试、构建托管前端、执行 D1 迁移并发布 Cloudflare Worker",
    ],
    commits: ["b5929ec", "6e4fa9f", "6230707", "c825237"],
  },
  {
    id: "wechat-desktop-builtin", area: "渠道", title: "桌面端内置本机微信连接（免 Python · 免 Tailscale · 托盘常驻）",
    points: [
      "ServiceAgent 桌面客户端（Mac / Windows）原生内置本机微信纯 GUI 连接能力，捆绑独立 Python 与系统无障碍/UI 自动化依赖，打开即可一键直连，告别终端黑框与环境配置",
      "支持同时接入本机与远程 VPS 微信：连接远程设备时自动复用已有端到端加密中继通道，无需额外安装 Tailscale 或配置局域网穿透，并自动绕过本机代理干扰",
      "支持 Electron safeStorage 密钥加密保存、系统托盘实时显示微信在线状态、关闭窗口自动最小化到托盘防掉线、防休眠保活与可选开机自启自动重连",
      "macOS 桌面端直接检测并引导授予 ServiceAgent 辅助功能权限；解绑电脑、重置密钥、停用或删除渠道账号时自动停止并清理本机连接进程",
    ],
    commits: ["79a75bb"],
  },
  {
    id: "wechat-home-gui-bridge", area: "渠道", title: "微信本机防风控连接与一键连接器",
    points: [
      "新增「连接我电脑上的微信」防风控模式：在常用 Mac / Windows 电脑直接运行官方桌面微信，零内存注入、模拟真人点击会话与贝塞尔鼠标轨迹收发消息",
      "提供 Mac（.zip）与 Windows（.bat）一键连接器下载，自动检测 Python 3 与无障碍权限、自动识别 Tailscale / 局域网地址并提前提示网络前提",
      "支持侧边栏直达「渠道接入」、新消息默认「先审核再发」防误回熟人、连接后一键指定负责 AI 员工并向「文件传输助手」发测试消息验证收发",
      "支持单账号锁定执行电脑、一键解除绑定切换设备、重置连接密钥，并在详情页集中配置回复延迟、每分钟/每小时限流与夜间免打扰时段",
    ],
    commits: ["17366fb", "9758cdc", "79a75bb"],
  },
  {
    id: "feishu-qr-lark-cli", area: "渠道", title: "飞书扫码接入与 lark-cli 凭证托管",
    points: [
      "支持通过飞书扫码一键创建应用并自动建立长连接，同时支持复用本机已有 lark-cli Profile",
      "账号详情页按连接方式自动隐藏无关凭据字段，删除托管创建的账号时自动清理本地凭证目录与密钥",
    ],
    commits: ["b5da828"],
  },
  {
    id: "mobile-conversation-workflow", area: "会话", title: "手机会话与 AI 回复流程改版",
    points: [
      "手机会话列表重排筛选、状态和未读提示，聊天顶栏集中管理接待状态与员工改派",
      "未发送回复按设备和会话暂存，切换回来可继续编辑，刷新页面后清空",
      "人工接管、待人工或待审批时，AI 只能生成审批方案；可直发时需二次确认才发送给骑手",
    ],
    commits: ["8e25565", "3062cc9"],
  },
  {
    id: "boss-task-assignment", area: "界面", title: "老板台待办与 AI 改派",
    points: [
      "电脑端改为分类导航与待办队列，主按钮按类型显示「查看并接管」「去审批」或「继续跟进」",
      "手机端改为分组列表，可查看全部待办与骑手总表，会话与老板台统一状态用词",
      "待办可选「交给 AI」，指定会话所属设备的员工接手并恢复 AI 接待",
    ],
    commits: ["8e25565"],
  },
  {
    id: "rider-doc-layout", area: "界面", title: "骑手档案与通用文档布局调整",
    points: [
      "骑手档案改用阶段标签筛选，表格新增负责员工列，窄屏切换为列表",
      "通用文档只有一个分组时直接平铺，标题最多显示两行；宽屏打开上次阅读的文档，手机从目录进入",
    ],
    commits: ["8e25565"],
  },
  {
    id: "new-device-verification", area: "跨设备", title: "新设备二次验证与位置提示",
    points: [
      "开启时由已有设备批准；关闭时，符合条件的新设备在近期登录验证后自动入组，有已验证邮箱及邮件服务时发送提醒",
      "审批页显示网络估算的国家、地区或城市，有坐标时在示意图上标注",
      "支持 6 位码的新设备在申请有效期内输入已有设备显示的验证码，校验通过后按所选权限入组，输错 3 次拒绝申请",
    ],
    commits: ["cb7e5ea"],
  },
  {
    id: "control-plane-deploy-config", area: "跨设备", title: "公网控制面部署配置",
    points: [
      "为 careeragent.bbfss.net 配置自定义域名、网页静态资源和 API 路由",
      "将审计新增字段放入后续 D1 迁移，由初始建表到补充字段按顺序应用",
    ],
    commits: ["cc96ca5"],
  },
  {
    id: "desktop-mobile-shell-refresh", area: "界面", title: "桌面与手机界面改版",
    points: [
      "桌面重排可折叠侧栏的搜索与分组，手机调整底部导航和单栏聊天布局",
      "两套配色更名为 Slate 和 Blossom，禁用的主按钮改用中性色",
    ],
    commits: ["3062cc9", "161e035", "5ba913e"],
  },
  {
    id: "account-encrypted-relay", area: "跨设备", title: "端到端加密中继与安全审计修复",
    points: [
      "同账号设备通过 WebSocket 房间中继端到端密文，远程请求、事件流和附件可走加密隧道",
      "设备端优先尝试可用的局域网或 Tailscale 路线，直连失败回落加密中继",
      "审计后补强登录方式绑定、设备移除后的会话和入房票据撤销，以及隧道附件的下载与缓存限制",
    ],
    commits: ["deaaac5", "3184620", "2c697cf", "279e293", "c00439e", "2a7c0bc", "6d7dd70", "fdb75ef"],
  },
  {
    id: "account-device-onboarding", area: "跨设备", title: "统一登录与账号设备目录",
    points: [
      "账号页集中提供邮箱验证码及已配置的微信、QQ、Google 登录，授权失败后返回账号页显示错误",
      "登录后查看名下设备、待批准请求与信任组，可将设备移出信任组",
      "添加环境按电脑、手机和 VPS 提供接入引导，手机可扫码打开网页版，服务器可用命令行发起登录",
    ],
    commits: ["e811fe4", "786442d", "2f8ce78"],
  },
  {
    id: "multi-device-workspace", area: "跨设备", title: "多设备合并工作台与零重载路由",
    points: [
      "会话列表、老板台、骑手档案、AI 员工与快速跳转自动合并多台在线设备并标注来源",
      "路由升级为 #/d/<设备>/<页面> 实现无重载跨设备直达，只读会话自动禁用写操作",
      "配置与工作区页支持顶部切换目标设备，并补齐设备身份防漂移与回环鉴权守卫",
    ],
    commits: ["f9906d0", "cff039b", "8b7b5a7", "c0b559e", "2d67d46", "60dae34", "b99b45a", "dcb4efe"],
  },
  {
    id: "multi-device-core", area: "跨设备", title: "多设备并连内核与作用域隔离",
    points: [
      "前端 API 客户端、SSE 事件流与状态存储全面改为按设备隔离，彻底移除全局单例",
      "每台设备独立选路与探活，桌面通知与 DPO 导出自动绑定所属设备",
      "接入前端单元测试框架，覆盖多设备路由、监督器与作用域隔离回归校验",
    ],
    commits: ["e0cd804", "f615411", "d57e1b3", "0dda550", "52fb8e5"],
  },
  {
    id: "device-pairing-environments", area: "跨设备", title: "设备配对、环境视图与媒体票据",
    points: [
      "设置页新增「环境」与「共享与访问」，支持配对链接与扫码添加远端设备",
      "提供环境地图与列表视图展示连接路线和状态，签发只读媒体票据支持跨设备附件与导出下载",
    ],
    commits: ["0da18c7", "c150e27", "58db058", "6f6f4cb"],
  },
  {
    id: "device-identity-sse", area: "跨设备", title: "设备身份鉴权与 SSE 断点续传",
    points: [
      "建立设备独立密钥身份、一次性配对码换会话令牌及只读 / 可操作分级权限",
      "事件流支持 <epoch>:<seq> 游标断点续传与断线自动补齐，渠道回调保持平台独立验签",
    ],
    commits: ["68f6b21", "daf6f94", "6d391e7", "8195721", "0642271", "40bea07"],
  },
  {
    id: "typography-palettes", area: "界面", title: "字体清晰度优化与多套完整配色",
    points: [
      "完善 6 套浅深色角色表与独立侧栏层级，全套配色通过 WCAG AA 对比度校验",
      "优化跨平台字体栈并隔离毛玻璃合成层防止文字发虚，macOS 桌面端按屏幕缩放自动调节字体平滑",
      "首屏外观由外部脚本同步写入，消除切换闪烁并满足桌面端严格 CSP",
    ],
    commits: ["6aa8129", "6d73edc", "524e137"],
  },
  {
    id: "progress-module", area: "界面", title: "开发进度与预告模块",
    points: [
      "左下角与快速跳转新增开发进度入口，附 3×3 迷你方格图标与未读更新提示点",
      "顶部以独立功能方格集中展示已上线更新与开发预告，点击方格即可查看对应摘要",
      "下方汇总图文更新记录并支持实机截图灯箱大图浏览",
    ],
    commits: ["c3457d2", "1cdc87b", "6af624b"],
  },
  {
    id: "theme-shell", area: "界面", title: "主题切换与浮起卡片外壳",
    points: [
      "外观模式（浅色 / 深色 / 跟随系统）与配色方案独立管理，支持实时预览切换",
      "桌面端升级为侧栏融入画布、主内容圆角浮起卡片，弹层与会话顶栏接入毛玻璃效果",
    ],
    commits: ["d2f8f3e", "0625265"],
  },
  {
    id: "channel-cards-routing", area: "界面", title: "渠道卡片管理与员工认领路由",
    points: [
      "重构渠道多账号立方体卡片与选中态，剥离接待模式与员工绑定职责",
      "AI 员工页支持多选认领入站渠道，新会话自动路由至对应员工",
    ],
    commits: ["00336e1", "1420010", "9b3b0c3"],
    shots: [
      { file: "channels-cards", alt: "渠道多账号立方体卡片管理" },
      { file: "agent-channels", alt: "AI 员工多选认领入站渠道" },
    ],
  },
  {
    id: "wechat-channel", area: "渠道", title: "微信多账号渠道接入",
    points: [
      "接入 MimicWX v0.6.1 微信多账号渠道插件，支持多账号隔离与标签载荷解析",
      "自动过滤自发回声与系统会话，支持 PCA_REPLY_RHYTHM_RATE 调节回复节奏",
    ],
    commits: ["fe846d3", "f58dcd3"],
  },
  {
    id: "dingtalk-channel", area: "渠道", title: "钉钉多账号渠道接入",
    points: [
      "接入钉钉多账号渠道插件，支持 Stream 长连接与 Webhook 验签",
      "支持单聊与群聊消息收发并统一汇入收件箱",
    ],
    commits: ["b406632"],
  },
  {
    id: "feishu-channel", area: "渠道", title: "飞书多账号渠道接入",
    points: [
      "接入飞书多账号渠道插件，支持长连接 PBBP2 与 Webhook 加密回调，覆盖文本、图片、文件与定位",
      "新增配置驱动的 lark_cli 本机托管模式",
    ],
    commits: ["11a4ca3", "20c035b"],
  },
  {
    id: "channel-adapter-base", area: "渠道", title: "多账号渠道隔离底座",
    points: [
      "实现 ChannelAdapter 多账号隔离底座，支持同一渠道挂载多个独立账号",
      "支持同一骑手跨渠道共享会话上下文",
    ],
    commits: ["057cc85"],
  },
  {
    id: "hitl-workspace-ui", area: "界面", title: "人机交互极简审批工作区",
    points: [
      "输入框与审批台合成底部单一工作区，减少界面割裂感",
      "工具调用步骤按组收起，支持在消息流中点选单条工具或回复并弹出驳回说明",
    ],
    commits: ["51c5ecf", "0702df4", "1897cc3"],
  },
  {
    id: "hitl-approval-flow", area: "会话", title: "人机交互审批流与工具型 DPO",
    points: [
      "实时草稿升级为人机交互模式：AI 的工具调用与最终回复均先进入审批，通过后再发给骑手",
      "驳回后携带原回复与原因自动重试并保留谱系，同时产出工具型 DPO 样本并与 Dreaming 共用数据链路",
    ],
    commits: ["9351e58", "9205d8d", "7c28a01"],
  },
  {
    id: "delivery-rhythm-debounce", area: "投递", title: "消息收发节奏与插话截断",
    points: [
      "出站严格按 <sep> 拆气泡并按字数随机停顿发送，单轮气泡数设上限，超限时附原因重试",
      "同一骑手连发消息先防抖合并再回复；AI 回复途中若骑手插话，未发出部分立即截断",
    ],
    commits: ["daf92c9", "adaeff5", "5aca9bf", "42f2f7b"],
  },
  {
    id: "dreaming-attribution", area: "训练", title: "Dreaming 提案归因与反思模型",
    points: [
      "实现全提案归因引擎，每条规则与技能改动均可溯源至具体会话",
      "审阅分为两栏对照并支持撤回，新增独立反思模型与老板台告警",
    ],
    commits: ["ed2c0cf"],
  },
  {
    id: "inline-annotate-dpo", area: "训练", title: "划词批注与示范库纯净度治理",
    points: [
      "会话中划词即可悬浮标注，并支持导出为多种格式的 DPO 偏好数据",
      "修复黄金示范 <sep> 转义问题，自动排除含过时薪资与政策事实的示范样本",
    ],
    commits: ["5cd62f9", "d2389de", "c5bd3ab"],
  },
  {
    id: "boss-dashboard", area: "界面", title: "老板台与动态骑手总表",
    points: [
      "按需要你、进行中、已沉淀聚合会话，配套老板助理对话与右侧状态面板",
      "招聘看板升级为表格式骑手总表，新增 /api/board 并按骑手档案字段自动生成列与中文渠道",
    ],
    commits: ["4db1914", "aed360a", "e3b5add", "ad8df44"],
  },
  {
    id: "persona-library", area: "界面", title: "独立人格库与多版本预览",
    points: [
      "人格与员工解耦并独立按版本管理，员工按固定版本引用，旧数据自动迁移",
      "新增人格页展示版本与使用者；选择人格支持两栏级联并在右侧固定预览完整人设",
    ],
    commits: ["c24dbdf", "822bc58", "f25f8f9", "3fb3d9a"],
  },
  {
    id: "model-embedding-ui", area: "界面", title: "模型服务拆分与向量模型管理",
    points: [
      "模型服务页拆分为对话模型与向量模型，并按本地 / 远程分组展示与添加",
      "AI 员工编辑页集中选择人设版本、对话模型与向量模型",
    ],
    commits: ["2c183c7", "8b9a2e1", "807594b"],
  },
  {
    id: "prompt-memory-engineering", area: "后端", title: "Prompt 防注入与上下文记忆工程",
    points: [
      "隔离外部数据防止提示注入，记忆拆分为基线与增量，并加入回复节奏与空回复守卫",
      "长对话支持自动压缩上下文，联系人档案基线随对话持续刷新",
      "骑手档案工具拆分为只读 get_rider_profile 与写入 update_rider_profile",
    ],
    commits: ["6a52827", "c3364fb", "6cd8ef6", "676919c", "d1accd9", "01796f1"],
  },
  {
    id: "core-refactor", area: "后端", title: "core 架构重构",
    points: [
      "Prompt 拆分为静态与动态两部分，Embedding 改为可插拔接口",
      "人设按版本持久化，所有出站消息收口至统一投递入口",
    ],
    commits: ["13dd4e0"],
  },
  {
    id: "minhash-dedup", area: "数据", title: "会话精确与 MinHash 近似去重",
    points: [
      "读取阶段自动剔除完全相同的会话并记录到统计报告",
      "升级为字符 5-gram + MinHash 近似去重，并补充样本回复近似重复统计",
    ],
    commits: ["d825c37", "26980d8"],
  },
  {
    id: "sample-format-scoring", area: "数据", title: "训练样本切分与 OpenAI 主格式统一",
    points: [
      "样本按对话人连续累计上下文，固定截取最近 N 个回合",
      "规范骑手招聘打分字段与意图清单，统一 samples.jsonl 为 OpenAI messages 唯一训练主文件",
    ],
    commits: ["ebc8f37", "45220f4", "05701f0"],
  },
  {
    id: "skills-tools-split", area: "界面", title: "技能 SOP 与底座工具拆分",
    points: [
      "新增技能页，业务流程 SOP 命中触发条件时再按需加载",
      "渠道、MCP、插件拆分为三个独立栏目，员工编辑页支持勾选可用技能与插件",
    ],
    commits: ["482357e", "06c855e"],
    shots: [
      { file: "skills", alt: "技能列表与 SOP 正文" },
      { file: "agent-skills", alt: "员工可用技能设置" },
      { file: "channels", alt: "渠道栏目" },
      { file: "mcp", alt: "MCP 服务器管理" },
      { file: "plugins", alt: "插件栏目" },
      { file: "plugin-tools", alt: "插件工具详情与试运行" },
      { file: "plugins-dark", alt: "深色主题下的插件栏目" },
    ],
  },
  {
    id: "rsi-research", area: "文档", title: "RSI 架构与训练方案调研",
    points: [
      "调研 Linger、Hermes 与 WeClone 的记忆演进、离线训练与自我改进机制",
      "整理面向骑手招聘客服场景的落地方案",
    ],
    commits: ["d8e60ef"],
  },
  {
    id: "chat-profile-polish", area: "界面", title: "会话区与骑手档案交互优化",
    points: [
      "桌面端右侧骑手档案默认常驻展开，标签统一归位至档案关键字段下",
      "移除冗余内部备注，过滤发送后的旁白内容避免误发给骑手",
    ],
    commits: ["8da7c0d", "00fbcdf", "d06eb4f"],
    shots: [
      { file: "profile-panel", alt: "右侧骑手档案面板", portrait: true },
    ],
  },
  {
    id: "console-desktop-v1", area: "界面", title: "客服控制台与 Electron 桌面壳",
    points: [
      "搭建会话、聊天、骑手档案三栏布局与紧凑排版，新增 AI 员工、岗位、知识库与插件页",
      "抽离平台无关核心层并接入 Electron 桌面壳，实时推送支持断线自动补拉与安全加固",
    ],
    commits: ["07b4d2d", "0705ff1", "a4a89f1", "633df00", "848699e", "b2804e8"],
    shots: [
      { file: "inbox", alt: "会话三栏：会话列表、聊天与骑手档案" },
      { file: "ai-draft", alt: "AI 草稿待人工确认" },
      { file: "contacts", alt: "骑手档案列表" },
      { file: "jobs", alt: "岗位清单" },
      { file: "wiki", alt: "通用文档知识库" },
      { file: "agent-editor", alt: "AI 员工编辑页" },
      { file: "model-services", alt: "模型服务设置" },
      { file: "mobile-view", alt: "手机端会话", portrait: true },
      { file: "inbox-dark", alt: "深色主题下的会话页" },
    ],
  },
  {
    id: "backend-plugin-kernel", area: "后端", title: "客服后端与插件内核",
    points: [
      "工具即插件：内置工具、OAuth 连接器、渠道和 MCP 共用同一插件目录",
      "AI 员工各自配置人设、模型服务（兼容 OpenAI 接口）与工具白名单",
    ],
    commits: ["0fccac0"],
  },
  {
    id: "chat-ingest-persona", area: "数据", title: "聊天记录清洗与人设生成",
    points: [
      "实现纯标准库聊天记录处理、脱敏、打分与员工人设生成管线",
      "非文字消息保留为占位符并限制单联系人样本上限，气泡内保留换行、连发气泡以 <sep> 分隔",
    ],
    commits: ["5d846bc", "5e2823e", "4755cfb"],
  },
  {
    id: "architecture-roadmap", area: "文档", title: "架构设计与开发路线",
    points: [
      "确立 B2B RSI Agent 三层（规则、技能、模型权重）自我改进架构与目录骨架",
      "划分 P0 至 P5 可独立跑通的开发阶段，并完成项目初始化与图标配置",
    ],
    commits: ["f47d0b8", "216e87d", "bdde684", "9b7c11e"],
  },
];

const PREVIEWS: Preview[] = [
  {
    id: "oauth-wechat-qq", tag: "登录", stage: "第三方应用", title: "微信与 QQ 第三方快捷登录上线", status: "计划中",
    points: [
      "云端 OAuth 回调与账号绑定协议已就绪，待完成微信开放平台与 QQ 互联网站应用审核并在 Cloudflare Worker 写入对应密钥后正式启用",
      "启用后登录页与「设置 › 环境与账号 › 登录方式」自动亮出微信、QQ 登录与绑定入口，无需改动前端代码",
    ],
  },
  {
    id: "push-login-os-notify", tag: "推送", stage: "跨设备登录", title: "托盘原生系统通知与离线推送唤醒", status: "计划中",
    points: [
      "当前已支持工作台右上角悬浮卡片、标签页标题提醒与浏览器后台通知，后续补齐 Electron 最小化到托盘时的主进程原生系统通知",
      "探索在已登录设备未打开工作台页面时通过离线推送唤醒审批卡片，进一步缩短跨设备确认等待时间",
    ],
  },
  {
    id: "desktop-auto-update", tag: "桌面端", stage: "发布与更新", title: "桌面端应用内一键自动更新", status: "计划中",
    points: [
      "仓库公开或接入公开下载源（如 Cloudflare R2）后，更新弹窗的桌面端从「跳转下载」升级为「应用内一键更新」",
      "Windows（NSIS）与 Linux（AppImage）接入 electron-updater，支持后台下载、校验与自动重启安装",
      "macOS 基于固定签名证书实现内置更新器（下载 DMG、校验 SHA-256、优雅停服替换 .app 并自动重启，保留已有系统权限），或后续接入 Apple Developer ID 公证走原生热更新",
    ],
  },
  {
    id: "wechat-media-vision", tag: "P2", stage: "渠道网关", title: "本机微信图片/语音与群聊策略增强", status: "计划中",
    points: [
      "补齐本机纯 GUI 模式下的入站图片、语音转文字与引用回复消息读取能力",
      "增加群聊 @触发 精准响应与联系人白名单/黑名单控制，进一步降低群聊误触发风险",
    ],
  },
  {
    id: "wecom-qq", tag: "P2", stage: "渠道网关", title: "企业微信与 QQ 官方机器人", status: "开发中",
    points: ["补齐企业微信与 QQ 官方机器人多账号适配器，消息统一进入同一收件箱", "在渠道栏目统一配置账号与一键启停，在 AI 员工页多选认领入站渠道"],
  },
  {
    id: "cloud-relay", tag: "同步", stage: "跨设备", title: "WebRTC P2P 直连", status: "计划中",
    points: ["为浏览器与设备端接入 WebRTC，支持局域网外优先尝试 P2P 直连", "直连失败时复用现有端到端加密中继"],
  },
  {
    id: "evals", tag: "P3", stage: "持续进化", title: "防退化评测门", status: "计划中",
    points: ["规则、技能和模型权重上线前都跑 evals/ 回归测试", "事实准确率、规则遵循率、格式合规率不降才放行，退化自动回滚"],
  },
  {
    id: "curator", tag: "P3", stage: "持续进化", title: "技能自动沉淀与整理", status: "计划中",
    points: ["后台重放对话，判断是否新建或修补技能", "闲置过久自动标为过期并归档，相似技能由模型提议合并"],
  },
  {
    id: "training", tag: "P5", stage: "离线训练", title: "SFT 与日常 DPO", status: "计划中",
    points: ["用筛选后的员工对话做一次 SFT，人工修改稿持续产出 DPO 偏好对", "新权重通过评测门后作为模型插件热切换上线"],
  },
  {
    id: "mobile", tag: "App", stage: "多端", title: "手机 App", status: "计划中",
    points: ["React Native 复用 web/src/core 的平台无关核心层"],
  },
];

// 从最早到最新排序，用于进度格横向展示与序号编号
const CHRONO = [...UPDATES].reverse();
const UPDATE_BY_ID = new Map(CHRONO.map((item, idx) => [item.id, { item, order: idx + 1 }]));
const LATEST_ID = UPDATES[0].id;
const LATEST_VERSION = `${UPDATES.length}:${LATEST_ID}`;

const pad = (n: number) => String(n).padStart(2, "0");
// 按功能更新规模（关联提交数）分四档深浅，始终为有色填充格
const level = (u: Update) => {
  const n = u.commits.length;
  return n <= 1 ? 1 : n <= 2 ? 2 : n <= 4 ? 3 : 4;
};
const FILL = ["", "bg-primary/30", "bg-primary/50", "bg-primary/75", "bg-primary"];

const reducedMotion = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---------------------------------------------------------------- 入口：新动态提示与小方格标记

const SEEN_KEY = "progress-seen";
const seenSubs = new Set<() => void>();
function markSeen() {
  if (platform().storage.get(SEEN_KEY) === LATEST_VERSION) return;
  platform().storage.set(SEEN_KEY, LATEST_VERSION);
  seenSubs.forEach((f) => f());
}
/** 有尚未查看的更新 */
export const useProgressUnseen = () =>
  useSyncExternalStore((f) => (seenSubs.add(f), () => void seenSubs.delete(f)), () => platform().storage.get(SEEN_KEY) !== LATEST_VERSION);

/** 3×3 小方格：最近 9 项功能更新的缩略图，作为侧栏与设置里的入口图标 */
export function ProgressMark({ className }: { className?: string }) {
  const recent = CHRONO.slice(-9);
  const padEmpty = Math.max(0, 9 - recent.length);
  const cells = [...Array<number>(padEmpty).fill(0), ...recent.map(level)];
  return (
    <span aria-hidden className={cx("grid h-4 w-4 shrink-0 grid-cols-3 gap-[2px]", className)}>
      {cells.map((l, i) => <span key={i} className={cx("rounded-[1px]", l ? FILL[l] : "bg-faint/25")} />)}
    </span>
  );
}

// 以下入口由工作台懒加载；云端托管构建下随工作台一起受认证门与私有资源鉴权保护

/** 侧栏「设置」旁的入口：有未看过的更新时右上角亮红点，打开看过一次后消失 */
export function ProgressNavLink({ collapsed, active }: { collapsed: boolean; active: boolean }) {
  const unseen = useProgressUnseen();
  const label = unseen ? "开发进度，有新更新" : "开发进度";
  return (
    <a href={href("progress")} aria-current={active ? "page" : undefined} aria-label={label} title={label}
      className={cx("nav-link nav-collapsed relative", !collapsed && "h-7 min-h-0 w-7 shrink-0 rounded-lg", active && "nav-active")}>
      <ProgressMark />
      {unseen && <span data-progress-dot aria-hidden className="pointer-events-none absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-danger ring-2 ring-sidebar" />}
    </a>
  );
}

/** 手机「更多」菜单项 */
export function ProgressMenuItem({ active, onClick }: { active: boolean; onClick: () => void }) {
  const unseen = useProgressUnseen();
  return (
    <a className={cx("popover-action", active && "font-medium")} role="menuitem" tabIndex={-1} href={href("progress")} aria-current={active ? "page" : undefined}
      onClick={onClick}><ProgressMark />开发进度{unseen && <span data-progress-dot className="ml-auto h-1.5 w-1.5 rounded-full bg-danger" role="img" aria-label="有新更新" />}</a>
  );
}

/** 手机「更多」按钮上的新更新红点 */
export function ProgressMoreDot() {
  return useProgressUnseen() ? <span data-progress-dot aria-hidden className="absolute left-[calc(50%+8px)] top-2 h-1.5 w-1.5 rounded-full bg-danger" /> : null;
}

/** 设置 › 通用（手机）里的入口 */
export function ProgressSettingsSection() {
  return (
    <section className="md:hidden">
      <h2>开发进度</h2>
      <a href={href("progress")} className="row-link -mt-1 text-[13px]">
        <ProgressMark />
        <span className="flex-1">更新记录与开发预告</span>
        <ChevronRight aria-hidden className="h-4 w-4 text-faint" />
      </a>
    </section>
  );
}

// ---------------------------------------------------------------- 功能更新进度格

type Selection = { kind: "update"; id: string } | { kind: "preview"; id: string };
const selectionId = (s: Selection) => (s.kind === "update" ? `update-${s.id}` : `preview-${s.id}`);

/** 鼠标按住拖动横向滚动，松手后带一点惯性；触屏沿用原生滚动 */
function useDragScroll() {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef({ down: false, moved: false, id: -1, x: 0, left: 0, lastX: 0, lastT: 0, v: 0, raf: 0 });
  const resetDrag = (pointerId: number) => {
    const s = drag.current;
    const el = ref.current;
    if (!s.down || pointerId !== s.id) return;
    s.down = false;
    s.moved = false;
    if (el) {
      if (el.hasPointerCapture(s.id)) el.releasePointerCapture(s.id);
      delete el.dataset.dragging;
    }
  };
  const handlers = {
    onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
      const el = ref.current;
      if (!el || e.pointerType !== "mouse" || e.button !== 0 || el.scrollWidth <= el.clientWidth + 1) return;
      cancelAnimationFrame(drag.current.raf);
      Object.assign(drag.current, { down: true, moved: false, id: e.pointerId, x: e.clientX, left: el.scrollLeft, lastX: e.clientX, lastT: e.timeStamp, v: 0 });
    },
    onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
      const s = drag.current;
      const el = ref.current;
      if (!s.down || !el || e.pointerId !== s.id) return;
      if ((e.buttons & 1) === 0) {
        resetDrag(e.pointerId);
        return;
      }
      const dx = e.clientX - s.x;
      if (!s.moved) {
        if (Math.abs(dx) < 4) return;
        s.moved = true;
        el.setPointerCapture(s.id);
        el.dataset.dragging = "";
      }
      el.scrollLeft = s.left - dx;
      const dt = Math.max(1, e.timeStamp - s.lastT);
      s.v = 0.8 * ((e.clientX - s.lastX) / dt) + 0.2 * s.v;
      s.lastX = e.clientX;
      s.lastT = e.timeStamp;
    },
    onPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
      const s = drag.current;
      const el = ref.current;
      if (!s.down || !el || e.pointerId !== s.id) return;
      s.down = false;
      if (!s.moved) return;
      if (el.hasPointerCapture(s.id)) el.releasePointerCapture(s.id);
      delete el.dataset.dragging;
      if (reducedMotion() || e.timeStamp - s.lastT > 80) return;
      let v = s.v;
      let t = performance.now();
      const step = (now: number) => {
        el.scrollLeft -= v * (now - t);
        v *= Math.pow(0.94, (now - t) / 16);
        t = now;
        if (Math.abs(v) > 0.02) s.raf = requestAnimationFrame(step);
      };
      s.raf = requestAnimationFrame(step);
    },
    onPointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
      resetDrag(e.pointerId);
    },
    onLostPointerCapture(e: ReactPointerEvent<HTMLDivElement>) {
      resetDrag(e.pointerId);
    },
    onPointerLeave(e: ReactPointerEvent<HTMLDivElement>) {
      const s = drag.current;
      if (s.down && !s.moved && e.pointerId === s.id) s.down = false;
    },
    // 拖动结束时吞掉随之而来的点击，避免误选格子
    onClickCapture(e: ReactMouseEvent) {
      if (!drag.current.moved) return;
      drag.current.moved = false;
      e.preventDefault();
      e.stopPropagation();
    },
  };
  useEffect(() => () => cancelAnimationFrame(drag.current.raf), []);
  return { ref, handlers };
}

function Strip({ selected, onSelect }: { selected: Selection; onSelect: (s: Selection) => void }) {
  const { ref, handlers } = useDragScroll();
  const [scrollable, setScrollable] = useState(false);

  // 首次打开停在最右（最新功能更新与预告），并随容器宽度同步溢出态
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sync = () => setScrollable(el.scrollWidth > el.clientWidth + 1);
    el.scrollLeft = el.scrollWidth;
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);

  const isSelected = (s: Selection) => selectionId(s) === selectionId(selected);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const keys: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity };
    if (!(e.key in keys)) return;
    const tabs = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")];
    const at = tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
    const step = keys[e.key];
    const next = tabs[Number.isFinite(step) ? Math.min(tabs.length - 1, Math.max(0, at + step)) : step > 0 ? tabs.length - 1 : 0];
    if (!next) return;
    e.preventDefault();
    next.click();
    next.focus();
    next.scrollIntoView({ block: "nearest", inline: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
  };

  return (
    <div ref={ref} {...handlers} data-scrollable={scrollable ? "" : undefined}
      className="progress-strip overflow-x-auto overscroll-x-contain">
      <div role="tablist" aria-label="功能更新进度格" aria-orientation="horizontal" onKeyDown={onKeyDown}
        className="flex w-max items-end px-6 pb-5 pt-9 sm:px-8">
        <div role="presentation" className="flex items-center gap-1">
          {CHRONO.map((u, idx) => {
            const sel: Selection = { kind: "update", id: u.id };
            const on = isSelected(sel);
            return (
              <button key={u.id} type="button" role="tab" id={`tab-${selectionId(sel)}`} aria-selected={on} aria-controls="progress-detail" tabIndex={on ? 0 : -1}
                aria-label={`更新 #${pad(idx + 1)}，${u.area}：${u.title}`} title={`${u.area} · ${u.title}`}
                onClick={() => onSelect(sel)}
                className={cx("relative h-7 w-7 shrink-0 rounded-[5px] transition-[box-shadow,transform] duration-150 hover:-translate-y-px focus-visible:outline-offset-2",
                  FILL[level(u)], on && "z-10 shadow-[0_0_0_2px_rgb(var(--sunken)),0_0_0_3.5px_rgb(var(--fg))]")} />
            );
          })}
        </div>
        <span aria-hidden className="relative mx-4 h-12 w-px shrink-0 bg-fg/25">
          <span className="absolute -top-0.5 right-3 whitespace-nowrap text-2xs text-faint">已更新</span>
          <span className="absolute -top-0.5 left-3 whitespace-nowrap text-2xs text-faint">预告</span>
        </span>
        <div role="presentation" className="flex items-center gap-1">
          {PREVIEWS.map((p) => {
            const sel: Selection = { kind: "preview", id: p.id };
            const on = isSelected(sel);
            return (
              <button key={p.id} type="button" role="tab" id={`tab-${selectionId(sel)}`} aria-selected={on} aria-controls="progress-detail" tabIndex={on ? 0 : -1}
                aria-label={`预告：${p.title}，${p.status}`} title={`${p.title} · ${p.status}`}
                onClick={() => onSelect(sel)}
                className={cx("relative flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] border border-dashed border-primary/55 text-[10px] font-medium leading-none text-primary transition-[box-shadow,transform] duration-150 hover:-translate-y-px focus-visible:outline-offset-2",
                  p.status === "开发中" && "bg-primary/10", on && "z-10 shadow-[0_0_0_2px_rgb(var(--sunken)),0_0_0_3.5px_rgb(var(--fg))]")}>
                {p.tag}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 选中格子的内容

function Detail({ selected, onOpenLog }: { selected: Selection; onOpenLog: (id: string) => void }) {
  const tabId = `tab-${selectionId(selected)}`;
  if (selected.kind === "preview") {
    const p = PREVIEWS.find((x) => x.id === selected.id)!;
    return (
      <div id="progress-detail" role="tabpanel" aria-labelledby={tabId} key={selectionId(selected)} className="anim-in grid gap-x-8 gap-y-3 px-6 py-5 sm:grid-cols-[168px_1fr] sm:px-8">
        <div>
          <div className="text-[20px] font-semibold leading-7 tracking-tight">{p.tag} · {p.stage}</div>
          <div className={cx("mt-0.5 text-2xs", p.status === "开发中" ? "text-primary" : "text-faint")}>{p.status}</div>
        </div>
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold">{p.title}</h3>
          <Points items={p.points} className="mt-1.5 text-[13px] leading-[21px] text-muted" />
        </div>
      </div>
    );
  }
  const entry = UPDATE_BY_ID.get(selected.id)!;
  const { item: u, order } = entry;
  return (
    <div id="progress-detail" role="tabpanel" aria-labelledby={tabId} key={selectionId(selected)} className="anim-in grid gap-x-8 gap-y-3 px-6 py-5 sm:grid-cols-[168px_1fr] sm:px-8">
      <div>
        <div className="text-[20px] font-semibold leading-7 tracking-tight">{u.area}</div>
        <div className="mt-0.5 text-2xs text-faint tabular-nums">更新 #{pad(order)}</div>
      </div>
      <div className="min-w-0">
        <h3 className="text-[15px] font-semibold">{u.title}</h3>
        <Points items={u.points} className="mt-1.5 text-[13px] leading-[21px] text-muted" />
        <button type="button" className="text-action -ml-1.5 mt-2.5" onClick={() => onOpenLog(u.id)}>
          {u.shots?.length ? "查看完整记录与截图" : "在更新记录中定位"}<ArrowDown aria-hidden className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

function Points({ items, className }: { items: string[]; className?: string }) {
  return (
    <ul className={cx("space-y-1", className)}>
      {items.map((t) => (
        <li key={t} className="flex gap-2.5">
          <span aria-hidden className="mt-[0.6em] h-[5px] w-[5px] shrink-0 rounded-[1.5px] bg-primary/45" />
          <span className="min-w-0">{t}</span>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- 截图与大图

function Gallery({ shots, onOpen }: { shots: Shot[]; onOpen: (index: number) => void }) {
  const [lead, ...rest] = shots;
  const frame = "group relative block w-full overflow-hidden border border-line bg-sunken transition-colors hover:border-faint/50";
  const img = (s: Shot, big?: boolean) => (
    <img src={SHOT_FILES[`../../../docs/screenshots/${s.file}.png`]} alt={s.alt} loading="lazy" decoding="async" draggable={false}
      className={cx("h-full w-full transition-transform duration-300 ease-out group-hover:scale-[1.02] motion-reduce:transition-none",
        s.portrait ? "object-contain" : "object-cover object-top", big && "aspect-[16/10]")} />
  );
  return (
    <div className="mt-4 max-w-[760px]">
      <button type="button" className={cx(frame, "rounded-[10px]")} onClick={() => onOpen(0)} aria-label={`查看大图：${lead.alt}`}>{img(lead, true)}</button>
      {rest.length > 0 && (
        <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-4">
          {rest.map((s, i) => (
            <button key={s.file} type="button" className={cx(frame, "aspect-[16/10] rounded-md")} onClick={() => onOpen(i + 1)} aria-label={`查看大图：${s.alt}`}>{img(s)}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function Lightbox({ shots, index, onIndex, onClose }: { shots: Shot[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const shot = shots[index];
  const move = (d: number) => onIndex((index + d + shots.length) % shots.length);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const body = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = body;
      previous?.focus({ preventScroll: true });
    };
  }, []);
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === "Escape") onClose();
    else if (e.key === "ArrowRight") move(1);
    else if (e.key === "ArrowLeft") move(-1);
    else if (e.key === "Tab") {
      const items = [...e.currentTarget.querySelectorAll<HTMLElement>("button")];
      const at = items.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      items[(at + (e.shiftKey ? -1 : 1) + items.length) % items.length]?.focus();
    } else return;
    e.preventDefault();
  };
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={shot.alt} tabIndex={-1} onKeyDown={onKeyDown}
      className="chrome-overlay fixed inset-0 z-[60] flex flex-col bg-[rgb(12_13_18/0.9)] text-white anim-in outline-none"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="flex h-14 shrink-0 items-center justify-between px-4">
        <span className="text-[13px] tabular-nums text-white/70">{index + 1} / {shots.length}</span>
        <button ref={closeRef} type="button" onClick={onClose} aria-label="关闭"
          className="inline-flex h-9 w-9 items-center justify-center rounded-md text-white/80 transition-colors hover:bg-white/10 hover:text-white">
          <X className="h-5 w-5" />
        </button>
      </div>
      <div className="relative flex min-h-0 flex-1 items-center justify-center px-4 pb-10 sm:px-16" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
        <img key={shot.file} src={SHOT_FILES[`../../../docs/screenshots/${shot.file}.png`]} alt={shot.alt}
          className="anim-in max-h-full max-w-full rounded-[12px] object-contain shadow-[0_24px_64px_rgb(0_0_0/0.45)]" />
        {shots.length > 1 && <>
          <button type="button" onClick={() => move(-1)} aria-label="上一张"
            className="absolute left-2 top-1/2 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 sm:left-4">
            <ChevronLeft className="h-5 w-5" />
          </button>
          <button type="button" onClick={() => move(1)} aria-label="下一张"
            className="absolute right-2 top-1/2 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 sm:right-4">
            <ChevronRight className="h-5 w-5" />
          </button>
        </>}
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- 页面

export default function Progress() {
  const [selected, setSelected] = useState<Selection>({ kind: "update", id: LATEST_ID });
  const [viewer, setViewer] = useState<{ shots: Shot[]; index: number } | null>(null);
  const logItems = useMemo(() => UPDATES.map((item) => UPDATE_BY_ID.get(item.id)!), []);
  useEffect(markSeen, []);

  const openLog = (id: string) => {
    const el = document.getElementById(`log-${id}`);
    if (!el) return;
    el.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
    el.querySelector<HTMLElement>("[data-log-heading]")?.focus({ preventScroll: true });
  };

  return (
    <div className="h-full overflow-y-auto bg-panel">
      <TitlebarStrip />
      <div className="page-content page-wide">
        <header className="page-heading">
          <h1>开发进度</h1>
          <span className="text-[13px] text-muted tabular-nums">共 {UPDATES.length} 项更新 · {PREVIEWS.length} 项预告</span>
        </header>

        <section aria-label="进度格" className="overflow-hidden rounded-[10px] border border-line">
          <div className="border-b border-line bg-sunken">
            <Strip selected={selected} onSelect={setSelected} />
          </div>
          <Detail selected={selected} onOpenLog={openLog} />
        </section>

        <section aria-labelledby="progress-log" className="mt-14">
          <h2 id="progress-log" className="mb-2 text-[16px] font-semibold">更新记录</h2>
          {logItems.map(({ item: u, order }) => (
            <article key={u.id} id={`log-${u.id}`} className="grid scroll-mt-6 gap-x-8 gap-y-3 border-t border-line py-7 lg:grid-cols-[168px_1fr]">
              <header className="self-start lg:sticky lg:top-6">
                <h3 data-log-heading tabIndex={-1} className="rounded text-[15px] font-semibold focus-visible:outline-offset-4">
                  {u.area}
                </h3>
                <div className="mt-0.5 text-2xs text-faint tabular-nums">#{pad(order)}</div>
              </header>
              <div className="min-w-0">
                <h4 className="text-[16px] font-semibold tracking-tight">{u.title}</h4>
                <Points items={u.points} className="mt-2 max-w-[680px] text-[14px] leading-[22px]" />
                {u.shots && <Gallery shots={u.shots} onOpen={(index) => setViewer({ shots: u.shots!, index })} />}
              </div>
            </article>
          ))}
        </section>
      </div>
      {viewer && <Lightbox shots={viewer.shots} index={viewer.index} onIndex={(index) => setViewer({ ...viewer, index })} onClose={() => setViewer(null)} />}
    </div>
  );
}
