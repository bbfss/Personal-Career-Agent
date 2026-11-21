// 纯函数：时间、大小、渠道名、消息预览、气泡分组
import type { Message } from "./types";

// ---------------------------------------------------------------- 时间、大小

const pad = (n: number) => String(n).padStart(2, "0");
export function relTime(sec: number, now = Date.now() / 1000): string {
  if (!sec) return "";
  const d = now - sec;
  if (d < 60) return "刚刚";
  if (d < 3600) return `${Math.floor(d / 60)} 分钟`;
  const t = new Date(sec * 1000);
  const today = new Date();
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() / 1000;
  if (sec >= startToday) return `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  if (sec >= startToday - 86400) return "昨天";
  if (t.getFullYear() === today.getFullYear()) return `${t.getMonth() + 1}月${t.getDate()}日`;
  return `${t.getFullYear()}/${t.getMonth() + 1}/${t.getDate()}`;
}
export function dayLabel(sec: number): string {
  const t = new Date(sec * 1000);
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() / 1000;
  const hm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  if (sec >= start) return `今天 ${hm}`;
  if (sec >= start - 86400) return `昨天 ${hm}`;
  if (t.getFullYear() === today.getFullYear()) return `${t.getMonth() + 1}月${t.getDate()}日 ${hm}`;
  return `${t.getFullYear()}年${t.getMonth() + 1}月${t.getDate()}日 ${hm}`;
}
export const clock = (sec: number) => {
  const t = new Date(sec * 1000);
  return `${pad(t.getHours())}:${pad(t.getMinutes())}`;
};
export function fmtSize(n: number): string {
  if (!n && n !== 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const CHANNEL: Record<string, string> = { web: "网页", wechat: "微信", feishu: "飞书", qq: "QQ" };
export const channelLabel = (c: string) => CHANNEL[c] ?? c;

/** 会话列表、通知里的一行消息摘要 */
export const previewText = (m: { kind: string; text: string; meta: Record<string, any> }) =>
  m.kind === "file" ? `[文件] ${m.meta?.name ?? m.text}` : m.text;

/** 桌面端可先于后端更新，忽略旧服务返回的备注记录。 */
export const isLegacyNote = (kind: string | null, meta?: Message["meta"]) =>
  kind === "note" || (kind === "event" && meta?.event === "note");

// ---------------------------------------------------------------- 气泡分组

export type ThreadItem =
  | { t: "day"; key: string; label: string }
  | { t: "msg"; key: string; m: Message; first: boolean; last: boolean };

const GROUP_GAP = 5 * 60;
const DIVIDER_GAP = 30 * 60;
/** 气泡位置：l 骑手、r 我方（AI / 人工）、c 居中的系统事件 */
export const side = (m: Message) => (m.role === "customer" ? "l" : m.role === "system" || m.kind === "event" ? "c" : "r");

/** 插入日期分隔线，并标记连续同一发送方气泡的首尾（决定圆角、头像与时间戳） */
export function buildItems(msgs: Message[]): ThreadItem[] {
  const out: ThreadItem[] = [];
  const sameDay = (a: Message, b: Message) => new Date(a.created_at * 1000).toDateString() === new Date(b.created_at * 1000).toDateString();
  const same = (a?: Message, b?: Message) =>
    !!a && !!b && a.role === b.role &&
    side(a) !== "c" && side(b) !== "c" && Math.abs(b.created_at - a.created_at) < GROUP_GAP;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const p = msgs[i - 1];
    const n = msgs[i + 1];
    const brk = !p || !sameDay(p, m) || m.created_at - p.created_at > DIVIDER_GAP;
    if (brk) out.push({ t: "day", key: `d${m.id}`, label: dayLabel(m.created_at) });
    const first = brk || !same(p, m);
    const nextBreaks = !n || n.created_at - m.created_at > DIVIDER_GAP || !sameDay(n, m);
    const last = !same(m, n) || nextBreaks;
    out.push({ t: "msg", key: `m${m.id}`, m, first, last });
  }
  return out;
}

/** 把新消息按 id 去重并保持升序 */
export function mergeMessage(prev: Message[], m: Message): Message[] {
  if (prev.some((x) => x.id === m.id)) return prev;
  const next = [...prev, m];
  if (prev.length && prev[prev.length - 1].id > m.id) next.sort((a, b) => a.id - b.id);
  return next;
}

