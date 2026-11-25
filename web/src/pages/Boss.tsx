// 老板台：左侧按「要不要老板管」排序的会话，中间老板助理对话 / 招聘看板，右侧全局状态。
// 老板助理的后端尚未接入：对话区先用现有数据生成简报和待处理卡片，输入框禁用。
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AlignLeft, CalendarDays, Check, ChevronRight, Circle, CircleChevronDown, CircleDot, Clock3, Crown, Hand, Hash, Loader2, MessageSquare, Search, SquareCheck, Table2, Tags, Type, UserRound, type LucideIcon } from "lucide-react";
import { api, onEvent, onReconnect, useConvStore, type AgentSummary, type Board as BoardData, type BoardRow, type BossAlert, type ConversationItem, type FieldSpec } from "../core";
import { Avatar, channelLabel, cx, errText, go, href, relTime, toast, useMinuteTick } from "../ui";

const STAGES = ["新线索", "沟通中", "已推荐岗位", "待面试", "已入职", "不合适", "流失"];
const DONE_STAGES = new Set(["不合适", "流失"]);
const WINDOW_SEC = 48 * 3600;

const needsBoss = (c: ConversationItem) => c.status === "human" || c.open_handoff || !!c.has_draft;
const aiThinking = (c: ConversationItem) => (c.status === "bot" || c.status === "draft") && c.last_role === "customer" && !c.has_draft;

function useGroups() {
  const convs = useConvStore((s) => s.convs);
  return useMemo(() => {
    const all = [...(convs ?? [])].sort((a, b) => b.updated_at - a.updated_at);
    return {
      loaded: convs !== null,
      all,
      need: all.filter((c) => c.status !== "resolved" && needsBoss(c)),
      working: all.filter((c) => (c.status === "bot" || c.status === "draft") && !c.open_handoff && !c.has_draft),
      settled: all.filter((c) => c.status === "resolved"),
    };
  }, [convs]);
}

// 标注整理发现的知识 / 工具错误（第 4 类），未阅的进老板助理简报
function useBossAlerts() {
  const [alerts, setAlerts] = useState<BossAlert[]>([]);
  const load = useCallback(() => api.bossAlerts().then(setAlerts).catch(() => { /* 告警加载失败不影响简报 */ }), []);
  useEffect(() => {
    void load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => void load(), 150); };
    const offEvent = onEvent((e) => { if (e.type === "boss_alert" || e.type === "dream") schedule(); });
    const offReconnect = onReconnect(schedule);
    return () => { clearTimeout(timer); offEvent(); offReconnect(); };
  }, [load]);
  const ack = (id: number) => setAlerts((list) => list.filter((a) => a.proposal_id !== id));
  return { alerts, ack };
}

export default function Boss({ routeId, agents }: { routeId?: string; agents?: AgentSummary[] }) {
  useMinuteTick();
  const g = useGroups();
  const { alerts, ack } = useBossAlerts();
  const view = routeId === "board" ? "board" : "chat";
  const agentName = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a.name])), [agents]);
  const nameOf = (c: ConversationItem) => agentName.get(c.agent_id ?? "") ?? agentName.get("default") ?? "AI";
  return (
    <div className="flex h-full min-h-0 bg-panel">
      <BossList view={view} g={g} nameOf={nameOf} alerts={alerts.length} />
      <section className="flex min-w-0 flex-1 flex-col">
        {view === "board" ? <Board agents={agents} nameOf={nameOf} /> : <BossChat g={g} nameOf={nameOf} alerts={alerts} onAck={ack} />}
      </section>
      {view === "chat" && <StatusPanel all={g.all} agents={agents} />}
    </div>
  );
}

// ---------------------------------------------------------------- 左栏

function BossList({ view, g, nameOf, alerts }: { view: string; g: ReturnType<typeof useGroups>; nameOf: (c: ConversationItem) => string; alerts: number }) {
  const [showSettled, setShowSettled] = useState(false);
  const total = g.need.length + alerts;
  return (
    <aside className="hidden w-[288px] shrink-0 flex-col border-r border-line bg-sunken lg:flex">
      <div className="flex h-14 shrink-0 items-center px-4 text-[14px] font-semibold">老板台</div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        <a href={href("boss")} className={cx("boss-head", view === "chat" && "boss-head-on")}>
          <span className="boss-mark"><Crown className="h-3.5 w-3.5" aria-hidden /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13.5px] font-medium">老板助理</span>
            <span className="block truncate text-2xs text-faint">{total ? `${total} 件事等你处理` : "一切正常"}</span>
          </span>
        </a>
        <div className="ml-[22px] mt-1 border-l border-line pl-2">
          <a href={href("boss")} className={cx("boss-sub", view === "chat" && "boss-sub-on")}><MessageSquare className="h-3.5 w-3.5" aria-hidden />对话</a>
          <a href={href("boss", "board")} className={cx("boss-sub", view === "board" && "boss-sub-on")}><Table2 className="h-3.5 w-3.5" aria-hidden />骑手总表
            <span className="ml-auto tabular-nums text-faint">{g.all.length}</span></a>
        </div>

        <Section title="需要你" count={g.need.length} tone="warn">
          {g.need.map((c) => <Row key={c.contact_id} c={c} icon={<Hand className="h-3.5 w-3.5 text-warn" aria-hidden />}
            sub={c.open_handoff ? "转人工" : c.has_draft ? "草稿待发" : "人工处理中"} subTone="warn" />)}
          {g.loaded && !g.need.length && <p className="px-2.5 py-1.5 text-2xs text-faint">暂无</p>}
        </Section>

        <Section title="进行中" count={g.working.length}>
          {g.working.slice(0, 30).map((c) => <Row key={c.contact_id} c={c}
            icon={aiThinking(c) ? <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" aria-label="AI 回复中" /> : <Circle className="h-3 w-3 text-faint" aria-hidden />}
            sub={aiThinking(c) ? `${nameOf(c)} 回复中` : `等骑手回复 · ${relTime(c.updated_at)}`} />)}
        </Section>

        <button type="button" className="boss-section mt-3 w-full" aria-expanded={showSettled} onClick={() => setShowSettled((v) => !v)}>
          <ChevronRight className={cx("h-3 w-3 transition-transform", showSettled && "rotate-90")} aria-hidden />已沉淀
          <span className="ml-auto tabular-nums">{g.settled.length}</span>
        </button>
        {showSettled && g.settled.slice(0, 50).map((c) => <Row key={c.contact_id} c={c} icon={<Check className="h-3.5 w-3.5 text-faint" aria-hidden />} sub={relTime(c.updated_at)} />)}
      </div>
    </aside>
  );
}

function Section({ title, count, tone, children }: { title: string; count: number; tone?: "warn"; children: ReactNode }) {
  return <div className="mt-3">
    <div className="boss-section">
      {tone === "warn" && count > 0 && <span className="h-1.5 w-1.5 rounded-full bg-warn" aria-hidden />}
      {title}<span className="ml-auto tabular-nums">{count}</span>
    </div>
    {children}
  </div>;
}

function Row({ c, icon, sub, subTone }: { c: ConversationItem; icon: ReactNode; sub: string; subTone?: "warn" }) {
  return <a href={href("inbox", c.contact_id)} className="boss-row">
    <span className="mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center">{icon}</span>
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-2">
        <span className="truncate text-[13px] font-medium">{c.name}</span>
        <span className={cx("ml-auto shrink-0 text-2xs", subTone === "warn" ? "text-warn" : "text-faint")}>{sub}</span>
      </span>
      <span className="block truncate text-[12.5px] text-muted">{c.last_text || " "}</span>
    </span>
  </a>;
}

// ---------------------------------------------------------------- 中间：老板助理

function BossChat({ g, nameOf, alerts, onAck }: { g: ReturnType<typeof useGroups>; nameOf: (c: ConversationItem) => string; alerts: BossAlert[]; onAck: (id: number) => void }) {
  const stages = countStages(g.all);
  const shown = g.need.slice(0, 6);
  const total = g.need.length + alerts.length;
  return <>
    <header className="flex h-14 shrink-0 items-center gap-2.5 border-b border-line px-5">
      <span className="boss-mark"><Crown className="h-3.5 w-3.5" aria-hidden /></span>
      <h1 className="text-[14px] font-semibold">老板助理</h1>
      <span className="text-2xs text-faint">可查看全部 {g.all.length} 个会话</span>
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[680px] flex-col gap-6 px-6 py-6">
        <Bubble>
          <p className="font-medium">{total ? `有 ${total} 件事等你处理。` : "目前没有需要你处理的事。"}</p>
          <dl className="boss-stats">
            {["新线索", "沟通中", "待面试", "已入职"].map((s) => <div key={s}><dd>{stages.get(s) ?? 0}</dd><dt>{s}</dt></div>)}
          </dl>
        </Bubble>
        {alerts.map((a) => <AlertCard key={a.proposal_id} a={a} onAck={onAck} />)}
        {shown.map((c) => <Ask key={c.contact_id} c={c} agent={nameOf(c)} />)}
        {g.need.length > shown.length && <p className="pl-10 text-2xs text-faint">还有 {g.need.length - shown.length} 件在左侧「需要你」</p>}
      </div>
    </div>
    <div className="shrink-0 px-6 pb-5">
      <div className="mx-auto max-w-[632px] rounded-xl border border-line bg-panel px-3.5 py-3">
        <textarea disabled rows={2} className="w-full resize-none bg-transparent text-[13.5px] outline-none placeholder:text-faint" placeholder="交代一件事，或问问今天的情况" aria-label="给老板助理发消息" />
        <div className="flex items-center text-2xs text-faint">老板助理接入后可用<button type="button" disabled className="btn-primary ml-auto h-7 px-3 text-[12.5px] opacity-50">发送</button></div>
      </div>
    </div>
  </>;
}

function Bubble({ children }: { children: ReactNode }) {
  return <div className="flex gap-3">
    <span className="boss-mark mt-0.5"><Crown className="h-3.5 w-3.5" aria-hidden /></span>
    <div className="min-w-0 flex-1 text-[13.5px] leading-[22px]">{children}</div>
  </div>;
}

function Ask({ c, agent }: { c: ConversationItem; agent: string }) {
  const [busy, setBusy] = useState(false);
  const act = (status: "bot" | "resolved", done: string) => {
    setBusy(true);
    api.setStatus(c.contact_id, status).then(() => toast(done, "ok")).catch((e) => toast(errText(e), "error")).finally(() => setBusy(false));
  };
  return <Bubble>
    <p><span className="font-medium">{c.name}</span>{c.open_handoff ? ` 由 ${agent} 转给你` : " 在人工处理中"}<span className="ml-2 text-2xs text-faint">{relTime(c.updated_at)}</span></p>
    <div className="boss-ask">
      {c.last_text && <p className="boss-quote">{c.last_text}</p>}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="btn-primary h-7 px-3 text-[12.5px]" onClick={() => go("inbox", c.contact_id)}>我来接手</button>
        <button type="button" className="btn-outline h-7 px-3 text-[12.5px]" disabled={busy} onClick={() => act("bot", `已交还 ${agent}`)}>交还 AI</button>
        <button type="button" className="btn-ghost h-7 px-3 text-[12.5px]" disabled={busy} onClick={() => act("resolved", "已标记解决")}>标记解决</button>
      </div>
    </div>
  </Bubble>;
}

function AlertCard({ a, onAck }: { a: BossAlert; onAck: (id: number) => void }) {
  const [busy, setBusy] = useState(false);
  const kind = a.data_source_issue ? `工具数据源异常 · ${a.tool_name ?? "未知工具"}` : `知识库事实有误 · ${a.target_ref ?? "未知文档"}`;
  const ack = () => {
    setBusy(true);
    api.ackBossAlert(a.proposal_id).then(() => { onAck(a.proposal_id); toast("已标记已阅", "ok"); })
      .catch((e) => { toast(errText(e), "error"); setBusy(false); });
  };
  const show = (t: string) => t.replace(/<sep>/g, " ");
  return <Bubble>
    <p><span className="font-medium">{a.persona_name || a.persona_id}</span> 的标注整理<span className="ml-2 text-2xs text-faint">{relTime(a.created_at)}</span></p>
    <div className="boss-ask" role="group" aria-label={kind}>
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <span className={cx("pill", a.data_source_issue ? "pill-warn" : "pill-red")}>{kind}</span>
        {a.sensitive && <span className="pill pill-red">敏感</span>}
      </div>
      <p className="font-medium">{a.title}</p>
      {a.rationale && <p className="mt-0.5 text-[13px] text-muted">{a.rationale}</p>}
      {(a.before_text || a.after_text) && <p className="boss-quote mt-2">
        {a.before_text && <del className="text-faint">{show(a.before_text)}</del>}
        {a.before_text && a.after_text && <span aria-hidden> → </span>}
        {a.after_text && <ins className="text-fg no-underline">{show(a.after_text)}</ins>}
      </p>}
      <div className={cx("flex flex-wrap gap-1.5", !(a.before_text || a.after_text) && "mt-3")}>
        <button type="button" className="btn-primary h-7 px-3 text-[12.5px]" onClick={() => go("personas", `${a.persona_id}@${a.persona_version}`)}>去人格页处理</button>
        <button type="button" className="btn-ghost h-7 px-3 text-[12.5px]" disabled={busy} onClick={ack}>标记已阅</button>
      </div>
    </div>
  </Bubble>;
}

// ---------------------------------------------------------------- 中间：骑手总表

type Situation = { key: "need" | "human" | "ai" | "wait" | "done"; label: string; pill: string };
function situation(r: BoardRow): Situation {
  if (r.open_handoff) return { key: "need", label: "需要接手", pill: "pill-warn" };
  if (r.has_draft) return { key: "need", label: "草稿待审", pill: "pill-blue" };
  if (r.status === "human") return { key: "human", label: "人工处理中", pill: "pill-gray" };
  if (r.status === "resolved") return { key: "done", label: "已解决", pill: "pill-ok" };
  if (r.status === "draft") return { key: "wait", label: "草稿模式", pill: "pill-blue" };
  if (r.last_role === "customer") return { key: "ai", label: "AI 回复中", pill: "pill-blue" };
  return { key: "wait", label: "等骑手回复", pill: "pill-gray" };
}
const ORDER = { need: 0, human: 1, ai: 2, wait: 3, done: 4 };
const STAGE_PILL: Record<string, string> = { 沟通中: "pill-blue", 已推荐岗位: "pill-blue", 待面试: "pill-warn", 已入职: "pill-ok", 不合适: "pill-red", 流失: "pill-red" };

const txt = (v: unknown) => (v === null || v === undefined || v === "" ? "" : Array.isArray(v) ? v.join("、") : String(v));
const Pill = ({ text, tone = "pill-gray" }: { text: string; tone?: string }) => (text ? <span className={cx("pill", tone)}>{text}</span> : null);
const Tick = ({ v }: { v: unknown }) => v === true || v === false
  ? <span className={cx("tick", v && "tick-on")} role="img" aria-label={v ? "有" : "无"}>{v && <Check className="h-3 w-3" strokeWidth={3} aria-hidden />}</span> : null;

type Col = { key: string; label: string; icon: LucideIcon; w: number; cell: (r: BoardRow) => ReactNode; title?: (r: BoardRow) => string };

// 档案字段自动成列：_schema.yaml 加字段，表里就多一列。编号和称呼已在首列。
const HIDDEN_FIELDS = new Set(["id", "name"]);
const FIELD_LOOK: Record<FieldSpec["type"], { icon: LucideIcon; w: number }> = {
  string: { icon: AlignLeft, w: 140 }, int: { icon: Hash, w: 72 }, bool: { icon: SquareCheck, w: 96 },
  enum: { icon: CircleChevronDown, w: 112 }, list: { icon: Tags, w: 160 }, date: { icon: CalendarDays, w: 120 },
};
const FIELD_W: Record<string, number> = { address: 180, phone: 128, interview_at: 150, interview_location: 150, intended_job: 150 };
function fieldCol(f: FieldSpec): Col {
  const look = FIELD_LOOK[f.type] ?? FIELD_LOOK.string;
  const val = (r: BoardRow) => (f.name === "stage" ? r.stage || r.meta.stage : f.name === "channel" ? channelLabel(r.channel) : r.meta[f.name]);
  const cell = (r: BoardRow): ReactNode => {
    const v = val(r);
    if (f.type === "bool") return <Tick v={v} />;
    if (f.type === "enum") return <Pill text={txt(v)} tone={f.name === "stage" ? STAGE_PILL[txt(v)] : undefined} />;
    if (f.type === "list" && Array.isArray(v)) return <span className="flex gap-1">{v.map((t) => <Pill key={String(t)} text={String(t)} />)}</span>;
    return txt(v);
  };
  return { key: f.name, label: f.label, icon: look.icon, w: FIELD_W[f.name] ?? look.w, cell, title: f.type === "string" ? (r) => txt(val(r)) : undefined };
}

function Board({ agents, nameOf }: { agents?: AgentSummary[]; nameOf: (c: ConversationItem) => string }) {
  const convs = useConvStore((s) => s.convs);
  const [data, setData] = useState<BoardData>();
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"all" | "need" | "active" | "done">("all");
  const [agent, setAgent] = useState<string | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => { api.board().then((d) => { setData(d); setError(""); }).catch((e) => setError(errText(e))); }, [convs]);
  const avatarOf = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a.avatar])), [agents]);
  const rows = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return (data?.rows ?? []).map((r) => ({ r, s: situation(r) }))
      .filter(({ r, s }) => (filter === "all" || (filter === "need" ? s.key === "need" || s.key === "human" : filter === "done" ? s.key === "done" : s.key === "ai" || s.key === "wait"))
        && (!agent || (r.agent_id ?? "default") === agent)
        && (!kw || `${r.name} ${JSON.stringify(r.meta)}`.toLowerCase().includes(kw)))
      .sort((a, b) => ORDER[a.s.key] - ORDER[b.s.key] || b.r.updated_at - a.r.updated_at);
  }, [data, filter, agent, q]);
  const need = data?.rows.filter((r) => r.status !== "resolved" && (r.open_handoff || r.status === "human" || r.has_draft)).length ?? 0;
  const cols: Col[] = [
    { key: "sit", label: "状况", icon: CircleDot, w: 116, cell: (r) => { const s = situation(r); return <Pill text={s.label} tone={s.pill} />; } },
    { key: "note", label: "说明", icon: AlignLeft, w: 300, title: (r) => r.handoff?.reason ?? r.last_text,
      cell: (r) => r.handoff ? <>{r.handoff.urgency === "high" && <span className="mr-1.5 font-medium text-danger">紧急</span>}{r.handoff.reason}</>
        : <span className="text-muted">{r.last_role === "agent" ? "AI：" : r.last_role === "customer" ? "骑手：" : ""}{r.last_text}</span> },
    ...(data?.schema ?? []).filter((f) => !HIDDEN_FIELDS.has(f.name)).map(fieldCol),
    { key: "agent", label: "负责员工", icon: UserRound, w: 140, cell: (r) => <span className="flex items-center gap-1.5"><Avatar name={nameOf(r)} image={avatarOf.get(r.agent_id ?? "default")} size={18} /><span className="truncate">{nameOf(r)}</span></span> },
    { key: "at", label: "更新时间", icon: Clock3, w: 112, cell: (r) => <span className="text-muted">{relTime(r.updated_at)}</span> },
  ];
  const views = [["all", "全部", data?.rows.length], ["need", "需要你", need], ["active", "AI 处理中"], ["done", "已解决"]] as const;
  return <>
    <header className="shrink-0 px-6 pt-5">
      <h1 className="text-[20px] font-semibold leading-7">骑手总表</h1>
      <div className="mt-3 flex items-center gap-1 border-b border-line">
        {views.map(([k, l, n]) => <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}
          className={cx("view-tab", filter === k && "view-tab-on")}>{l}{n !== undefined && n > 0 && <span className={cx("tabular-nums", k === "need" ? "text-warn" : "text-faint")}>{n}</span>}</button>)}
        <div className="ml-auto flex items-center gap-1.5 pb-1.5">
          <select className="tool-btn" aria-label="负责员工" value={agent ?? ""} onChange={(e) => setAgent(e.target.value || null)}>
            <option value="">全部员工</option>
            {agents?.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <label className="tool-btn w-44 gap-1.5"><Search className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
            <input className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint" placeholder="搜索" aria-label="搜索骑手" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        </div>
      </div>
    </header>
    <div className="min-h-0 flex-1 overflow-auto px-6 pb-6">
      {error ? <p className="py-6 text-[13px] text-danger">{error}</p> : !data ? <div className="py-6"><Loader2 className="h-4 w-4 animate-spin text-faint" /></div> :
      <table className="db-table" style={{ width: 180 + cols.reduce((n, c) => n + c.w, 0) }}>
        <colgroup><col style={{ width: 180 }} />{cols.map((c) => <col key={c.key} style={{ width: c.w }} />)}</colgroup>
        <thead><tr>
          <th className="sticky left-0 z-20"><span className="db-th"><Type className="h-3.5 w-3.5" aria-hidden />骑手</span></th>
          {cols.map(({ key, label: l, icon: Icon }) => <th key={key}><span className="db-th"><Icon className="h-3.5 w-3.5" aria-hidden />{l}</span></th>)}
        </tr></thead>
        <tbody>
          {rows.map(({ r, s }) => <tr key={r.contact_id} onClick={() => go("inbox", r.contact_id)} className={cx(s.key === "need" && "db-tr-need", s.key === "done" && "db-tr-done")}>
            <td className="sticky left-0 z-10"><span className="flex items-center gap-2">
              <Avatar name={r.name} size={20} /><span className="truncate font-medium">{r.name}</span>
              <a href={href("inbox", r.contact_id)} onClick={(e) => e.stopPropagation()} className="db-open">打开</a></span></td>
            {cols.map((c) => { const v = c.cell(r); return <td key={c.key} title={c.title?.(r)}>{v === "" || v === null ? null : v}</td>; })}
          </tr>)}
          {!rows.length && <tr><td colSpan={cols.length + 1} className="py-10 text-center text-faint">没有符合条件的骑手</td></tr>}
        </tbody>
      </table>}
      {data && <p className="mt-2 px-2 text-2xs text-faint">共 {rows.length} 位</p>}
    </div>
  </>;
}

// ---------------------------------------------------------------- 右栏

function countStages(all: ConversationItem[]) {
  const m = new Map<string, number>();
  for (const c of all) m.set(c.stage || "新线索", (m.get(c.stage || "新线索") ?? 0) + 1);
  return m;
}

function StatusPanel({ all, agents }: { all: ConversationItem[]; agents?: AgentSummary[] }) {
  const [tab, setTab] = useState<"status" | "follow" | "memory">("status");
  const stages = countStages(all);
  const max = Math.max(1, ...stages.values());
  const now = Date.now() / 1000;
  const upcoming = all.filter((c) => c.status !== "resolved").flatMap((c) => {
    const age = now - c.updated_at;
    if (c.last_role === "customer" && c.channel.startsWith("wechat") && WINDOW_SEC - age < 12 * 3600 && age < WINDOW_SEC)
      return [{ c, when: `${Math.max(1, Math.round((WINDOW_SEC - age) / 3600))} 小时`, text: "微信回复窗口到期", urgent: true }];
    if (c.last_role === "customer" && age > 600) return [{ c, when: relTime(c.updated_at), text: "骑手在等回复", urgent: age > 3600 }];
    if (c.last_role !== "customer" && age > 86400) return [{ c, when: `${Math.floor(age / 86400)} 天`, text: "骑手没回复", urgent: false }];
    return [];
  }).sort((a, b) => Number(b.urgent) - Number(a.urgent)).slice(0, 8);
  const per = (id: string, f: (c: ConversationItem) => boolean) => all.filter((c) => (c.agent_id ?? "default") === id && c.status !== "resolved" && f(c)).length;
  const tabs = [["status", "状态"], ["follow", "跟进"], ["memory", "记忆"]] as const;
  return (
    <aside className="hidden w-[320px] shrink-0 flex-col border-l border-line xl:flex">
      <nav className="flex h-14 shrink-0 items-end gap-5 border-b border-line px-4" role="tablist">
        {tabs.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
          className={cx("border-b-2 pb-3.5 text-[13px]", tab === k ? "border-fg font-medium text-fg" : "border-transparent text-faint hover:text-fg")}>{label}</button>)}
      </nav>
      {tab !== "status" ? <p className="p-5 text-[13px] text-faint">{tab === "follow" ? "跟进事项" : "老板记忆"}在老板助理接入后显示</p> :
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Panel title="AI 员工" link={href("agents")}>
          {agents?.map((a) => {
            const human = per(a.id, needsBoss);
            return <a key={a.id} href={href("agents", a.id)} className="flex items-center gap-2.5 rounded-md px-1 py-1.5 hover:bg-hover">
              <Avatar name={a.name} image={a.avatar} size={26} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">{a.name}</span>
                {a.persona_name && a.persona_name !== a.name && <span className="block truncate text-2xs text-faint">{a.persona_name}</span>}
              </span>
              {a.enabled ? <span className="text-right text-2xs tabular-nums text-muted">接待 {per(a.id, (c) => c.status === "bot" || c.status === "draft")}
                {human > 0 && <span className="block text-warn">需要你 {human}</span>}</span>
                : <span className="text-2xs text-faint">已停用</span>}
            </a>;
          })}
        </Panel>
        <Panel title="招聘阶段" link={href("boss", "board")}>
          <div className="flex flex-col gap-2 px-1">
            {STAGES.filter((s) => !DONE_STAGES.has(s)).map((s) => <div key={s} className="grid grid-cols-[76px_1fr_24px] items-center gap-2 text-[12.5px] text-muted">
              {s}<span className="h-1.5 overflow-hidden rounded-full bg-hover"><span className="block h-full rounded-full bg-primary/70" style={{ width: `${((stages.get(s) ?? 0) / max) * 100}%` }} /></span>
              <span className="text-right tabular-nums">{stages.get(s) ?? 0}</span></div>)}
          </div>
        </Panel>
        <Panel title="接下来">
          {upcoming.length ? upcoming.map(({ c, when, text, urgent }) => <a key={c.contact_id} href={href("inbox", c.contact_id)} className="flex gap-3 rounded-md px-1 py-1.5 text-[13px] hover:bg-hover">
            <span className={cx("w-14 shrink-0 text-2xs leading-5", urgent ? "font-medium text-danger" : "text-faint")}>{when}</span>
            <span className="min-w-0 flex-1 truncate">{c.name} · <span className="text-muted">{text}</span></span>
          </a>) : <p className="px-1 text-[13px] text-faint">暂无</p>}
        </Panel>
        <Panel title="后台任务" last><p className="px-1 text-[13px] text-faint">暂无</p></Panel>
      </div>}
    </aside>
  );
}

function Panel({ title, link, last, children }: { title: string; link?: string; last?: boolean; children: ReactNode }) {
  return <section className={cx("px-4 py-4", !last && "border-b border-line")}>
    <h2 className="mb-2 flex items-center px-1 text-2xs font-medium text-faint">{title}
      {link && <a href={link} className="ml-auto text-primary hover:underline">查看</a>}</h2>
    {children}
  </section>;
}
