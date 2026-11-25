// 工具调用的展示信息：中文语义名、图标与精简参数摘要（聊天流、审批台与复盘批注共用）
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
  User,
  UserCog,
  Wrench,
  type LucideIcon,
} from "lucide-react";

const TOOLS: Record<string, { label: string; icon: LucideIcon }> = {
  check_job_available: { label: "查询岗位", icon: Briefcase },
  update_rider_profile: { label: "更新骑手档案", icon: UserCog },
  get_rider_profile: { label: "读取骑手档案", icon: User },
  schedule_interview: { label: "安排面试", icon: CalendarClock },
  search_wiki: { label: "检索知识库", icon: BookOpen },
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

const FIELD_LABEL: Record<string, string> = {
  name: "称呼",
  phone: "手机号",
  stage: "阶段",
  city: "城市",
  district: "区县",
  address: "住址",
  age: "年龄",
  has_ebike: "有电动车",
  health_cert: "有健康证",
  experience: "经验",
  intended_job: "意向岗位",
  shift: "班次",
  interview_at: "面试时间",
  interview_location: "面试地点",
  next_followup: "下次跟进",
  tags: "标签",
};

function valueText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "boolean") return v ? "是" : "否";
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) return v.map(valueText).filter(Boolean).join("、");
  return JSON.stringify(v);
}

/** 一行参数摘要：档案更新写成「字段 → 值」，其他工具只列参数值 */
export function toolArgsBrief(name: string, args: Record<string, unknown> | null | undefined): string {
  const entries = Object.entries(args ?? {}).filter(([k, v]) => k !== "contact_id" && valueText(v) !== "");
  let parts: string[];
  if (name === "update_rider_profile") {
    const updates = args?.updates;
    const fields = updates && typeof updates === "object" && !Array.isArray(updates)
      ? Object.entries(updates as Record<string, unknown>)
      : entries;
    parts = fields.map(([k, v]) => `${FIELD_LABEL[k] ?? k} → ${valueText(v)}`);
  } else {
    parts = entries.map(([, v]) => valueText(v));
  }
  const text = parts.join(" · ");
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}
