// 工具调用的展示信息：中文语义名、图标与精简参数摘要（聊天流、审批台与复盘批注共用）
import { fieldLabel, type FieldSpec } from "./core";
import {
  BookOpen,
  Briefcase,
  CalendarClock,
  FileText,
  Headphones,
  History,
  MapPin,
  MessageSquare,
  Navigation,
  ScrollText,
  Table2,
  User,
  UserCog,
  Wrench,
  type LucideIcon,
} from "lucide-react";

const TOOLS: Record<string, { label: string; icon: LucideIcon }> = {
  get_customer_profile: { label: "读取客户档案", icon: User },
  update_customer_profile: { label: "更新客户档案", icon: UserCog },
  search_wiki: { label: "检索知识库", icon: BookOpen },
  read_wiki: { label: "阅读知识文档", icon: FileText },
  query_wiki_table: { label: "查询多维表格", icon: Table2 },
  upsert_wiki_table_row: { label: "登记表格记录", icon: Table2 },
  // 旧工具名：历史消息和岗位模块仍会用到
  get_rider_profile: { label: "读取客户档案", icon: User },
  update_rider_profile: { label: "更新客户档案", icon: UserCog },
  check_job_available: { label: "查询岗位", icon: Briefcase },
  schedule_interview: { label: "安排面试", icon: CalendarClock },
  search_chat_history: { label: "查阅历史对话", icon: History },
  send_message: { label: "发送消息", icon: MessageSquare },
  send_file: { label: "发送文件", icon: FileText },
  send_map_location: { label: "发送位置", icon: MapPin },
  amap_query: { label: "查询地点", icon: Navigation },
  handoff_human: { label: "转接人工", icon: Headphones },
  read_skill: { label: "读取技能", icon: ScrollText },
};

/** 未登记的工具：去掉 MCP 前缀，下划线换成空格 */
function friendlyName(name: string): string {
  const bare = name.replace(/^mcp_.+?__/, "").replace(/[_-]+/g, " ").trim();
  return bare || name || "工具";
}

export function toolMeta(name: string): { label: string; icon: LucideIcon } {
  return TOOLS[name] ?? { label: friendlyName(name), icon: Wrench };
}

export const toolLabel = (name: string) => toolMeta(name).label;

function valueText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "boolean") return v ? "是" : "否";
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) return v.map(valueText).filter(Boolean).join("、");
  return JSON.stringify(v);
}

const PROFILE_UPDATES = new Set(["update_customer_profile", "update_rider_profile"]);

/** 一行参数摘要：档案更新写成「字段 → 值」，其他工具只列参数值。fields 为该设备的有效字段 */
export function toolArgsBrief(name: string, args: Record<string, unknown> | null | undefined, fields?: readonly FieldSpec[]): string {
  const entries = Object.entries(args ?? {}).filter(([k, v]) => k !== "contact_id" && valueText(v) !== "");
  let parts: string[];
  if (PROFILE_UPDATES.has(name)) {
    const updates = args?.updates;
    const changes = updates && typeof updates === "object" && !Array.isArray(updates)
      ? Object.entries(updates as Record<string, unknown>)
      : entries;
    parts = changes.map(([k, v]) => `${fieldLabel(fields, k)} → ${valueText(v)}`);
  } else {
    parts = entries.map(([, v]) => valueText(v));
  }
  const text = parts.join(" · ");
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}
