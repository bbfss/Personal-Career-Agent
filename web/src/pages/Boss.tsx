// 老板台：左侧按「要不要老板管」排序的会话，中间老板助理对话 / 招聘看板，右侧全局状态。
// 所有已启用设备的会话、告警和骑手总表合并展示；写操作走各条记录所属设备。
// 老板助理的后端尚未接入：对话区先用现有数据生成简报和待处理卡片，输入框禁用。
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlignLeft, CalendarDays, Check, ChevronRight, Circle, CircleChevronDown, CircleDot, Clock3, Crown, Hand, Hash, Loader2, MessageSquare, Search, SquareCheck, Table2, Tags, Type, UserRound, type LucideIcon } from "lucide-react";
import {
  makeRef, refKey, useAllAgents, useConn, useConnections, useDeviceKey, useMergedConvs,
  type AgentSummary, type Board as BoardData, type BoardRow, type BossAlert, type DeviceConn, type DeviceKey, type DevicePlatform,
  type FieldSpec, type ScopedAgent, type ScopedConversation,
} from "../core";
import { Avatar, channelLabel, cx, DeviceBadge, DeviceIcon, errText, go, href, relTime, toast, useMinuteTick } from "../ui";

const STAGES = ["新线索", "沟通中", "已推荐岗位", "待面试", "已入职", "不合适", "流失"];
const DONE_STAGES = new Set(["不合适", "流失"]);
const WINDOW_SEC = 48 * 3600;

type Conv = ScopedConversation;
type Scope = { device: DeviceKey; deviceName: string; devicePlatform: DevicePlatform | null; deviceOnline: boolean; refKey: string };
const scopeOf = (c: DeviceConn, id: string): Scope => ({
  device: c.key, deviceName: c.name, devicePlatform: c.platform, deviceOnline: c.status.phase === "online", refKey: refKey(makeRef(c.key, id)),
});

const needsBoss = (c: Conv) => c.status === "human" || c.open_handoff || !!c.has_draft;
const aiThinking = (c: Conv) => (c.status === "bot" || c.status === "draft") && c.last_role === "customer" && !c.has_draft;

/** 已启用设备，本机在前 */
function useEnabled() {
  const conns = useConnections();
  return useMemo(() => conns.filter((c) => c.enabled).sort((a, b) => Number(b.isLocal) - Number(a.isLocal)), [conns]);
}

/** 按 (device, agent_id) 找负责员工；未指派时回退到该设备的默认员工 */
type Owned = { device: DeviceKey; agent_id?: string | null };
function useStaff(agents: ScopedAgent[]) {
  return useMemo(() => {
    const byKey = new Map(agents.map((a) => [a.refKey, a]));
    const defaults = new Map<DeviceKey, string>();
    for (const a of agents) if (a.default) defaults.set(a.device, a.id);
    const defaultOf = (d: DeviceKey) => defaults.get(d) ?? "default";
    const keyOf = (x: Owned) => refKey(makeRef(x.device, x.agent_id ?? defaultOf(x.device)));
    const of = (x: Owned) => byKey.get(keyOf(x)) ?? byKey.get(refKey(makeRef(x.device, defaultOf(x.device))));
    return { keyOf, of, nameOf: (x: Owned) => of(x)?.name ?? "AI" };
  }, [agents]);
}
type Staff = ReturnType<typeof useStaff>;

function useGroups() {
  const convs = useMergedConvs().convs;
  return useMemo(() => {
    const all = convs ?? [];
    return {
      loaded: convs !== null,
      all,
      need: all.filter((c) => c.status !== "resolved" && needsBoss(c)),
      working: all.filter((c) => (c.status === "bot" || c.status === "draft") && !c.open_handoff && !c.has_draft),
      settled: all.filter((c) => c.status === "resolved"),
    };
  }, [convs]);
}

// 提议机制发现的知识 / 工具错误（第 4 类），未阅的进老板助理简报；各设备并行拉取后合并
type ScopedAlert = BossAlert & Scope & { identityKey: string };
function useBossAlerts(enabled: DeviceConn[]) {
  const [byIdentity, setByIdentity] = useState<Record<string, ScopedAlert[]>>({});
  const sig = enabled.map((c) => `${c.identityKey}:${c.generation}:${c.status.phase}`).join("|");
  useEffect(() => {
    let stopped = false;
    const offs: (() => void)[] = [];
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    for (const c of enabled) {
      const idKey = c.identityKey;
      const load = () => {
        if (c.status.phase !== "online") return;
        const gen = c.generation;
        c.client.bossAlerts().then((list) => {
          if (stopped || gen !== c.generation) return;
          setByIdentity((m) => ({ ...m, [idKey]: list.map((a) => ({ ...a, ...scopeOf(c, String(a.proposal_id)), identityKey: idKey })) }));
        }).catch(() => { /* 告警加载失败不影响简报 */ });
      };
      const schedule = () => {
        clearTimeout(timers.get(idKey));
        timers.set(idKey, setTimeout(() => { timers.delete(idKey); load(); }, 150));
      };
      load();
      offs.push(c.events.onEvent((e) => { if (e.type === "boss_alert" || e.type === "proposal") schedule(); }), c.events.onReconnect(schedule));
    }
    return () => { stopped = true; timers.forEach(clearTimeout); timers.clear(); offs.forEach((off) => off()); };
  }, [sig]); // eslint-disable-line react-hooks/exhaustive-deps
  const alerts = useMemo(() => enabled.flatMap((c) => (byIdentity[c.identityKey] ?? []).map((a) => ({ ...a, deviceOnline: c.status.phase === "online" })))
    .sort((a, b) => b.created_at - a.created_at), [byIdentity, sig]); // eslint-disable-line react-hooks/exhaustive-deps
  const ack = (a: ScopedAlert) => setByIdentity((m) => ({ ...m, [a.identityKey]: (m[a.identityKey] ?? []).filter((x) => x.proposal_id !== a.proposal_id) }));
  return { alerts, ack };
}

export default function Boss({ routeId }: { routeId?: string; agents?: AgentSummary[] }) {
  useMinuteTick();
  const route = useDeviceKey();
  const enabled = useEnabled();
  const multi = enabled.length > 1 || route !== "local";
  const agents = useAllAgents();
  const staff = useStaff(agents);
  const g = useGroups();
  const { alerts, ack } = useBossAlerts(enabled);
  const view = routeId === "board" ? "board" : "chat";
  return (
    <div className="flex h-full min-h-0 bg-panel">
      <BossList view={view} g={g} staff={staff} alerts={alerts.length} multi={multi} />
      <section className="flex min-w-0 flex-1 flex-col">
        {view === "board" ? <Board enabled={enabled} agents={agents} staff={staff} multi={multi} />
          : <BossChat g={g} staff={staff} alerts={alerts} onAck={ack} multi={multi} />}
      </section>
      {view === "chat" && <StatusPanel all={g.all} agents={agents} staff={staff} multi={multi} />}
    </div>
  );
}

// ---------------------------------------------------------------- 左栏

function BossList({ view, g, staff, alerts, multi }: { view: string; g: ReturnType<typeof useGroups>; staff: Staff; alerts: number; multi: boolean }) {
  const [showSettled, setShowSettled] = useState(false);
  const total = g.need.length + alerts;
  return (
    <aside className="hidden w-[288px] shrink-0 flex-col border-r border-line bg-sunken lg:flex">
      <div className="flex h-14 shrink-0 items-center px-4 text-[14px] font-semibold">老板台</div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        <a href={href("boss")} className={cx("boss-head", view === "chat" && "boss-head-on")}>
          <span className="boss-mark"><Crown className="h-3.5 w-3.5" aria-hidden /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-medium">老板助理</span>
            <span className="block truncate text-2xs text-faint">{total ? `${total} 件事等你处理` : "一切正常"}</span>
          </span>
        </a>
        <div className="ml-[22px] mt-1 border-l border-line pl-2">
          <a href={href("boss")} className={cx("boss-sub", view === "chat" && "boss-sub-on")}><MessageSquare className="h-3.5 w-3.5" aria-hidden />对话</a>
          <a href={href("boss", "board")} className={cx("boss-sub", view === "board" && "boss-sub-on")}><Table2 className="h-3.5 w-3.5" aria-hidden />骑手总表
            <span className="ml-auto tabular-nums text-faint">{g.all.length}</span></a>
        </div>

        <Section title="需要你" count={g.need.length} tone="warn">
          {g.need.map((c) => <Row key={c.refKey} c={c} multi={multi} icon={<Hand className="h-3.5 w-3.5 text-warn" aria-hidden />}
            sub={c.open_handoff ? "转人工" : c.has_draft ? "待审批" : "人工处理中"} subTone="warn" />)}
          {g.loaded && !g.need.length && <p className="px-2.5 py-1.5 text-2xs text-faint">暂无</p>}
        </Section>

        <Section title="进行中" count={g.working.length}>
          {g.working.slice(0, 30).map((c) => <Row key={c.refKey} c={c} multi={multi}
            icon={aiThinking(c) ? <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" aria-label="AI 回复中" /> : <Circle className="h-3 w-3 text-faint" aria-hidden />}
            sub={aiThinking(c) ? `${staff.nameOf(c)} 回复中` : `等骑手回复 · ${relTime(c.updated_at)}`} />)}
        </Section>

        <button type="button" className="boss-section mt-3 w-full" aria-expanded={showSettled} onClick={() => setShowSettled((v) => !v)}>
          <ChevronRight className={cx("h-3 w-3 transition-transform", showSettled && "rotate-90")} aria-hidden />已沉淀
          <span className="ml-auto tabular-nums">{g.settled.length}</span>
        </button>
        {showSettled && g.settled.slice(0, 50).map((c) => <Row key={c.refKey} c={c} multi={multi} icon={<Check className="h-3.5 w-3.5 text-faint" aria-hidden />} sub={relTime(c.updated_at)} />)}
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

function Row({ c, icon, sub, subTone, multi }: { c: Conv; icon: ReactNode; sub: string; subTone?: "warn"; multi: boolean }) {
  return <a href={href("inbox", c.contact_id, c.device)} className="boss-row">
    <span className="mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center">{icon}</span>
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-2">
        <span className="truncate text-[13px] font-medium">{c.name}</span>
        {multi && <DeviceBadge compact name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} />}
        <span className={cx("ml-auto shrink-0 text-2xs", subTone === "warn" ? "text-warn" : "text-faint")}>{sub}</span>
      </span>
      <span className="block truncate text-[13px] text-muted">{c.last_text || " "}</span>
    </span>
  </a>;
}

// ---------------------------------------------------------------- 中间：老板助理

function BossChat({ g, staff, alerts, onAck, multi }: { g: ReturnType<typeof useGroups>; staff: Staff; alerts: ScopedAlert[]; onAck: (a: ScopedAlert) => void; multi: boolean }) {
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
        {alerts.map((a) => <AlertCard key={a.refKey} a={a} onAck={onAck} multi={multi} />)}
        {shown.map((c) => <Ask key={c.refKey} c={c} agent={staff.nameOf(c)} multi={multi} />)}
        {g.need.length > shown.length && <p className="pl-10 text-2xs text-faint">还有 {g.need.length - shown.length} 件在左侧「需要你」</p>}
      </div>
    </div>
    <div className="shrink-0 px-6 pb-5">
      <div className="mx-auto max-w-[632px] rounded-xl border border-line bg-panel px-3.5 py-3">
        <textarea disabled rows={2} className="w-full resize-none bg-transparent text-[14px] outline-none placeholder:text-faint" placeholder="交代一件事，或问问今天的情况" aria-label="给老板助理发消息" />
        <div className="flex items-center text-2xs text-faint">老板助理接入后可用<button type="button" disabled className="btn-primary ml-auto h-7 px-3 text-[13px] opacity-50">发送</button></div>
      </div>
    </div>
  </>;
}

function Bubble({ children }: { children: ReactNode }) {
  return <div className="flex gap-3">
    <span className="boss-mark mt-0.5"><Crown className="h-3.5 w-3.5" aria-hidden /></span>
    <div className="min-w-0 flex-1 text-[14px] leading-[22px]">{children}</div>
  </div>;
}

const Source = ({ x }: { x: Scope }) => <DeviceBadge name={x.deviceName} platform={x.devicePlatform} offline={!x.deviceOnline} className="ml-2 align-middle" />;

function Ask({ c, agent, multi }: { c: Conv; agent: string; multi: boolean }) {
  const conn = useConn(c.device);
  const [busy, setBusy] = useState(false);
  const act = (status: "bot" | "resolved", done: string) => {
    if (!conn) return;
    setBusy(true);
    conn.client.setStatus(c.contact_id, status).then(() => toast(done, "ok")).catch((e) => toast(errText(e), "error")).finally(() => setBusy(false));
  };
  const locked = busy || !conn?.canOperate;
  return <Bubble>
    <p><span className="font-medium">{c.name}</span>{c.open_handoff ? ` 由 ${agent} 转给你` : " 在人工处理中"}
      {multi && <Source x={c} />}<span className="ml-2 text-2xs text-faint">{relTime(c.updated_at)}</span></p>
    <div className="boss-ask">
      {c.last_text && <p className="boss-quote">{c.last_text}</p>}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="btn-primary h-7 px-3 text-[13px]" onClick={() => go("inbox", c.contact_id, c.device)}>我来接手</button>
        <button type="button" className="btn-outline h-7 px-3 text-[13px]" disabled={locked} onClick={() => act("bot", `已交还 ${agent}`)}>交还 AI</button>
        <button type="button" className="btn-ghost h-7 px-3 text-[13px]" disabled={locked} onClick={() => act("resolved", "已标记解决")}>标记解决</button>
      </div>
    </div>
  </Bubble>;
}

const alertFlag = (a: BossAlert, f: string) => !!a.flags?.includes(f) || a.payload?.action === f;
function alertKind(a: BossAlert): { label: string; pill: string } {
  if (alertFlag(a, "conflict")) return { label: "口径冲突", pill: "pill-red" };
  if (alertFlag(a, "commitment")) return { label: "个人例外承诺", pill: "pill-warn" };
  if (a.data_source_issue) return { label: `工具数据源异常 · ${a.tool_name ?? "未知工具"}`, pill: "pill-warn" };
  if (a.target === "wiki_fact") return { label: "业务口径待审", pill: "pill-red" };
  if (a.target === "skill_sop") return { label: "SOP 待审", pill: "pill-blue" };
  return { label: "提议待审", pill: "pill-gray" };
}
/** 公司级提议去知识库 / 技能的待审队列；告警未带 scope 时按目标推断（数据源异常仍在人格页排查） */
function alertDest(a: ScopedAlert): { label: string; open: () => void } {
  const company = a.scope ? a.scope === "company" : !a.data_source_issue && (a.target === "wiki_fact" || a.target === "skill_sop");
  if (company && a.target === "skill_sop") return { label: "去技能页处理", open: () => go("skills", "pending", a.device) };
  if (company && a.target === "wiki_fact") return { label: "去知识库处理", open: () => go("wiki", "pending", a.device) };
  return { label: "去人格页处理", open: () => go("personas", `${a.persona_id}@${a.persona_version}`, a.device) };
}

function AlertCard({ a, onAck, multi }: { a: ScopedAlert; onAck: (a: ScopedAlert) => void; multi: boolean }) {
  const conn = useConn(a.device);
  const [busy, setBusy] = useState(false);
  const kind = alertKind(a);
  const dest = alertDest(a);
  const ack = () => {
    if (!conn) return;
    setBusy(true);
    conn.client.ackBossAlert(a.proposal_id).then(() => { onAck(a); toast("已标记已阅", "ok"); })
      .catch((e) => { toast(errText(e), "error"); setBusy(false); });
  };
  const show = (t: string) => t.replace(/<sep>/g, " ");
  return <Bubble>
    <p><span className="font-medium">{a.persona_name || a.persona_id}</span> 的提议
      {multi && <Source x={a} />}<span className="ml-2 text-2xs text-faint">{relTime(a.created_at)}</span></p>
    <div className="boss-ask" role="group" aria-label={kind.label}>
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <span className={cx("pill", kind.pill)}>{kind.label}</span>
        {a.sensitive && <span className="pill pill-red">敏感</span>}
        {a.target_ref && !a.data_source_issue && <span className="min-w-0 truncate font-mono text-2xs text-faint" title={a.target_ref}>{a.target_ref}</span>}
      </div>
      <p className="font-medium">{a.title}</p>
      {a.rationale && <p className="mt-0.5 text-[13px] text-muted">{a.rationale}</p>}
      {(a.before_text || a.after_text) && <p className="boss-quote mt-2">
        {a.before_text && <del className="text-faint">{show(a.before_text)}</del>}
        {a.before_text && a.after_text && <span aria-hidden> → </span>}
        {a.after_text && <ins className="text-fg no-underline">{show(a.after_text)}</ins>}
      </p>}
      <div className={cx("flex flex-wrap gap-1.5", !(a.before_text || a.after_text) && "mt-3")}>
        <button type="button" className="btn-primary h-7 px-3 text-[13px]" onClick={dest.open}>{dest.label}</button>
        <button type="button" className="btn-ghost h-7 px-3 text-[13px]" disabled={busy || !conn?.canOperate} onClick={ack}>标记已阅</button>
      </div>
    </div>
  </Bubble>;
}

// ---------------------------------------------------------------- 中间：骑手总表

type ScopedRow = BoardRow & Scope;
type Situation = { key: "need" | "human" | "ai" | "wait" | "done"; label: string; pill: string };
function situation(r: BoardRow): Situation {
  if (r.status === "resolved") return { key: "done", label: "已解决", pill: "pill-ok" };
  if (r.open_handoff) return { key: "need", label: "需要接手", pill: "pill-warn" };
  if (r.has_draft) return { key: "need", label: "待审批", pill: "pill-blue" };
  if (r.status === "human") return { key: "human", label: "人工处理中", pill: "pill-gray" };
  if (r.status === "draft") return { key: "wait", label: "人机交互", pill: "pill-blue" };
  if (r.last_role === "customer") return { key: "ai", label: "AI 回复中", pill: "pill-blue" };
  return { key: "wait", label: "等骑手回复", pill: "pill-gray" };
}
const ORDER = { need: 0, human: 1, ai: 2, wait: 3, done: 4 };
const STAGE_PILL: Record<string, string> = { 沟通中: "pill-blue", 已推荐岗位: "pill-blue", 待面试: "pill-warn", 已入职: "pill-ok", 不合适: "pill-red", 流失: "pill-red" };

const txt = (v: unknown) => (v === null || v === undefined || v === "" ? "" : Array.isArray(v) ? v.join("、") : String(v));
const Pill = ({ text, tone = "pill-gray" }: { text: string; tone?: string }) => (text ? <span className={cx("pill", tone)}>{text}</span> : null);
const Tick = ({ v }: { v: unknown }) => v === true || v === false
  ? <span className={cx("tick", v && "tick-on")} role="img" aria-label={v ? "有" : "无"}>{v && <Check className="h-3 w-3" strokeWidth={3} aria-hidden />}</span> : null;

type Col = { key: string; label: string; icon: LucideIcon; w: number; cell: (r: ScopedRow) => ReactNode; title?: (r: ScopedRow) => string };

// 档案字段自动成列：_schema.yaml 加字段，表里就多一列。编号和称呼已在首列。
// 多设备时取各设备字段的有序并集（本机顺序优先），缺字段的设备单元格留空。
const HIDDEN_FIELDS = new Set(["id", "name"]);
const FIELD_LOOK: Record<FieldSpec["type"], { icon: LucideIcon; w: number }> = {
  string: { icon: AlignLeft, w: 140 }, int: { icon: Hash, w: 72 }, bool: { icon: SquareCheck, w: 96 },
  enum: { icon: CircleChevronDown, w: 112 }, list: { icon: Tags, w: 160 }, date: { icon: CalendarDays, w: 120 },
};
const FIELD_W: Record<string, number> = { address: 180, phone: 128, interview_at: 150, interview_location: 150, intended_job: 150 };
function fieldCol(f: FieldSpec): Col {
  const look = FIELD_LOOK[f.type] ?? FIELD_LOOK.string;
  const val = (r: ScopedRow) => (f.name === "stage" ? r.stage || r.meta.stage : f.name === "channel" ? channelLabel(r.channel) : r.meta[f.name]);
  const cell = (r: ScopedRow): ReactNode => {
    const v = val(r);
    if (f.type === "bool") return <Tick v={v} />;
    if (f.type === "enum") return <Pill text={txt(v)} tone={f.name === "stage" ? STAGE_PILL[txt(v)] : undefined} />;
    if (f.type === "list" && Array.isArray(v)) return <span className="flex gap-1">{v.map((t) => <Pill key={String(t)} text={String(t)} />)}</span>;
    return txt(v);
  };
  return { key: f.name, label: f.label, icon: look.icon, w: FIELD_W[f.name] ?? look.w, cell, title: f.type === "string" ? (r) => txt(val(r)) : undefined };
}

type BoardSlot = { data?: BoardData; error?: string };
function Board({ enabled, agents, staff, multi }: { enabled: DeviceConn[]; agents: ScopedAgent[]; staff: Staff; multi: boolean }) {
  const { byDevice } = useMergedConvs();
  const [boards, setBoards] = useState<Record<string, BoardSlot>>({});
  const fetched = useRef(new Map<string, { convs: unknown; gen: number }>());
  const [filter, setFilter] = useState<"all" | "need" | "active" | "done">("all");
  const [device, setDevice] = useState<DeviceKey | "all">("all");
  const [agent, setAgent] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const pull = (c: DeviceConn) => {
    const gen = c.generation;
    const idKey = c.identityKey;
    c.client.board()
      .then((d) => { if (gen === c.generation) setBoards((m) => ({ ...m, [idKey]: { data: d } })); })
      .catch((e) => { if (gen === c.generation) setBoards((m) => ({ ...m, [idKey]: { data: m[idKey]?.data, error: errText(e) } })); });
  };
  // 每台在线设备各自拉取，只在该设备会话列表变化或重连后刷新；单台失败不影响其他设备
  useEffect(() => {
    for (const c of enabled) {
      if (c.status.phase !== "online") continue;
      const convs = byDevice[c.key]?.convs;
      const prev = fetched.current.get(c.identityKey);
      if (prev && prev.convs === convs && prev.gen === c.generation) continue;
      fetched.current.set(c.identityKey, { convs, gen: c.generation });
      pull(c);
    }
  }, [enabled, byDevice]); // eslint-disable-line react-hooks/exhaustive-deps

  const merged = useMemo(() => {
    const schema: FieldSpec[] = [];
    const seen = new Set<string>();
    const all: ScopedRow[] = [];
    const failed: { conn: DeviceConn; error: string }[] = [];
    let loaded = false;
    for (const c of enabled) {
      const slot = boards[c.identityKey];
      if (slot?.error) failed.push({ conn: c, error: slot.error });
      if (!slot?.data) continue;
      loaded = true;
      for (const f of slot.data.schema) if (!seen.has(f.name)) { seen.add(f.name); schema.push(f); }
      for (const r of slot.data.rows) all.push({ ...r, ...scopeOf(c, r.contact_id) });
    }
    return { schema, all, failed, loaded };
  }, [enabled, boards]);

  const rows = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return merged.all.map((r) => ({ r, s: situation(r) }))
      .filter(({ r, s }) => (filter === "all" || (filter === "need" ? s.key === "need" || s.key === "human" : filter === "done" ? s.key === "done" : s.key === "ai" || s.key === "wait"))
        && (device === "all" || r.device === device)
        && (!agent || staff.keyOf(r) === agent)
        && (!kw || `${r.name} ${JSON.stringify(r.meta)}`.toLowerCase().includes(kw)))
      .sort((a, b) => ORDER[a.s.key] - ORDER[b.s.key] || b.r.updated_at - a.r.updated_at);
  }, [merged, filter, device, agent, q, staff]);
  const need = merged.all.filter((r) => r.status !== "resolved" && (r.open_handoff || r.status === "human" || r.has_draft)).length;
  const pending = enabled.some((c) => c.status.phase === "online" || c.status.phase === "connecting");
  const cols: Col[] = [
    { key: "sit", label: "状况", icon: CircleDot, w: 116, cell: (r) => { const s = situation(r); return <Pill text={s.label} tone={s.pill} />; } },
    { key: "note", label: "说明", icon: AlignLeft, w: 300, title: (r) => r.handoff?.reason ?? r.last_text,
      cell: (r) => r.handoff ? <>{r.handoff.urgency === "high" && <span className="mr-1.5 font-medium text-danger">紧急</span>}{r.handoff.reason}</>
        : <span className="text-muted">{r.last_role === "agent" ? "AI：" : r.last_role === "customer" ? "骑手：" : ""}{r.last_text}</span> },
    ...merged.schema.filter((f) => !HIDDEN_FIELDS.has(f.name)).map(fieldCol),
    { key: "agent", label: "负责员工", icon: UserRound, w: 140, cell: (r) => <span className="flex items-center gap-1.5">
      <Avatar name={staff.nameOf(r)} image={staff.of(r)?.avatar} device={r.device} size={18} /><span className="truncate">{staff.nameOf(r)}</span></span> },
    { key: "at", label: "更新时间", icon: Clock3, w: 112, cell: (r) => <span className="text-muted">{relTime(r.updated_at)}</span> },
  ];
  const views = [["all", "全部", merged.all.length], ["need", "需要你", need], ["active", "AI 处理中"], ["done", "已解决"]] as const;
  const failure = (f: { conn: DeviceConn; error: string }) => <span key={f.conn.key} className="flex items-center gap-2">
    {multi && `${f.conn.name}：`}{f.error}
    <button type="button" className="btn-ghost h-6 px-2 text-2xs" onClick={() => pull(f.conn)}>重试</button></span>;
  return <>
    <header className="shrink-0 px-6 pt-5">
      <h1 className="text-[20px] font-semibold leading-7">骑手总表</h1>
      <div className="mt-3 flex flex-wrap items-center gap-x-1 gap-y-1.5 border-b border-line">
        <div className="flex shrink-0 items-center gap-1">
          {views.map(([k, l, n]) => <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}
            className={cx("view-tab shrink-0 whitespace-nowrap", filter === k && "view-tab-on")}>{l}{n !== undefined && n > 0 && <span className={cx("tabular-nums", k === "need" ? "text-warn" : "text-faint")}>{n}</span>}</button>)}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1.5 pb-1.5">
          {multi && <select className="tool-btn max-w-[128px]" aria-label="设备" value={device} onChange={(e) => setDevice(e.target.value)}>
            <option value="all">全部设备</option>
            {enabled.map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
          </select>}
          <select className="tool-btn max-w-[140px]" aria-label="负责员工" value={agent ?? ""} onChange={(e) => setAgent(e.target.value || null)}>
            <option value="">全部员工</option>
            {agents.filter((a) => device === "all" || a.device === device).map((a) => <option key={a.refKey} value={a.refKey}>{multi && device === "all" ? `${a.name} · ${a.deviceName}` : a.name}</option>)}
          </select>
          <label className="tool-btn w-36 gap-1.5"><Search className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
            <input className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint" placeholder="搜索" aria-label="搜索骑手" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        </div>
      </div>
    </header>
    <div className="min-h-0 flex-1 overflow-auto px-6 pb-6">
      {!merged.loaded ? (merged.failed.length ? <div className="flex flex-col gap-1 py-6 text-[13px] text-danger" role="alert">{merged.failed.map(failure)}</div>
        : pending ? <div className="py-6"><Loader2 className="h-4 w-4 animate-spin text-faint" /></div>
        : <p className="py-6 text-[13px] text-faint">设备未连接</p>) : <>
      {merged.failed.length > 0 && <div className="flex flex-col gap-1 py-2 text-2xs text-danger" role="alert">{merged.failed.map(failure)}</div>}
      <table className="db-table" style={{ width: 180 + cols.reduce((n, c) => n + c.w, 0) }}>
        <colgroup><col style={{ width: 180 }} />{cols.map((c) => <col key={c.key} style={{ width: c.w }} />)}</colgroup>
        <thead><tr>
          <th className="sticky left-0 z-20"><span className="db-th"><Type className="h-3.5 w-3.5" aria-hidden />骑手</span></th>
          {cols.map(({ key, label: l, icon: Icon }) => <th key={key}><span className="db-th"><Icon className="h-3.5 w-3.5" aria-hidden />{l}</span></th>)}
        </tr></thead>
        <tbody>
          {rows.map(({ r, s }) => <tr key={r.refKey} onClick={() => go("inbox", r.contact_id, r.device)} className={cx(s.key === "need" && "db-tr-need", s.key === "done" && "db-tr-done")}>
            <td className="sticky left-0 z-10"><span className="flex items-center gap-2">
              <Avatar name={r.name} size={20} /><span className="truncate font-medium">{r.name}</span>
              {multi && <DeviceBadge compact name={r.deviceName} platform={r.devicePlatform} offline={!r.deviceOnline} />}
              <a href={href("inbox", r.contact_id, r.device)} onClick={(e) => e.stopPropagation()} className="db-open">打开</a></span></td>
            {cols.map((c) => { const v = c.cell(r); return <td key={c.key} title={c.title?.(r)}>{v === "" || v === null ? null : v}</td>; })}
          </tr>)}
          {!rows.length && <tr><td colSpan={cols.length + 1} className="py-10 text-center text-faint">没有符合条件的骑手</td></tr>}
        </tbody>
      </table>
      <p className="mt-2 px-2 text-2xs text-faint">共 {rows.length} 位</p>
      </>}
    </div>
  </>;
}

// ---------------------------------------------------------------- 右栏

function countStages(all: Conv[]) {
  const m = new Map<string, number>();
  for (const c of all) m.set(c.stage || "新线索", (m.get(c.stage || "新线索") ?? 0) + 1);
  return m;
}

function StatusPanel({ all, agents, staff, multi }: { all: Conv[]; agents: ScopedAgent[]; staff: Staff; multi: boolean }) {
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
  const per = (a: ScopedAgent, f: (c: Conv) => boolean) => all.filter((c) => c.device === a.device && staff.keyOf(c) === a.refKey && c.status !== "resolved" && f(c)).length;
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
          {agents.map((a) => {
            const human = per(a, needsBoss);
            const sub = a.persona_name && a.persona_name !== a.name ? a.persona_name : "";
            return <a key={a.refKey} href={href("agents", a.id, a.device)} className="flex items-center gap-2.5 rounded-md px-1 py-1.5 hover:bg-hover">
              <Avatar name={a.name} image={a.avatar} device={a.device} size={26} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">{a.name}</span>
                {(sub || multi) && <span className="flex min-w-0 items-center gap-1.5 text-2xs text-faint">
                  {sub && <span className="truncate">{sub}</span>}
                  {multi && <DeviceBadge name={a.deviceName} platform={a.devicePlatform} />}
                </span>}
              </span>
              {a.enabled ? <span className="text-right text-2xs tabular-nums text-muted">接待 {per(a, (c) => c.status === "bot" || c.status === "draft")}
                {human > 0 && <span className="block text-warn">需要你 {human}</span>}</span>
                : <span className="text-2xs text-faint">已停用</span>}
            </a>;
          })}
        </Panel>
        <Panel title="招聘阶段" link={href("boss", "board")}>
          <div className="flex flex-col gap-2 px-1">
            {STAGES.filter((s) => !DONE_STAGES.has(s)).map((s) => <div key={s} className="grid grid-cols-[76px_1fr_24px] items-center gap-2 text-[13px] text-muted">
              {s}<span className="h-1.5 overflow-hidden rounded-full bg-hover"><span className="block h-full rounded-full bg-primary/70" style={{ width: `${((stages.get(s) ?? 0) / max) * 100}%` }} /></span>
              <span className="text-right tabular-nums">{stages.get(s) ?? 0}</span></div>)}
          </div>
        </Panel>
        <Panel title="接下来">
          {upcoming.length ? upcoming.map(({ c, when, text, urgent }) => <a key={c.refKey} href={href("inbox", c.contact_id, c.device)} className="flex items-center gap-3 rounded-md px-1 py-1.5 text-[13px] hover:bg-hover">
            <span className={cx("w-14 shrink-0 text-2xs leading-5", urgent ? "font-medium text-danger" : "text-faint")}>{when}</span>
            <span className="min-w-0 flex-1 truncate">{c.name} · <span className="text-muted">{text}</span></span>
            {multi && <span title={c.deviceName} className="text-faint"><DeviceIcon platform={c.devicePlatform} /></span>}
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
