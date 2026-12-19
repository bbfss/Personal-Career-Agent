// T3 Code 风格设置弹窗：居中浮起面板 + 左侧分组导航 + 内联模糊搜索（支持中文 / 英文 / 拼音 / 简称 / 容错）+ 点击直达滚动与脉冲高亮
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  Bot,
  ChevronRight,
  Globe,
  Layers,
  Network,
  Palette,
  Plug,
  Search,
  Settings2,
  Sparkles,
  Workflow,
  X,
  type LucideIcon,
} from "lucide-react";
import { platform, setScope, useConnections, useConvStore, type Page, type Route, type Scope } from "../core";
import { prefetchChannels } from "../management";
import { isMacOS } from "../theme";
import { cx, DeviceScopeSelect, go, guardLeave, href, useMedia } from "../ui";

// ---------------------------------------------------------------- 设置分区与导航结构

export type SettingsSectionId =
  | "general"
  | "appearance"
  | "models"
  | "embeddings"
  | "proposals"
  | "channels"
  | "mcp"
  | "plugins"
  | "environments"
  | "health";

export interface SettingsSectionMeta {
  readonly id: SettingsSectionId;
  readonly page: Page;
  readonly routeId?: string;
  readonly label: string;
  readonly group: string;
  readonly icon: LucideIcon;
  readonly deviceScoped?: boolean;
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  { id: "general", page: "settings", label: "通用", group: "偏好", icon: Settings2 },
  { id: "appearance", page: "settings", routeId: "appearance", label: "外观", group: "偏好", icon: Palette },
  { id: "models", page: "models", label: "对话模型", group: "模型", icon: Bot, deviceScoped: true },
  { id: "embeddings", page: "embeddings", label: "向量模型", group: "模型", icon: Layers, deviceScoped: true },
  { id: "proposals", page: "proposals", label: "学习模型", group: "模型", icon: Sparkles, deviceScoped: true },
  { id: "channels", page: "channels", label: "渠道", group: "连接与扩展", icon: Globe, deviceScoped: true },
  { id: "mcp", page: "mcp", label: "MCP", group: "连接与扩展", icon: Workflow, deviceScoped: true },
  { id: "plugins", page: "plugins", label: "插件", group: "连接与扩展", icon: Plug, deviceScoped: true },
  // 「环境」与「账号与访问」融合为一栏；#/account 同样路由至此并高亮
  { id: "environments", page: "environments", label: "环境与账号", group: "环境与系统", icon: Network },
  { id: "health", page: "settings", routeId: "health", label: "状态与诊断", group: "环境与系统", icon: Activity },
];

export interface SettingsNavGroup {
  readonly heading: string;
  readonly items: readonly SettingsSectionMeta[];
}

export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroup[] = [
  { heading: "偏好", items: SETTINGS_SECTIONS.filter((s) => s.group === "偏好") },
  { heading: "模型", items: SETTINGS_SECTIONS.filter((s) => s.group === "模型") },
  { heading: "连接与扩展", items: SETTINGS_SECTIONS.filter((s) => s.group === "连接与扩展") },
  { heading: "环境与系统", items: SETTINGS_SECTIONS.filter((s) => s.group === "环境与系统") },
];

const SECTION_BY_ID = new Map<SettingsSectionId, SettingsSectionMeta>(
  SETTINGS_SECTIONS.map((s) => [s.id, s]),
);

export const SETTINGS_PAGES = new Set<Page>([
  "settings",
  "models",
  "embeddings",
  "proposals",
  "channels",
  "mcp",
  "plugins",
  "environments",
  "account",
]);

export const isSettingsPage = (page: Page) => SETTINGS_PAGES.has(page);

/** 根据当前路由确定激活的设置分区 */
export function resolveSettingsSection(route: Pick<Route, "page" | "id">): SettingsSectionMeta {
  if (route.page === "settings") {
    if (route.id === "appearance") return SECTION_BY_ID.get("appearance")!;
    if (route.id === "health") return SECTION_BY_ID.get("health")!;
    return SECTION_BY_ID.get("general")!;
  }
  if (route.page === "account" || route.page === "environments") {
    return SECTION_BY_ID.get("environments")!;
  }
  return SETTINGS_SECTIONS.find((s) => s.page === route.page) ?? SECTION_BY_ID.get("general")!;
}

// ---------------------------------------------------------------- 设置搜索索引与模糊匹配引擎

export interface SettingsSearchItem {
  readonly id: string;
  readonly title: string;
  readonly section: SettingsSectionId;
  readonly page: Page;
  readonly routeId?: string;
  readonly targetId?: string;
  /** 跳转后自动展开的折叠面板 ID */
  readonly revealDisclosure?: string;
  /** 搜索别名（中文同义词、英文术语、拼音、缩写） */
  readonly keywords?: readonly string[];
  /** 面向展示的别名标签（当命中关键词而非标题时作为次级提示显示） */
  readonly hintTerms?: readonly string[];
  readonly macOnly?: boolean;
  readonly desktopOnly?: boolean;
  readonly nonManagedHostOnly?: boolean;
}

export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  // ---- 通用 ----
  {
    id: "business-info",
    title: "业务信息",
    section: "general",
    page: "settings",
    targetId: "setting-business-info",
    keywords: ["工作区", "workspace", "business", "名称", "说明", "预设", "模块", "yewu", "gongzuoqu"],
    hintTerms: ["工作区名称与说明", "预设与模块"],
  },
  {
    id: "workspace-name",
    title: "工作区名称",
    section: "general",
    page: "settings",
    targetId: "setting-workspace-name",
    revealDisclosure: "workspace-edit",
    keywords: ["名称", "公司名", "组织名", "name", "workspace", "mingcheng"],
    hintTerms: ["名称"],
  },
  {
    id: "workspace-description",
    title: "业务说明",
    section: "general",
    page: "settings",
    targetId: "setting-workspace-description",
    revealDisclosure: "workspace-edit",
    keywords: ["简介", "描述", "业务介绍", "description", "shuoming"],
    hintTerms: ["工作区业务介绍"],
  },
  {
    id: "workspace-modules",
    title: "预设与已启用模块",
    section: "general",
    page: "settings",
    targetId: "setting-workspace-modules",
    keywords: ["预设", "模块", "preset", "modules", "mokuai", "yushe"],
    hintTerms: ["工作区预设"],
  },
  {
    id: "general-theme",
    title: "快速切换外观",
    section: "general",
    page: "settings",
    targetId: "setting-general-theme",
    keywords: ["快速切换", "日夜切换", "深浅切换", "浅色", "深色", "跟随系统"],
    hintTerms: ["浅色 / 深色 / 跟随系统"],
  },
  {
    id: "sidebar-collapsed",
    title: "收起侧栏",
    section: "general",
    page: "settings",
    targetId: "setting-sidebar-collapsed",
    keywords: ["侧栏", "侧边栏", "导航", "折叠", "收起", "sidebar", "collapse", "cebianlan", "shouqi"],
    hintTerms: ["侧边栏折叠"],
  },
  {
    id: "profile-dock",
    title: "会话旁显示客户档案",
    section: "general",
    page: "settings",
    targetId: "setting-profile-dock",
    keywords: ["档案", "客户资料", "右侧栏", "停靠", "面板", "profile", "panel", "dock", "dangan"],
    hintTerms: ["会话右侧档案栏"],
  },
  {
    id: "server-address",
    title: "服务器地址",
    section: "general",
    page: "settings",
    targetId: "setting-server-address",
    nonManagedHostOnly: true,
    keywords: ["后端", "地址", "接口", "api", "base url", "endpoint", "server", "测试连接", "同源", "fuwuqi"],
    hintTerms: ["后端 API 地址", "测试连接"],
  },
  {
    id: "general-status",
    title: "运行状态",
    section: "general",
    page: "settings",
    targetId: "setting-general-status",
    keywords: ["状态", "连接", "后端", "llm", "status", "zhuangtai"],
    hintTerms: ["后端与模型连接"],
  },
  {
    id: "app-updates",
    title: "版本与检查更新",
    section: "general",
    page: "settings",
    targetId: "setting-app-updates",
    keywords: ["更新", "升级", "版本", "release", "update", "upgrade", "version", "gengxin", "banben"],
    hintTerms: ["检查并更新各设备"],
  },
  {
    id: "close-behavior",
    title: "关闭窗口行为",
    section: "general",
    page: "settings",
    targetId: "setting-close-behavior",
    desktopOnly: true,
    keywords: ["托盘", "最小化", "退出", "每次询问", "close", "tray", "minimize", "quit", "tuopan", "guanbi"],
    hintTerms: ["最小化到托盘", "完全退出"],
  },
  {
    id: "desktop-permissions",
    title: "系统权限",
    section: "general",
    page: "settings",
    targetId: "setting-desktop-permissions",
    desktopOnly: true,
    keywords: ["辅助功能", "无障碍", "权限引导", "accessibility", "permission", "quanxian"],
    hintTerms: ["桌面辅助功能权限"],
  },

  // ---- 外观 ----
  {
    id: "appearance-mode",
    title: "外观模式",
    section: "appearance",
    page: "settings",
    routeId: "appearance",
    targetId: "setting-appearance-mode",
    keywords: ["浅色", "深色", "暗黑", "夜间", "跟随系统", "主题", "dark", "light", "system", "theme", "appearance", "waiguan", "shense", "qianse", "zhuti", "anhei"],
    hintTerms: ["浅色 / 深色 / 跟随系统", "暗黑模式"],
  },
  {
    id: "appearance-palette",
    title: "配色方案",
    section: "appearance",
    page: "settings",
    routeId: "appearance",
    targetId: "setting-appearance-palette",
    keywords: ["颜色", "主题色", "色彩", "slate", "blossom", "grove", "ocean", "ember", "iris", "经典", "palette", "color", "peise", "yanse"],
    hintTerms: ["Slate / Blossom / Grove / Ocean / Ember / Iris"],
  },
  {
    id: "appearance-font-smoothing",
    title: "字体平滑",
    section: "appearance",
    page: "settings",
    routeId: "appearance",
    targetId: "setting-appearance-font-smoothing",
    macOnly: true,
    keywords: ["抗锯齿", "灰阶", "渲染", "清晰度", "font", "smoothing", "antialiased", "ziti", "pinghua"],
    hintTerms: ["macOS 灰阶抗锯齿"],
  },

  // ---- 模型 ----
  {
    id: "chat-models",
    title: "对话模型",
    section: "models",
    page: "models",
    targetId: "setting-models-chat",
    keywords: ["大模型", "模型服务", "llm", "chat", "openai", "deepseek", "ollama", "vllm", "api key", "密钥", "lora", "本地模型", "远程模型", "moxing", "duihua"],
    hintTerms: ["本地与远程 LLM 服务"],
  },
  {
    id: "add-remote-model",
    title: "添加远程对话模型",
    section: "models",
    page: "models",
    routeId: "new-remote",
    keywords: ["新建模型", "配置 api", "openai 兼容", "deepseek", "通义", "remote", "add model"],
    hintTerms: ["OpenAI 兼容 API"],
  },
  {
    id: "add-local-model",
    title: "添加本地对话模型",
    section: "models",
    page: "models",
    routeId: "new-local",
    keywords: ["新建本地模型", "ollama", "vllm", "内网推理", "local", "lora"],
    hintTerms: ["Ollama / vLLM 本地推理"],
  },
  {
    id: "embedding-models",
    title: "向量模型",
    section: "embeddings",
    page: "embeddings",
    targetId: "setting-models-embeddings",
    keywords: ["嵌入", "语义检索", "知识库检索", "embedding", "rag", "bge", "fastembed", "vector", "xiangliang", "qianru"],
    hintTerms: ["语义检索 Embedding 服务"],
  },
  {
    id: "proposal-models",
    title: "学习模型",
    section: "proposals",
    page: "proposals",
    targetId: "setting-models-proposals",
    keywords: ["自动学习", "提议", "回放", "proposal", "learning", "xuexi", "tiyi"],
    hintTerms: ["自动学习与回放模型"],
  },
  {
    id: "proposal-temperature",
    title: "学习模型采样温度",
    section: "proposals",
    page: "proposals",
    targetId: "setting-proposal-temperature",
    keywords: ["温度", "采样", "随机度", "temperature", "wendu"],
    hintTerms: ["Temperature (0–2)"],
  },

  // ---- 连接与扩展 ----
  {
    id: "channels-overview",
    title: "渠道接入",
    section: "channels",
    page: "channels",
    targetId: "channel-accounts",
    keywords: ["消息渠道", "微信", "飞书", "企业微信", "钉钉", "qq", "扫码登录", "wechat", "feishu", "lark", "wecom", "channel", "qudao", "weixin"],
    hintTerms: ["微信 / 飞书 / 钉钉 / 企业微信"],
  },
  {
    id: "channel-drivers",
    title: "可接入平台",
    section: "channels",
    page: "channels",
    targetId: "channel-drivers",
    keywords: ["新增渠道", "添加账号", "平台驱动", "driver", "platform"],
    hintTerms: ["添加新渠道账号"],
  },
  {
    id: "mcp-servers",
    title: "MCP 服务器",
    section: "mcp",
    page: "mcp",
    targetId: "setting-mcp",
    keywords: ["mcp", "stdio", "http", "streamable", "工具服务器", "model context protocol", "试运行", "重连"],
    hintTerms: ["stdio / HTTP 工具服务"],
  },
  {
    id: "plugins-connectors",
    title: "插件与连接器",
    section: "plugins",
    page: "plugins",
    targetId: "setting-plugins",
    keywords: ["内置工具", "oauth", "google calendar", "outlook", "gmail", "高德", "日历", "邮件", "plugin", "connector", "chajian"],
    hintTerms: ["内置工具与 OAuth 授权"],
  },

  // ---- 环境与账号 ----
  {
    id: "account-profile",
    title: "账号信息与退出登录",
    section: "environments",
    page: "environments",
    targetId: "setting-account-card",
    keywords: ["账号", "头像", "更换头像", "昵称", "修改昵称", "个人资料", "云同步", "退出", "注销", "用户", "account", "profile", "avatar", "nickname", "sign out", "logout", "sync", "zhanghao", "touxiang", "nicheng", "yuntongbu"],
    hintTerms: ["头像、昵称与登录方式"],
  },
  {
    id: "desktop-role",
    title: "本机角色",
    section: "environments",
    page: "environments",
    targetId: "setting-desktop-role",
    desktopOnly: true,
    keywords: ["运行 ai 服务端", "仅远程遥控", "遥控端", "服务端", "客户端", "role", "remote only", "host", "server", "client", "juese"],
    hintTerms: ["运行 AI 服务端 / 仅远程遥控"],
  },
  {
    id: "device-topology",
    title: "全网连接拓扑与设备",
    section: "environments",
    page: "environments",
    targetId: "setting-topology",
    keywords: ["环境", "设备列表", "拓扑", "连接地图", "多端", "节点", "路由", "云中继", "添加环境", "environment", "device", "topology", "map", "huanjing", "shebei", "tuopu"],
    hintTerms: ["多端连接地图与路由"],
  },
  {
    id: "device-access-code",
    title: "本机设备码与访问密码",
    section: "environments",
    page: "environments",
    targetId: "setting-device-access-code",
    keywords: ["设备码", "访问密码", "UU远程", "附近设备", "自动发现", "临时密码", "device code", "nearby", "discovery", "shebeima", "mima"],
    hintTerms: ["9 位设备码 · 6 位临时密码"],
  },
  {
    id: "login-methods",
    title: "登录方式",
    section: "environments",
    page: "environments",
    targetId: "setting-login-methods",
    revealDisclosure: "login-methods",
    keywords: ["邮箱登录", "验证码", "第三方应用", "google", "微信", "qq", "oauth", "其他设备确认登录", "绑定", "绑定邮箱", "绑定微信", "绑定 qq", "绑定 google", "绑定第三方", "身份绑定", "解绑", "bind", "link", "denglu", "youxiang", "bangding"],
    hintTerms: ["绑定邮箱 / 第三方应用 / 其他设备确认"],
  },
  {
    id: "push-login-toggle",
    title: "其他设备确认登录",
    section: "environments",
    page: "environments",
    targetId: "setting-push-login",
    revealDisclosure: "login-methods",
    keywords: ["其他设备确认", "推送登录", "远程批准", "push login", "approve", "开关", "toggle", "qitashebei", "queren"],
    hintTerms: ["允许已登录设备远程批准新设备"],
  },
  {
    id: "lan-access",
    title: "直连与隧道",
    section: "environments",
    page: "environments",
    targetId: "setting-lan-access",
    revealDisclosure: "lan-access",
    keywords: ["直连", "网络", "tailscale", "反代", "域名", "ssh", "隧道", "direct", "zhilian", "suidao"],
    hintTerms: ["Tailscale / 自定义直连地址 / SSH 隧道"],
  },
  {
    id: "tailscale-https",
    title: "Tailscale HTTPS",
    section: "environments",
    page: "environments",
    targetId: "setting-tailscale",
    revealDisclosure: "lan-access",
    keywords: ["tailscale", "vpn", "组网", "magicdns", "serve", "https", "ts"],
    hintTerms: ["Tailscale 加密直连"],
  },
  {
    id: "custom-direct-urls",
    title: "自定义直连地址",
    section: "environments",
    page: "environments",
    targetId: "setting-direct-urls",
    revealDisclosure: "lan-access",
    keywords: ["反代", "域名", "公网", "直连", "direct", "https", "proxy", "zhilian"],
    hintTerms: ["反代域名或公网直连"],
  },
  {
    id: "ssh-tunnels",
    title: "SSH 隧道",
    section: "environments",
    page: "environments",
    targetId: "setting-ssh-tunnels",
    revealDisclosure: "lan-access",
    keywords: ["ssh", "tunnel", "端口转发", "隧道", "suidao"],
    hintTerms: ["SSH 端口转发隧道"],
  },
  {
    id: "vps-bind",
    title: "接入 Linux 服务器（VPS）",
    section: "environments",
    page: "environments",
    targetId: "setting-vps-bind",
    revealDisclosure: "vps-bind",
    keywords: ["vps", "linux", "云主机", "服务器", "一键安装", "一键接入命令", "无界面", "install", "join", "bangding"],
    hintTerms: ["一键安装并登录，后续全 GUI 配置"],
  },

  // ---- 状态与诊断 ----
  {
    id: "health-status",
    title: "健康状态",
    section: "health",
    page: "settings",
    routeId: "health",
    targetId: "setting-health-status",
    keywords: ["诊断", "后端连接", "实时推送", "websocket", "llm 状态", "高德地图", "health", "status", "diagnostics", "jiankang", "zhenduan"],
    hintTerms: ["后端 / 推送 / LLM 状态"],
  },
  {
    id: "health-workspace",
    title: "工作区路径",
    section: "health",
    page: "settings",
    routeId: "health",
    targetId: "setting-health-workspace",
    keywords: ["数据目录", "路径", "文件夹", "迁移", "更换目录", "移动", "打开目录", "workspace", "path", "dir", "migrate", "move", "lujing", "qianyi"],
    hintTerms: ["本地数据目录 · 支持一键迁移"],
  },
];

export interface SettingsSearchEnvironment {
  readonly isMac: boolean;
  readonly isDesktop: boolean;
  readonly managedHost: boolean;
}

export function filterAvailableSettingsItems(
  items: readonly SettingsSearchItem[],
  env: SettingsSearchEnvironment,
): SettingsSearchItem[] {
  return items.filter(
    (item) =>
      (!item.macOnly || env.isMac) &&
      (!item.desktopOnly || env.isDesktop) &&
      (!item.nonManagedHostOnly || !env.managedHost),
  );
}

export type HighlightRange = readonly [start: number, end: number];

export interface SettingsSearchResult {
  readonly item: SettingsSearchItem;
  readonly score: number;
  readonly titleRanges: readonly HighlightRange[];
  readonly matchedHint?: string;
}

const SEPARATORS = /[\s\-_\/·:：()（）【】[\],，、.。]+/g;

export function normalizeSearchText(raw: string): string {
  return raw.toLowerCase().trim().replace(SEPARATORS, " ").trim();
}

function compactText(raw: string): string {
  return raw.toLowerCase().replace(SEPARATORS, "");
}

/** 合并相邻的字符区间，便于稳定渲染高亮 */
function mergeRanges(ranges: HighlightRange[]): HighlightRange[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: HighlightRange[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = out[out.length - 1];
    const cur = sorted[i];
    if (cur[0] <= prev[1]) out[out.length - 1] = [prev[0], Math.max(prev[1], cur[1])];
    else out.push(cur);
  }
  return out;
}

/** 在原始文本上查找子串匹配区间（忽略大小写） */
function findSubstringRanges(text: string, token: string): HighlightRange[] | null {
  if (!token) return null;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(token);
  if (idx < 0) return null;
  return [[idx, idx + token.length]];
}

/** 在原始文本上做有序子序列模糊匹配，返回字符区间和紧密度得分 */
function matchSubsequence(text: string, query: string): { ranges: HighlightRange[]; compactness: number } | null {
  const lower = text.toLowerCase();
  const q = compactText(query);
  if (q.length < 2) return null;
  const indices: number[] = [];
  let cursor = 0;
  for (let i = 0; i < q.length; i++) {
    const ch = q[i];
    const found = lower.indexOf(ch, cursor);
    if (found < 0) return null;
    indices.push(found);
    cursor = found + 1;
  }
  const span = indices[indices.length - 1] - indices[0] + 1;
  // 防止跨度过大导致无意义噪声命中（例如 2 个字符相隔十几个字）
  if (span > Math.max(q.length * 3, 8)) return null;
  const compactness = q.length / span;
  const ranges = mergeRanges(indices.map((i) => [i, i + 1] as const));
  return { ranges, compactness };
}

/** 拉丁词条 1 字符编辑距离容错（处理常见拼写笔误，如 appearence / tailscal / wecaht） */
function withinOneEdit(a: string, b: string): boolean {
  if (a.length < 4 || b.length < 4) return false;
  if (!/^[a-z0-9]+$/.test(a) || !/^[a-z0-9]+$/.test(b)) return false;
  if (Math.abs(a.length - b.length) > 1) return false;
  // 相同长度：允许单字符替换或相邻两字符换位
  if (a.length === b.length) {
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i] === b[i]) continue;
      if (diff === 0 && i + 1 < a.length && a[i] === b[i + 1] && a[i + 1] === b[i]) {
        diff = 1;
        i++;
        continue;
      }
      diff++;
      if (diff > 1) return false;
    }
    return diff === 1;
  }
  // 长度差 1：允许插入或删除 1 字符
  const [shorter, longer] = a.length < b.length ? [a, b] : [b, a];
  let i = 0, j = 0, skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++;
      j++;
    } else if (!skipped) {
      skipped = true;
      j++;
    } else {
      return false;
    }
  }
  return true;
}

function matchSingleField(field: string, token: string): number {
  const norm = normalizeSearchText(field);
  if (!norm) return 0;
  if (norm === token) return 100;
  const compactField = compactText(field);
  const compactTok = compactText(token);
  const coverage = compactField.length > 0 ? Math.min(1, compactTok.length / compactField.length) : 0;
  if (norm.startsWith(token)) return Math.round(85 + coverage * 12);
  if (norm.includes(token)) return Math.round(68 + coverage * 22);
  if (compactTok && compactField.includes(compactTok)) return Math.round(66 + coverage * 22);
  const sub = matchSubsequence(field, token);
  if (sub) return Math.round(35 + sub.compactness * 25);
  // 词内拼写容错
  for (const word of norm.split(" ")) {
    if (withinOneEdit(word, compactTok)) return 30;
    if (compactTok.length >= 4 && word.length > compactTok.length && withinOneEdit(word.slice(0, compactTok.length), compactTok)) {
      return 26;
    }
  }
  return 0;
}

/**
 * T3 Code 风格内联模糊搜索：
 * 支持精确/前缀/子串、多词空格组合、有序子序列模糊（如「外模」「配案」「tscl」）、
 * 拼音/英文同义词及拉丁拼写容错，并返回标题高亮区间与命中提示。
 */
export function searchSettings(
  rawQuery: string,
  items: readonly SettingsSearchItem[] = SETTINGS_SEARCH_ITEMS,
): SettingsSearchResult[] {
  const query = normalizeSearchText(rawQuery);
  if (!query) return [];
  const tokens = query.split(" ").filter(Boolean);
  if (!tokens.length) return [];

  const scored: { result: SettingsSearchResult; index: number }[] = [];

  items.forEach((item, index) => {
    const sectionMeta = SECTION_BY_ID.get(item.section);
    const sectionLabel = sectionMeta?.label ?? "";
    const groupLabel = sectionMeta?.group ?? "";
    const keywords = item.keywords ?? [];
    const hintTerms = item.hintTerms ?? [];

    let totalScore = 0;
    let titleHitCount = 0;
    const rawRanges: HighlightRange[] = [];
    let bestKeywordMatch: { text: string; score: number } | undefined;

    for (const token of tokens) {
      const titleScore = matchSingleField(item.title, token);
      const sectionScore = Math.round(matchSingleField(sectionLabel, token) * 0.72);
      const groupScore = Math.round(matchSingleField(groupLabel, token) * 0.55);

      let kwBest = 0;
      let kwText = "";
      for (const kw of keywords) {
        const s = Math.round(matchSingleField(kw, token) * 0.76);
        if (s > kwBest) {
          kwBest = s;
          kwText = kw;
        }
      }
      for (const hint of hintTerms) {
        const s = Math.round(matchSingleField(hint, token) * 0.78);
        if (s > kwBest) {
          kwBest = s;
          kwText = hint;
        }
      }

      let best = Math.max(titleScore, sectionScore, groupScore, kwBest);
      // 无空格复合词兜底（如「微信解绑」「暗黑模式」）：拆成两段均高分命中当前项各字段，避免误匹配
      if (best <= 0 && token.length >= 4) {
        const fields = [item.title, sectionLabel, ...hintTerms, ...keywords];
        const strongHit = (part: string) => {
          let top = 0;
          for (const f of fields) {
            const s = matchSingleField(f, part);
            if (s >= 65 && s > top) top = s;
          }
          return top;
        };
        for (let cut = 2; cut <= token.length - 2; cut++) {
          const left = strongHit(token.slice(0, cut));
          if (!left) continue;
          const right = strongHit(token.slice(cut));
          if (right) {
            best = Math.round(((left + right) / 2) * 0.68);
            break;
          }
        }
      }
      if (best <= 0) return;

      totalScore += best;
      if (titleScore > 0) {
        titleHitCount++;
        const sub = findSubstringRanges(item.title, token);
        if (sub) rawRanges.push(...sub);
        else {
          const seq = matchSubsequence(item.title, token);
          if (seq) rawRanges.push(...seq.ranges);
        }
      } else if (kwBest >= sectionScore && kwText) {
        if (!bestKeywordMatch || kwBest > bestKeywordMatch.score) {
          bestKeywordMatch = { text: kwText, score: kwBest };
        }
      }
    }

    // 整串直接命中标题额外加权，保证直觉排序
    const fullTitleScore = matchSingleField(item.title, query);
    if (fullTitleScore >= 85) totalScore += 60;
    else if (fullTitleScore >= 68) totalScore += 30;
    else if (titleHitCount === tokens.length) totalScore += 20;

    // 如果命中了英文/拼音关键词，尽量展示可读的中文 hintTerms 而不是纯拼音
    let matchedHint: string | undefined;
    if (titleHitCount === 0 && bestKeywordMatch) {
      const looksPinyin = /^[a-z0-9\s]+$/i.test(bestKeywordMatch.text) && hintTerms.length > 0;
      matchedHint = looksPinyin ? hintTerms[0] : bestKeywordMatch.text;
    }

    scored.push({
      index,
      result: {
        item,
        score: totalScore,
        titleRanges: mergeRanges(rawRanges),
        matchedHint,
      },
    });
  });

  scored.sort((a, b) => b.result.score - a.result.score || a.index - b.index);
  return scored.map((entry) => entry.result);
}

// ---------------------------------------------------------------- 目标定位、折叠自动展开与脉冲高亮

interface SettingsTargetState {
  readonly targetId: string | null;
  readonly revealDisclosure: string | null;
  readonly nonce: number;
}

const SettingsTargetContext = createContext<SettingsTargetState>({
  targetId: null,
  revealDisclosure: null,
  nonce: 0,
});

/** 折叠区块监听：当搜索跳转的目标落在自身内部时自动展开 */
export function useSettingsRevealDisclosure(disclosureId: string | undefined): number {
  const { revealDisclosure, nonce } = useContext(SettingsTargetContext);
  return disclosureId && revealDisclosure === disclosureId ? nonce : 0;
}

/** 滚动定位至目标设置项并触发 T3 Code 风格的两次柔和脉冲描边 */
export function scrollToSettingsTarget(target: HTMLElement, highlight = true): void {
  const prefersReducedMotion =
    typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  target.scrollIntoView({
    behavior: prefersReducedMotion ? "auto" : "smooth",
    block: "center",
  });
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.classList.remove("settings-search-target-pulse");
  if (!highlight || prefersReducedMotion) return;
  void target.offsetWidth;
  target.classList.add("settings-search-target-pulse");
  const clear = () => target.classList.remove("settings-search-target-pulse");
  target.addEventListener("animationend", clear, { once: true });
  target.addEventListener("blur", clear, { once: true });
}

// ---------------------------------------------------------------- 共用 T3 Code 设置区块与行原件

export function SettingsSection({
  id,
  title,
  description,
  titleAction,
  headerAction,
  children,
  className,
}: {
  id?: string;
  title: string;
  description?: ReactNode;
  titleAction?: ReactNode;
  headerAction?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      id={id}
      data-settings-group=""
      tabIndex={id ? -1 : undefined}
      className={cx("scroll-mt-6 space-y-2.5 outline-none", className)}
    >
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-1">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">{title}</h2>
          {titleAction}
        </div>
        {headerAction}
        {description && <p className="w-full text-2xs text-muted">{description}</p>}
      </div>
      <div
        data-settings-card=""
        className="overflow-visible rounded-xl border border-line/70 bg-panel shadow-[0_1px_2px_rgb(0_0_0/0.03)] [&>*+*]:border-t [&>*+*]:border-line/55"
      >
        {children}
      </div>
    </section>
  );
}

export function SettingsRow({
  id,
  title,
  description,
  control,
  children,
  className,
}: {
  id?: string;
  title: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div id={id} tabIndex={id ? -1 : undefined} className={cx("scroll-mt-6 px-4 py-3.5 outline-none", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-medium leading-5 text-fg">{title}</div>
          {description && <div className="mt-0.5 text-2xs leading-4 text-muted">{description}</div>}
        </div>
        {control && <div className="flex shrink-0 items-center gap-2">{control}</div>}
      </div>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- 高亮文本片段渲染

function HighlightedText({ text, ranges }: { text: string; ranges: readonly HighlightRange[] }) {
  if (!ranges.length) return <>{text}</>;
  const parts: ReactNode[] = [];
  let cursor = 0;
  ranges.forEach(([start, end], i) => {
    if (start > cursor) parts.push(<span key={`t-${i}`}>{text.slice(cursor, start)}</span>);
    parts.push(
      <mark key={`h-${i}`} className="rounded-[2px] bg-primary/15 px-[1px] text-primary">
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  });
  if (cursor < text.length) parts.push(<span key="tail">{text.slice(cursor)}</span>);
  return <>{parts}</>;
}

// ---------------------------------------------------------------- 侧栏键盘导航（箭头在分组间移动焦点）

function handleSectionListKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  if (!(event.target instanceof HTMLElement) || !event.target.matches("[data-settings-section]")) return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-settings-section]"));
  const index = items.indexOf(event.target);
  const next =
    event.key === "ArrowDown" ? Math.min(index + 1, items.length - 1)
    : event.key === "ArrowUp" ? Math.max(index - 1, 0)
    : event.key === "Home" ? 0
    : event.key === "End" ? items.length - 1
    : undefined;
  if (next === undefined || !items[next]) return;
  event.preventDefault();
  items[next].scrollIntoView({ block: "nearest" });
  items[next].focus({ preventScroll: true });
}

// ---------------------------------------------------------------- 设置弹窗主外壳

const scrollResultIntoView = (el: HTMLElement | null) => {
  el?.scrollIntoView({ block: "nearest" });
};

/** 是否有更高层级的弹窗或下拉菜单盖在设置弹窗之上 */
function hasNestedOverlay(modalEl: HTMLElement | null): boolean {
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
  for (const d of dialogs) {
    if (d !== modalEl && !d.hasAttribute("data-settings-modal")) return true;
  }
  return !!document.querySelector('.select-menu, [role="menu"]');
}

export function SettingsModal({
  route,
  onClose,
  children,
}: {
  route: Route;
  onClose: () => void;
  children: ReactNode;
}) {
  const scopeDevice = useConvStore((s) => s.device);
  const connections = useConnections();
  const onlineConns = useMemo(
    () => connections.filter((c) => c.enabled && c.status.phase === "online"),
    [connections],
  );
  const onlineCount = onlineConns.length;
  const activeSection = resolveSettingsSection(route);
  const isNarrow = useMedia("(max-width: 767px)");

  // 打开设置弹窗即在后台静默预热各在线设备的渠道账号与驱动，点开「渠道」时秒出
  const onlineSig = onlineConns.map((c) => `${c.identityKey}:${c.generation}`).join("|");
  useEffect(() => {
    if (onlineConns.length > 0) prefetchChannels(onlineConns, { includeDrivers: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlineSig]);

  const modalRef = useRef<HTMLDivElement>(null);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const compactSearchBtnRef = useRef<HTMLButtonElement>(null);
  const backdropDownRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [query, setQuery] = useState("");
  const [compactSearchOpen, setCompactSearchOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [scrollActive, setScrollActive] = useState(true);
  const [targetState, setTargetState] = useState<SettingsTargetState>({
    targetId: null,
    revealDisclosure: null,
    nonce: 0,
  });

  const searchEnv = useMemo<SettingsSearchEnvironment>(
    () => ({
      isMac: isMacOS(),
      isDesktop: !!platform().isDesktop,
      managedHost: !!platform().managedHost,
    }),
    [],
  );

  const availableItems = useMemo(
    () => filterAvailableSettingsItems(SETTINGS_SEARCH_ITEMS, searchEnv),
    [searchEnv],
  );
  const results = useMemo(() => searchSettings(query, availableItems), [query, availableItems]);
  const isSearching = query.trim().length > 0;
  const hasResults = results.length > 0;
  const clampedIndex = Math.min(activeIndex, Math.max(results.length - 1, 0));

  const clearSearch = useCallback(() => {
    setQuery("");
    setActiveIndex(0);
    setScrollActive(true);
  }, []);

  // 窄屏收起时自动清理搜索态
  useEffect(() => {
    if (isNarrow && !compactSearchOpen && isSearching) clearSearch();
  }, [isNarrow, compactSearchOpen, isSearching, clearSearch]);

  useEffect(() => {
    if (compactSearchOpen) searchInputRef.current?.focus();
  }, [compactSearchOpen]);

  // 初次打开弹窗将焦点落在弹窗容器（不强抢输入框焦点，避免手机弹出键盘）
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modalRef.current?.focus({ preventScroll: true });
    return () => {
      if (prev?.isConnected) prev.focus({ preventScroll: true });
    };
  }, []);

  // 锁定底层滚动并绑定 / 、⌘F / Ctrl+F 搜索快捷键与 Esc 关闭
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (hasNestedOverlay(modalRef.current)) return;

      const target = event.target;
      const inEditable =
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);

      // / 或 ⌘F / Ctrl+F 聚焦内联设置搜索
      const isFind = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f";
      const isSlash = !event.metaKey && !event.ctrlKey && !event.altKey && event.key === "/" && !inEditable;
      if (isFind || isSlash) {
        event.preventDefault();
        setCompactSearchOpen(true);
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return;
      }

      if (event.key === "Escape") {
        if (event.repeat) return;
        event.preventDefault();
        if (query.trim()) {
          clearSearch();
          searchInputRef.current?.focus();
          return;
        }
        if (compactSearchOpen && isNarrow) {
          setCompactSearchOpen(false);
          compactSearchBtnRef.current?.focus();
          return;
        }
        // 关闭前让聚焦中的字段失焦以提交失焦保存类输入
        if (document.activeElement instanceof HTMLElement && modalRef.current?.contains(document.activeElement)) {
          document.activeElement.blur();
        }
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [query, clearSearch, compactSearchOpen, isNarrow]);

  // 执行目标定位与脉冲高亮（兼容懒加载分页与折叠面板自动展开）
  useEffect(() => {
    const { targetId, nonce } = targetState;
    if (!targetId || nonce === 0) return;
    let cancelled = false;
    let observer: MutationObserver | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const tryLocate = () => {
      if (cancelled) return true;
      const root = contentScrollRef.current;
      if (!root) return false;
      const el = document.getElementById(targetId);
      if (!el || !root.contains(el)) return false;
      // 等一帧让折叠面板/布局完成高度展开再精确滚动
      requestAnimationFrame(() => {
        if (!cancelled) scrollToSettingsTarget(el, true);
      });
      return true;
    };

    if (!tryLocate()) {
      const root = contentScrollRef.current;
      if (root && typeof MutationObserver !== "undefined") {
        observer = new MutationObserver(() => {
          if (tryLocate()) {
            observer?.disconnect();
            if (timeoutId) clearTimeout(timeoutId);
          }
        });
        observer.observe(root, { childList: true, subtree: true });
      }
      timeoutId = setTimeout(() => {
        observer?.disconnect();
      }, 2400);
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
      if (timeoutId) clearTimeout(timeoutId);
    };
  }, [targetState, route.page, route.id]);

  const navigateSection = (section: SettingsSectionMeta) => {
    setCompactSearchOpen(false);
    setTargetState((s) => (s.targetId ? { targetId: null, revealDisclosure: null, nonce: s.nonce } : s));
    go(section.page, section.routeId, section.deviceScoped ? scopeDevice : "local");
  };

  const jumpToSearchResult = (item: SettingsSearchItem) => {
    setCompactSearchOpen(false);
    const meta = SECTION_BY_ID.get(item.section);
    go(item.page, item.routeId, meta?.deviceScoped ? scopeDevice : "local");
    if (item.targetId || item.revealDisclosure) {
      setTargetState((prev) => ({
        targetId: item.targetId ?? null,
        revealDisclosure: item.revealDisclosure ?? null,
        nonce: prev.nonce + 1,
      }));
    }
  };

  const onSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      if (query) {
        event.preventDefault();
        event.stopPropagation();
        clearSearch();
      }
      return;
    }
    if (!results.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setScrollActive(true);
      setActiveIndex((clampedIndex + 1) % results.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setScrollActive(true);
      setActiveIndex((clampedIndex - 1 + results.length) % results.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const picked = results[clampedIndex];
      if (picked) jumpToSearchResult(picked.item);
    }
  };

  const handleScopeChange = useCallback((next: Scope) => {
    const apply = () => {
      setScope(next);
      go(activeSection.page, undefined, next === "all" ? undefined : next);
    };
    if (route.id) guardLeave(apply);
    else apply();
  }, [activeSection.page, route.id]);

  // 子页面详情面包屑（如编辑单个模型/渠道/MCP/插件时）
  const detailHint =
    route.page !== "settings" && route.id
      ? route.id === "new-remote" ? "新建远程模型"
      : route.id === "new-local" ? "新建本地模型"
      : route.id === "new" ? "新建"
      : route.id === "add" ? "添加环境"
      : route.id === "lan" ? "局域网连接"
      : undefined
      : undefined;

  const content = (
    <div
      className="settings-modal-viewport fixed inset-0 z-[46] flex items-center justify-center sm:p-5 lg:p-9"
      onPointerDown={(event) => {
        backdropDownRef.current = event.target === event.currentTarget;
      }}
      onPointerUp={(event) => {
        if (event.target !== event.currentTarget) backdropDownRef.current = false;
      }}
      onClick={(event) => {
        if (backdropDownRef.current && event.target === event.currentTarget) onClose();
        backdropDownRef.current = false;
      }}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        data-settings-modal="true"
        tabIndex={-1}
        className="settings-modal-in relative flex h-full w-full min-h-0 min-w-0 overflow-hidden bg-panel text-fg outline-none sm:max-h-[min(56rem,calc(100vh-3rem))] sm:max-w-[74rem] sm:rounded-2xl sm:border sm:border-line sm:shadow-[0_24px_80px_-20px_rgb(0_0_0/0.35),0_2px_10px_rgb(0_0_0/0.08)] dark:sm:shadow-[0_28px_90px_-16px_rgb(0_0_0/0.82),0_0_0_1px_rgb(255_255_255/0.06)]"
      >
        {/* 左侧分组导航 + 内联模糊搜索 */}
        <nav
          aria-label="设置导航"
          className={cx(
            "settings-sidebar flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-fg",
            compactSearchOpen
              ? "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-20 max-md:w-full md:w-[236px]"
              : "w-[54px] md:w-[236px]",
          )}
        >
          {/* 顶部内联搜索栏（与右侧 48px 顶栏中心齐平） */}
          <div className={cx("flex h-12 shrink-0 items-center px-2.5", !compactSearchOpen && "max-md:justify-center max-md:px-2")}>
            {!compactSearchOpen && isNarrow ? (
              <button
                ref={compactSearchBtnRef}
                type="button"
                aria-label="搜索设置"
                title="搜索设置 (/)"
                onClick={() => setCompactSearchOpen(true)}
                className="mx-auto flex h-8 w-8 items-center justify-center rounded-lg text-sidebar-muted transition-colors hover:bg-sidebar-hover hover:text-sidebar-fg"
              >
                <Search className="h-4 w-4" strokeWidth={1.75} aria-hidden />
              </button>
            ) : (
              <div className="flex w-full min-w-0 items-center gap-1.5">
                <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border border-sidebar-border bg-panel/90 px-2.5 text-[13px] text-sidebar-fg shadow-[0_1px_2px_rgb(0_0_0/0.02)] transition-[border-color,box-shadow] focus-within:border-primary/55 focus-within:ring-2 focus-within:ring-primary/15 dark:bg-sunken/80">
                  <Search className="h-3.5 w-3.5 shrink-0 text-sidebar-muted" strokeWidth={1.85} aria-hidden />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={query}
                    onChange={(event) => {
                      setQuery(event.currentTarget.value);
                      setActiveIndex(0);
                      setScrollActive(true);
                    }}
                    onKeyDown={onSearchKeyDown}
                    placeholder="搜索设置..."
                    aria-label="搜索设置"
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded={isSearching && hasResults}
                    aria-controls={isSearching && hasResults ? "settings-search-results" : undefined}
                    aria-activedescendant={
                      isSearching && results[clampedIndex]
                        ? `settings-search-result-${results[clampedIndex].item.id}`
                        : undefined
                    }
                    className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-sidebar-fg outline-none placeholder:text-sidebar-muted/75 focus-visible:outline-none"
                  />
                  {isSearching ? (
                    <button
                      type="button"
                      aria-label="清除搜索"
                      onClick={() => {
                        clearSearch();
                        searchInputRef.current?.focus();
                      }}
                      className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-sidebar-muted transition-colors hover:bg-sidebar-hover hover:text-sidebar-fg"
                    >
                      <X className="h-3 w-3" strokeWidth={2} aria-hidden />
                    </button>
                  ) : (
                    <kbd className="hidden shrink-0 rounded border border-sidebar-border bg-sidebar px-1.5 py-px font-mono text-[10px] leading-4 text-sidebar-muted/85 md:inline-block">
                      /
                    </kbd>
                  )}
                </div>
                {compactSearchOpen && isNarrow && (
                  <button
                    type="button"
                    aria-label="收起搜索"
                    onClick={() => {
                      clearSearch();
                      setCompactSearchOpen(false);
                    }}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-sidebar-muted hover:bg-sidebar-hover hover:text-sidebar-fg"
                  >
                    <X className="h-4 w-4" aria-hidden />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 搜索结果或分组设置列表 */}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-3">
            {isSearching ? (
              hasResults ? (
                <ul
                  id="settings-search-results"
                  role="listbox"
                  aria-label="设置搜索结果"
                  className="space-y-0.5 pt-0.5"
                >
                  {results.map((res, idx) => {
                    const sec = SECTION_BY_ID.get(res.item.section);
                    const Icon = sec?.icon ?? Settings2;
                    const active = idx === clampedIndex;
                    return (
                      <li
                        key={res.item.id}
                        role="presentation"
                        ref={scrollActive && active ? scrollResultIntoView : undefined}
                      >
                        <button
                          id={`settings-search-result-${res.item.id}`}
                          type="button"
                          role="option"
                          aria-selected={active}
                          tabIndex={-1}
                          onMouseMove={() => {
                            setScrollActive(false);
                            setActiveIndex(idx);
                          }}
                          onClick={() => jumpToSearchResult(res.item)}
                          className={cx(
                            "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors duration-75",
                            active
                              ? "bg-sidebar-active text-sidebar-fg shadow-[var(--sidebar-active-shadow)]"
                              : "text-sidebar-fg/90 hover:bg-sidebar-hover",
                          )}
                        >
                          <span
                            className={cx(
                              "flex h-7 w-7 shrink-0 items-center justify-center rounded-md border",
                              active
                                ? "border-primary/25 bg-primary-soft/70 text-primary"
                                : "border-sidebar-border/80 bg-panel/60 text-sidebar-muted dark:bg-sunken/60",
                            )}
                          >
                            <Icon className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium leading-[18px] text-sidebar-fg">
                              <HighlightedText text={res.item.title} ranges={res.titleRanges} />
                            </span>
                            <span className="block truncate text-[11px] leading-4 text-sidebar-muted">
                              {sec?.label}
                              {res.matchedHint ? ` · ${res.matchedHint}` : ""}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div role="status" className="px-2 py-10 text-center">
                  <p className="text-[13px] font-medium text-sidebar-fg/80">未找到匹配设置</p>
                  <p className="mt-1 text-[11px] text-sidebar-muted">试试输入「深色」「模型」「渠道」「Tailscale」</p>
                  <button
                    type="button"
                    onClick={() => {
                      clearSearch();
                      searchInputRef.current?.focus();
                    }}
                    className="mt-3 inline-flex h-7 items-center rounded-md border border-sidebar-border bg-panel px-2.5 text-[12px] text-sidebar-fg transition-colors hover:bg-sidebar-hover"
                  >
                    清空搜索
                  </button>
                </div>
              )
            ) : (
              <div onKeyDown={handleSectionListKeyDown} className="flex flex-col gap-3.5 pt-1">
                {SETTINGS_NAV_GROUPS.map((group, groupIdx) => (
                  <div
                    key={group.heading}
                    className={cx(
                      "flex flex-col gap-0.5",
                      !compactSearchOpen && "max-md:border-t max-md:border-sidebar-border max-md:pt-2.5 max-md:first:border-t-0 max-md:first:pt-0",
                    )}
                  >
                    <h3
                      id={`settings-nav-group-${groupIdx}`}
                      className={cx(
                        "px-2 pb-1 text-[11px] font-medium text-sidebar-muted/85",
                        !compactSearchOpen && "max-md:sr-only",
                      )}
                    >
                      {group.heading}
                    </h3>
                    <div role="group" aria-labelledby={`settings-nav-group-${groupIdx}`} className="space-y-0.5">
                      {group.items.map((item) => {
                        const Icon = item.icon;
                        const active = activeSection.id === item.id;
                        const destHref = href(item.page, item.routeId, item.deviceScoped ? scopeDevice : "local");
                        return (
                          <a
                            key={item.id}
                            href={destHref}
                            data-settings-section={item.id}
                            aria-current={active ? "page" : undefined}
                            aria-label={!compactSearchOpen && isNarrow ? item.label : undefined}
                            title={!compactSearchOpen && isNarrow ? item.label : undefined}
                            onClick={(e) => {
                              e.preventDefault();
                              navigateSection(item);
                            }}
                            className={cx(
                              "flex h-8 w-full items-center gap-2.5 rounded-[7px] px-2 text-[13px] transition-colors duration-100",
                              !compactSearchOpen && "max-md:justify-center max-md:px-0",
                              active
                                ? "bg-sidebar-active font-medium text-sidebar-fg shadow-[var(--sidebar-active-shadow)]"
                                : "text-sidebar-muted hover:bg-sidebar-hover hover:text-sidebar-fg",
                            )}
                          >
                            <Icon
                              aria-hidden
                              className={cx("h-4 w-4 shrink-0", active ? "text-sidebar-fg" : "text-sidebar-muted")}
                              strokeWidth={active ? 1.9 : 1.7}
                            />
                            <span className={cx("min-w-0 flex-1 truncate", !compactSearchOpen && "max-md:sr-only")}>
                              {item.label}
                            </span>
                          </a>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 侧栏底部提示条 */}
          <div className={cx("shrink-0 border-t border-sidebar-border/80 px-3 py-2 text-[11px] text-sidebar-muted", !compactSearchOpen && "max-md:hidden")}>
            {isSearching ? (
              <div className="flex items-center justify-between gap-2 tabular-nums">
                <span>{hasResults ? `${results.length} 项匹配` : "0 项匹配"}</span>
                <span className="text-sidebar-muted/75">↑↓ 选择 · ↵ 跳转</span>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                  <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", onlineCount > 0 ? "bg-ok" : "bg-faint")} aria-hidden />
                  <span className="truncate">{onlineCount > 0 ? `${onlineCount} 台设备在线` : "未连接设备"}</span>
                </span>
                <span className="shrink-0 font-mono text-[10px] text-sidebar-muted/75">Esc 关闭</span>
              </div>
            )}
          </div>
        </nav>

        {/* 右侧主体：面包屑顶栏 + 可滚动设置内容 */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-app">
          <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-line bg-panel/85 pl-5 pr-3">
            <nav aria-label="设置路径" className="min-w-0">
              <ol className="flex min-w-0 items-center gap-1.5 text-[13.5px]">
                <li className="shrink-0 text-muted">设置</li>
                <li aria-hidden className="shrink-0 text-faint">
                  <ChevronRight className="h-3.5 w-3.5" />
                </li>
                <li aria-current={!detailHint ? "page" : undefined} className={cx("min-w-0 truncate font-medium", detailHint ? "text-muted" : "text-fg")}>
                  {activeSection.label}
                </li>
                {detailHint && (
                  <>
                    <li aria-hidden className="shrink-0 text-faint">
                      <ChevronRight className="h-3.5 w-3.5" />
                    </li>
                    <li aria-current="page" className="min-w-0 truncate font-medium text-fg">
                      {detailHint}
                    </li>
                  </>
                )}
              </ol>
            </nav>
            <div className="flex shrink-0 items-center gap-1.5">
              {activeSection.deviceScoped && (
                <DeviceScopeSelect page={activeSection.page} allowAll onScopeChange={handleScopeChange} />
              )}
              <button
                type="button"
                aria-label="关闭设置"
                title="关闭 (Esc)"
                onClick={onClose}
                className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
              >
                <X className="h-4 w-4" strokeWidth={1.85} aria-hidden />
              </button>
            </div>
          </header>

          <SettingsTargetContext.Provider value={targetState}>
            <div
              ref={contentScrollRef}
              data-settings-page-scroll
              className="min-h-0 flex-1 overflow-hidden"
            >
              {children}
            </div>
          </SettingsTargetContext.Provider>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
