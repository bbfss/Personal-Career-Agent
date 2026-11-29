// 老板台：左栏分类导航（待办 / 老板助理 / 骑手总表 + 按类型），中间待办队列 / 老板助理对话 / 骑手总表，右侧全局状态。
// 手机：大标题 + 一句话摘要 + 「需要你」分组列表 + 招聘阶段；「全部 N 条」与右上角骑手总表入口。
// 所有已启用设备的会话、告警和骑手总表合并展示；写操作走各条记录所属设备。
// 老板助理的后端尚未接入：对话区先用现有数据生成简报，输入框缩成一行提示。
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlignLeft, CalendarDays, Check, ChevronDown, ChevronLeft, CircleCheck, CircleChevronDown, CircleDot, Clock3, Crown, Ellipsis, Hash,
  ListChecks, Loader2, MessageSquare, MessagesSquare, Search, SquareCheck, Table2, Tags, Type, UserRound, type LucideIcon,
} from "lucide-react";
import {
  makeRef, refKey, useAllAgents, useConn, useConnections, useDeviceKey, useMergedConvs,
  type AgentSummary, type Board as BoardData, type BoardRow, type BossAlert, type DeviceConn, type DeviceKey, type DevicePlatform,
  type FieldSpec, type ScopedAgent, type ScopedConversation,
} from "../core";
import { Avatar, channelLabel, cx, DeviceBadge, DeviceIcon, errText, go, href, Popover, relTime, toast, useMedia, useMinuteTick } from "../ui";

const STAGES = ["新线索", "沟通中", "已推荐岗位", "待面试", "已入职", "不合适", "流失"];
const DONE_STAGES = new Set(["不合适", "流失"]);
const WINDOW_SEC = 48 * 3600;

type Conv = ScopedConversation;
type Scope = { device: DeviceKey; deviceName: string; devicePlatform: DevicePlatform | null; deviceOnline: boolean; refKey: string };
const scopeOf = (c: DeviceConn, id: string): Scope => ({
  device: c.key, deviceName: c.name, devicePlatform: c.platform, deviceOnline: c.status.phase === "online", refKey: refKey(makeRef(c.key, id)),
});

// ---------------------------------------------------------------- 待办类型
// 状态文字统一：开放转人工请求 =「待人工」，有草稿待审 =「待审批」，status=human =「人工接管」，resolved =「已解决」。

type Kind = "take" | "approve" | "human" | "settled";
const KINDS: readonly Kind[] = ["take", "approve", "human", "settled"];
const KIND: Record<Kind, { label: string; dot: string; status: string; pill: string; tone: string; action: string; short: string }> = {
  take: { label: "待接管", dot: "bg-danger", status: "待人工", pill: "pill-red", tone: "font-medium text-danger", action: "查看并接管", short: "接管" },
  approve: { label: "待审批", dot: "bg-primary", status: "待审批", pill: "pill-blue", tone: "text-primary", action: "去审批", short: "审批" },
  human: { label: "人工跟进中", dot: "bg-warn", status: "人工接管", pill: "pill-warn", tone: "text-warn", action: "继续跟进", short: "跟进" },
  settled: { label: "已沉淀", dot: "bg-faint", status: "已解决", pill: "pill-ok", tone: "text-faint", action: "查看", short: "查看" },
};
const KIND_ORDER: Record<Kind, number> = { take: 0, approve: 1, human: 2, settled: 3 };
const kindOf = (c: Conv): Kind | null =>
  c.status === "resolved" ? "settled" : c.open_handoff ? "take" : c.has_draft ? "approve" : c.status === "human" ? "human" : null;
const isKind = (v?: string): v is Kind => !!v && (KINDS as readonly string[]).includes(v);
type Item = { c: Conv; kind: Kind };
const SETTLED_CAP = 100;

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
    const items: Item[] = [];
    for (const c of all) { const kind = kindOf(c); if (kind) items.push({ c, kind }); }
    items.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.c.updated_at - a.c.updated_at);
    const count = { take: 0, approve: 0, human: 0, settled: 0 } as Record<Kind, number>;
    for (const it of items) count[it.kind]++;
    return {
      loaded: convs !== null,
      all,
      need: items.filter((it) => it.kind !== "settled"),
      settled: items.filter((it) => it.kind === "settled"),
      count,
      working: all.filter((c) => (c.status === "bot" || c.status === "draft") && !c.open_handoff && !c.has_draft).length,
    };
  }, [convs]);
}
type Groups = ReturnType<typeof useGroups>;
const itemsOf = (g: Groups, filter: Kind | null) => filter === "settled" ? g.settled : filter ? g.need.filter((it) => it.kind === filter) : g.need;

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

// 骑手总表数据：每台在线设备各自拉取，只在该设备会话列表变化或重连后刷新；单台失败不影响其他设备。
// 待办队列也用它取转人工原因。
type ScopedRow = BoardRow & Scope;
type BoardSlot = { data?: BoardData; error?: string };
function useBoards(enabled: DeviceConn[]) {
  const { byDevice } = useMergedConvs();
  const [boards, setBoards] = useState<Record<string, BoardSlot>>({});
  const fetched = useRef(new Map<string, { convs: unknown; gen: number }>());
  const pull = (c: DeviceConn) => {
    const gen = c.generation;
    const idKey = c.identityKey;
    c.client.board()
      .then((d) => { if (gen === c.generation) setBoards((m) => ({ ...m, [idKey]: { data: d } })); })
      .catch((e) => { if (gen === c.generation) setBoards((m) => ({ ...m, [idKey]: { data: m[idKey]?.data, error: errText(e) } })); });
  };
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
  return { merged, pull };
}
type Boards = ReturnType<typeof useBoards>;

// ---------------------------------------------------------------- 共享上下文

type Ctx = { staff: Staff; agents: ScopedAgent[]; multi: boolean; reasons: Map<string, BoardRow["handoff"]> };
const BossCtx = createContext<Ctx>(null as unknown as Ctx);

export default function Boss({ routeId }: { routeId?: string; agents?: AgentSummary[] }) {
  useMinuteTick();
  const wide = useMedia("(min-width: 768px)");
  const route = useDeviceKey();
  const enabled = useEnabled();
  const multi = enabled.length > 1 || route !== "local";
  const agents = useAllAgents();
  const staff = useStaff(agents);
  const g = useGroups();
  const boards = useBoards(enabled);
  const { alerts, ack } = useBossAlerts(enabled);
  const reasons = useMemo(() => new Map(boards.merged.all.filter((r) => r.handoff).map((r) => [r.refKey, r.handoff])), [boards.merged.all]);
  const ctx = useMemo(() => ({ staff, agents, multi, reasons }), [staff, agents, multi, reasons]);
  const view = routeId === "board" ? "board" : routeId === "assistant" ? "assistant" : "todo";
  const filter = isKind(routeId) ? routeId : null;

  let body: ReactNode;
  if (!wide) {
    body = view === "board" ? <div className="flex h-full min-h-0 flex-col bg-panel"><Board enabled={enabled} boards={boards} back /></div>
      : view === "assistant" ? <div className="flex h-full min-h-0 flex-col bg-panel"><BossChat g={g} alerts={alerts} onAck={ack} back /></div>
      : routeId === "todo" || filter ? <PhoneList g={g} filter={filter} />
      : <PhoneHome g={g} alerts={alerts.length} />;
  } else {
    body = (
      <div className="flex h-full min-h-0 bg-panel">
        <BossNav view={view} filter={filter} g={g} alerts={alerts.length} />
        <section className="flex min-w-0 flex-1 flex-col">
          {view === "board" ? <Board enabled={enabled} boards={boards} />
            : view === "assistant" ? <BossChat g={g} alerts={alerts} onAck={ack} />
            : <Todo g={g} filter={filter} />}
        </section>
        {view !== "board" && <StatusPanel all={g.all} />}
      </div>
    );
  }
  return <BossCtx.Provider value={ctx}>{body}</BossCtx.Provider>;
}

// ---------------------------------------------------------------- 共用片段

/** 一句话摘要，代替统计格子 */
function Summary({ g }: { g: Groups }) {
  const n = g.need.length;
  if (!g.loaded) return <>正在加载…</>;
  if (!n) return <>目前没有需要你跟进的骑手{g.working ? `，AI 正在接待 ${g.working} 位` : ""}。</>;
  const stages = new Set(g.need.map((it) => it.c.stage || "新线索"));
  const take = g.count.take;
  return <>现在有 <b className="font-semibold text-warn">{n} 位骑手</b>等你跟进
    {take > 0 && (take === n ? "，都在等你接管" : `，其中 ${take} 位在等你接管`)}
    {stages.size === 1 && `，${n > 1 ? "全部" : ""}在「${[...stages][0]}」`}。</>;
}

const today = () => {
  const d = new Date();
  return `${d.getMonth() + 1}月${d.getDate()}日 周${"日一二三四五六"[d.getDay()]}`;
};

/** 第二行：转人工原因优先，否则最后一条消息（我 / AI 前缀） */
function Preview({ c }: { c: Conv }) {
  const reason = useContext(BossCtx).reasons.get(c.refKey);
  if (reason?.reason) return <>{reason.urgency === "high" && <span className="mr-1 font-medium text-danger">紧急</span>}{reason.reason}</>;
  const who = c.last_role === "human" ? "我：" : c.last_role === "agent" ? "AI：" : "";
  return <>{who}{c.last_text || " "}</>;
}

/** 老板助理：未接入时缩成一行提示 */
function AssistantHint({ className }: { className?: string }) {
  return <label className={cx("flex h-10 items-center gap-2 rounded-[10px] border border-line px-3 text-[13px] text-faint", className)}>
    <Crown className="h-[15px] w-[15px] shrink-0" aria-hidden />
    <input disabled className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint" placeholder="交代一件事，或问问今天的情况" aria-label="给老板助理发消息" />
    <span className="shrink-0 text-2xs">老板助理接入后可用</span>
  </label>;
}

/** 待办行的写操作：接管、交给 AI（改派 + 交还 AI 接待）、标记解决；全部走记录所属设备 */
function useTodoActions(c: Conv, kind: Kind) {
  const conn = useConn(c.device);
  const { staff } = useContext(BossCtx);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<ScopedAgent | null>(null);
  const can = !!conn?.canOperate;
  const open = () => go("inbox", c.contact_id, c.device);
  const run = async (f: (k: DeviceConn) => Promise<void>, fail?: string) => {
    if (!conn || busy) return false;
    setBusy(true);
    try { await f(conn); return true; }
    catch (e) { toast(fail ? `${fail}：${errText(e)}` : errText(e), "error"); return false; }
    finally { setBusy(false); }
  };
  const status = (k: DeviceConn, s: "bot" | "human" | "resolved") =>
    k.client.setStatus(c.contact_id, s).then(() => k.events.emit({ type: "conversation", contact_id: c.contact_id, status: s }));
  const primary = () => {
    if (kind !== "take" || !can) return open();
    void run((k) => status(k, "human"), "接管失败").then((ok) => { if (ok) open(); });
  };
  const handTo = (a: ScopedAgent) => {
    const current = staff.keyOf(c) === a.refKey;
    void run(async (k) => {
      if (!current) {
        await k.client.assignAgent(c.contact_id, a.id);
        k.events.emit({ type: "conversation", contact_id: c.contact_id, agent_id: a.id });
      }
      await status(k, "bot");
    }, `交给 ${a.name} 失败`).then((ok) => {
      setFailed(ok ? null : a);
      if (ok) toast(`已交给 ${a.name} 接待`, "ok");
    });
  };
  const resolve = () => void run((k) => status(k, "resolved")).then((ok) => { if (ok) toast("已标记解决", "ok"); });
  return { can, busy, failed, open, primary, handTo, resolve, primaryLabel: can || kind !== "take" ? KIND[kind].action : "查看" };
}

/** 该会话所属设备的员工，当前负责的打勾 */
function AgentOptions({ c, onPick }: { c: Conv; onPick: (a: ScopedAgent) => void }) {
  const { agents, staff } = useContext(BossCtx);
  const list = agents.filter((a) => a.device === c.device);
  const owner = staff.keyOf(c);
  if (!list.length) return <p className="px-2.5 py-1.5 text-[13px] text-faint">这台设备还没有 AI 员工</p>;
  return <>{list.map((a) => {
    const on = a.refKey === owner;
    return <button key={a.refKey} type="button" className="popover-action" role="menuitemradio" aria-checked={on} tabIndex={-1}
      disabled={!a.enabled} onClick={() => onPick(a)}>
      <Avatar name={a.name} image={a.avatar} device={a.device} size={22} />
      <span className="min-w-0 flex-1 truncate">{a.name}</span>
      {!a.enabled ? <span className="shrink-0 text-2xs text-faint">已停用</span> : on && <Check className="h-4 w-4 shrink-0 text-primary" aria-label="当前负责" />}
    </button>;
  })}</>;
}

const MenuLabel = ({ children }: { children: ReactNode }) => <div className="px-2.5 pb-1 pt-1.5 text-2xs text-faint">{children}</div>;
const MenuSep = () => <div role="separator" className="-mx-1 my-1 h-px bg-line" />;

function FailNote({ a, onRetry }: { a: ScopedAgent; onRetry: () => void }) {
  return <span className="mt-0.5 flex items-center gap-2 text-2xs text-danger" role="alert">交给 {a.name} 失败
    <button type="button" className="text-action font-medium underline-offset-2 hover:underline" onClick={onRetry}>重试</button></span>;
}

// ---------------------------------------------------------------- 电脑：左栏分类导航

const NAV = "flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg";
const NAV_ON = "bg-select font-medium text-fg hover:bg-select";

function BossNav({ view, filter, g, alerts }: { view: string; filter: Kind | null; g: Groups; alerts: number }) {
  const todoOn = view === "todo" && !filter;
  const Count = ({ n, hot }: { n: number; hot?: boolean }) =>
    <span className={cx("ml-auto text-2xs tabular-nums", hot && n > 0 ? "font-semibold text-warn" : "text-faint")}>{n}</span>;
  return (
    <aside className="flex w-[220px] shrink-0 flex-col border-r border-line xl:w-[240px]">
      <div className="flex h-14 shrink-0 items-center border-b border-line px-4 text-[14px] font-semibold">老板台</div>
      <nav aria-label="老板台" className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
        <a href={href("boss")} aria-current={todoOn ? "page" : undefined} className={cx(NAV, todoOn && NAV_ON)}>
          <ListChecks className="h-4 w-4 shrink-0" aria-hidden />待办<Count n={g.need.length} hot /></a>
        <a href={href("boss", "assistant")} aria-current={view === "assistant" ? "page" : undefined} className={cx(NAV, view === "assistant" && NAV_ON)}>
          <MessageSquare className="h-4 w-4 shrink-0" aria-hidden />老板助理{alerts > 0 && <Count n={alerts} hot />}</a>
        <a href={href("boss", "board")} aria-current={view === "board" ? "page" : undefined} className={cx(NAV, view === "board" && NAV_ON)}>
          <Table2 className="h-4 w-4 shrink-0" aria-hidden />骑手总表<Count n={g.all.length} /></a>
        <div className="px-2.5 pb-1 pt-4 text-2xs font-medium text-faint">按类型</div>
        {KINDS.map((k) => <a key={k} href={href("boss", k)} aria-current={filter === k ? "page" : undefined} className={cx(NAV, filter === k && NAV_ON)}>
          <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden><span className={cx("h-[7px] w-[7px] rounded-full", KIND[k].dot)} /></span>
          {KIND[k].label}<Count n={g.count[k]} /></a>)}
      </nav>
    </aside>
  );
}

// ---------------------------------------------------------------- 电脑：待办队列

function Todo({ g, filter }: { g: Groups; filter: Kind | null }) {
  const items = itemsOf(g, filter);
  const shown = filter === "settled" ? items.slice(0, SETTLED_CAP) : items;
  return <>
    <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line px-6">
      <h1 className="text-[14px] font-semibold">{filter ? KIND[filter].label : "待办"}</h1>
      <span className="text-2xs tabular-nums text-faint">{today()}</span>
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="w-full max-w-[880px] px-6 py-5 xl:px-7">
        {!filter && <p className="text-[14px] leading-[22px] text-muted"><Summary g={g} /></p>}
        <div className={cx("mb-2 flex items-center gap-1.5 text-[12px] font-medium text-muted", !filter && "mt-4")}>
          {filter ? KIND[filter].label : "需要你"}<span className="font-normal tabular-nums text-faint">{items.length}</span>
          {shown.length > 1 && <span className="ml-auto font-normal text-faint">{filter === "settled" ? "按最近更新" : "按紧急程度"}</span>}
        </div>
        {!g.loaded ? <div className="py-6"><Loader2 className="h-4 w-4 animate-spin text-faint" aria-label="加载中" /></div>
          : shown.length ? <Queue items={shown} />
          : <p className="rounded-[10px] border border-dashed border-line px-4 py-6 text-center text-[13px] text-faint">
            {filter ? `没有${KIND[filter].label}的骑手` : "没有需要你跟进的骑手，"}{!filter && <a href={href("boss", "board")} className="text-primary hover:underline">打开骑手总表</a>}</p>}
        {filter === "settled" && items.length > SETTLED_CAP && <p className="mt-2 px-1 text-2xs text-faint">显示最近 {SETTLED_CAP} 位，其余在骑手总表</p>}
        {!filter && <AssistantHint className="mt-4" />}
      </div>
    </div>
  </>;
}

function Queue({ items }: { items: Item[] }) {
  return <ul className="divide-y divide-line rounded-[10px] border border-line bg-panel">
    {items.map((it) => <QueueRow key={it.c.refKey} {...it} />)}
  </ul>;
}

function QueueRow({ c, kind }: Item) {
  const { multi } = useContext(BossCtx);
  const a = useTodoActions(c, kind);
  const [menu, setMenu] = useState<"ai" | "more" | null>(null);
  const k = KIND[kind];
  return <li className="flex items-center gap-3 px-3.5 py-2.5 transition-colors first:rounded-t-[10px] last:rounded-b-[10px] hover:bg-hover">
    <Avatar name={c.name} size={32} />
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-center gap-2">
        <a href={href("inbox", c.contact_id, c.device)} className="max-w-[12em] shrink-0 truncate text-[13px] font-medium hover:underline">{c.name}</a>
        {multi && <DeviceBadge compact name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} />}
        <span className={cx("pill shrink-0", k.pill)}>{k.status}</span>
        <span className="min-w-0 truncate text-2xs tabular-nums text-faint">{relTime(c.updated_at)}</span>
      </div>
      <p className="mt-0.5 truncate text-[12px] text-muted"><Preview c={c} /></p>
      {a.failed && <FailNote a={a.failed} onRetry={() => a.handTo(a.failed!)} />}
    </div>
    <div className="flex shrink-0 items-center gap-1">
      <button type="button" className="btn-primary h-7 px-3 text-[12px]" disabled={a.busy} onClick={a.primary}>
        {a.busy && kind === "take" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}{a.primaryLabel}</button>
      {a.can && kind !== "settled" && <div className="relative">
        <button type="button" className="btn-outline h-7 gap-1 px-2.5 text-[12px]" aria-haspopup="menu" aria-expanded={menu === "ai"} disabled={a.busy}
          onClick={() => setMenu((m) => (m === "ai" ? null : "ai"))}>交给 AI<ChevronDown className="h-3.5 w-3.5 text-faint" aria-hidden /></button>
        <Popover open={menu === "ai"} onClose={() => setMenu(null)} className="right-0 top-full mt-1 w-60">
          <MenuLabel>选中的员工接手并恢复 AI 接待</MenuLabel>
          <AgentOptions c={c} onPick={(ag) => { setMenu(null); a.handTo(ag); }} />
        </Popover>
      </div>}
      <div className="relative">
        <button type="button" className="icon-btn h-7 w-7" aria-label={`${c.name} 的更多操作`} aria-haspopup="menu" aria-expanded={menu === "more"}
          onClick={() => setMenu((m) => (m === "more" ? null : "more"))}><Ellipsis className="h-4 w-4" aria-hidden /></button>
        <Popover open={menu === "more"} onClose={() => setMenu(null)} className="right-0 top-full mt-1 w-44">
          <button type="button" className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setMenu(null); a.open(); }}>
            <MessagesSquare className="h-4 w-4" aria-hidden />打开会话</button>
          {a.can && kind !== "settled" && <button type="button" className="popover-action" role="menuitem" tabIndex={-1} disabled={a.busy}
            onClick={() => { setMenu(null); a.resolve(); }}><CircleCheck className="h-4 w-4" aria-hidden />标记解决</button>}
        </Popover>
      </div>
    </div>
  </li>;
}

// ---------------------------------------------------------------- 手机

const GROUP = "mx-4 rounded-[14px] bg-hover";

function PhoneHead({ title, back, right }: { title: string; back?: string; right?: ReactNode }) {
  return back
    ? <div className="flex h-12 shrink-0 items-center px-1.5">
      <a href={back} className="icon-btn h-11 w-11 text-fg" aria-label="返回老板台"><ChevronLeft className="h-7 w-7" strokeWidth={1.8} aria-hidden /></a>
      <h1 className="min-w-0 flex-1 truncate text-center text-[16.5px] font-semibold">{title}</h1>
      <span className="h-11 w-11 shrink-0">{right}</span>
    </div>
    : <div className="flex h-14 shrink-0 items-center pl-4 pr-2">
      <h1 className="min-w-0 flex-1 truncate text-[22px] font-bold tracking-[-0.02em]">{title}</h1>{right}
    </div>;
}

function PhoneSection({ title, link }: { title: string; link?: { href: string; text: string } }) {
  return <div className="flex items-center px-4 pb-1.5 pt-4 text-[13px] text-faint">{title}
    {link && <a href={link.href} className="-my-3 ml-auto flex min-h-11 items-center text-primary">{link.text}</a>}</div>;
}

const PHONE_HOME_MAX = 5;

function PhoneHome({ g, alerts }: { g: Groups; alerts: number }) {
  const stages = countStages(g.all);
  const max = Math.max(1, ...stages.values());
  const n = g.need.length;
  return <div className="h-full overflow-y-auto bg-panel pb-6">
    <PhoneHead title="老板台" right={<a href={href("boss", "board")} className="icon-btn h-11 w-11 text-fg" aria-label="骑手总表"><Table2 className="h-[22px] w-[22px]" strokeWidth={1.6} aria-hidden /></a>} />
    <p className="px-4 pb-1 text-[14px] leading-[22px] text-muted"><Summary g={g} /></p>
    <PhoneSection title="需要你" link={n ? { href: href("boss", "todo"), text: `全部 ${n} 条` } : undefined} />
    {!g.loaded ? <div className="px-4 py-3"><Loader2 className="h-4 w-4 animate-spin text-faint" aria-label="加载中" /></div>
      : n ? <ul className={GROUP}>{g.need.slice(0, PHONE_HOME_MAX).map((it) => <PhoneRow key={it.c.refKey} {...it} />)}</ul>
      : <p className={cx(GROUP, "px-4 py-4 text-[14px] text-faint")}>暂无</p>}
    {alerts > 0 && <>
      <PhoneSection title="老板助理" />
      <a href={href("boss", "assistant")} className={cx(GROUP, "flex min-h-[52px] items-center gap-3 px-4 text-[15px]")}>
        <Crown className="h-[18px] w-[18px] shrink-0 text-muted" aria-hidden />
        <span className="flex-1">标注整理提醒</span><span className="font-medium tabular-nums text-warn">{alerts}</span>
      </a>
    </>}
    <PhoneSection title="招聘阶段" link={{ href: href("boss", "board"), text: "骑手总表" }} />
    <ul className={GROUP}>
      {STAGES.filter((s) => !DONE_STAGES.has(s)).map((s) => <li key={s} className="group flex h-[52px] items-center pl-4">
        <span className="flex h-full flex-1 items-center border-b border-line pr-4 text-[15px] group-last:border-b-0">{s}
          <span className="ml-auto h-1 w-[88px] overflow-hidden rounded-full bg-line" aria-hidden><span className="block h-full rounded-full bg-primary/70" style={{ width: `${((stages.get(s) ?? 0) / max) * 100}%` }} /></span>
          <span className="w-8 text-right tabular-nums text-muted">{stages.get(s) ?? 0}</span></span>
      </li>)}
    </ul>
  </div>;
}

function PhoneList({ g, filter }: { g: Groups; filter: Kind | null }) {
  const items = itemsOf(g, filter);
  const shown = filter === "settled" ? items.slice(0, SETTLED_CAP) : items;
  const tabs: [string, string, number][] = [["todo", "全部", g.need.length], ...KINDS.map((k) => [k, KIND[k].label, g.count[k]] as [string, string, number])];
  const cur = filter ?? "todo";
  const tabRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => { tabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [cur]);
  return <div className="flex h-full min-h-0 flex-col bg-panel">
    <PhoneHead title="需要你" back={href("boss")} />
    <nav aria-label="待办类型" className="flex shrink-0 gap-5 overflow-x-auto border-b border-line px-4 [scrollbar-width:none]">
      {tabs.map(([k, label, n]) => <a key={k} ref={cur === k ? tabRef : undefined} href={href("boss", k)} aria-current={cur === k ? "page" : undefined}
        className={cx("flex h-11 shrink-0 items-center gap-1 whitespace-nowrap border-b-2 text-[15px]", cur === k ? "border-fg font-medium text-fg" : "border-transparent text-faint")}>
        {label}{n > 0 && <span className={cx("text-[12px] tabular-nums", k === "take" ? "font-semibold text-danger" : "text-faint")}>{n}</span>}</a>)}
    </nav>
    <div className="min-h-0 flex-1 overflow-y-auto py-3">
      {!g.loaded ? <div className="px-4 py-3"><Loader2 className="h-4 w-4 animate-spin text-faint" aria-label="加载中" /></div>
        : shown.length ? <ul className={GROUP}>{shown.map((it) => <PhoneRow key={it.c.refKey} {...it} />)}</ul>
        : <p className="px-4 py-10 text-center text-[14px] text-faint">{filter ? `没有${KIND[filter].label}的骑手` : "没有需要你跟进的骑手"}</p>}
      {filter === "settled" && items.length > SETTLED_CAP && <p className="mt-2 px-5 text-2xs text-faint">显示最近 {SETTLED_CAP} 位，其余在骑手总表</p>}
    </div>
  </div>;
}

/** 编号头像（圆角方块，浅灰组内用面板底） */
function Tile({ name }: { name: string }) {
  const digits = /(\d+)$/.exec(name.trim())?.[1];
  return <span aria-hidden className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-panel text-[14px] font-semibold tabular-nums text-muted">
    {digits ? digits.slice(-2) : Array.from(name.trim())[0] ?? "?"}</span>;
}

function PhoneRow({ c, kind }: Item) {
  const { multi } = useContext(BossCtx);
  const a = useTodoActions(c, kind);
  const [menu, setMenu] = useState(false);
  const k = KIND[kind];
  return <li className="group relative flex items-center gap-3 pl-3">
    <Tile name={c.name} />
    <div className="flex min-h-[68px] min-w-0 flex-1 items-center gap-1 border-b border-line py-2.5 pr-1 group-last:border-b-0">
      <div className="min-w-0 flex-1">
      <a href={href("inbox", c.contact_id, c.device)} className="block">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-[16px] font-medium">{c.name}</span>
          {multi && <DeviceBadge compact name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} />}
          <span className="ml-auto shrink-0 pl-1 text-[12.5px] tabular-nums text-faint">{relTime(c.updated_at)}</span>
        </span>
        <span className="mt-0.5 block truncate text-[14px] text-faint"><span className={k.tone}>{k.status}</span> · <Preview c={c} /></span>
      </a>
      {a.failed && <FailNote a={a.failed} onRetry={() => a.handTo(a.failed!)} />}
      </div>
      <button type="button" disabled={a.busy} onClick={a.primary}
        className="relative ml-1.5 h-[30px] shrink-0 rounded-full border border-line bg-panel px-3 text-[14px] font-medium text-fg transition-colors after:absolute after:-inset-x-1 after:-inset-y-[7px] after:content-[''] active:bg-select disabled:opacity-60">
        {a.can || kind !== "take" ? k.short : "查看"}</button>
      <div className="relative shrink-0">
        <button type="button" className="icon-btn h-11 w-9 text-muted" aria-label={`${c.name} 的更多操作`} aria-haspopup="menu" aria-expanded={menu}
          onClick={() => setMenu((v) => !v)}><Ellipsis className="h-5 w-5" aria-hidden /></button>
        <Popover open={menu} onClose={() => setMenu(false)} className="right-0 top-full mt-1 w-64">
          <button type="button" className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setMenu(false); a.primary(); }}>
            <MessagesSquare className="h-4 w-4" aria-hidden />{a.primaryLabel}</button>
          {kind === "take" && a.can && <button type="button" className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setMenu(false); a.open(); }}>
            <MessageSquare className="h-4 w-4" aria-hidden />只查看会话</button>}
          {a.can && kind !== "settled" && <>
            <MenuSep /><MenuLabel>交给 AI · 选中的员工接手并恢复 AI 接待</MenuLabel>
            <AgentOptions c={c} onPick={(ag) => { setMenu(false); a.handTo(ag); }} />
            <MenuSep />
            <button type="button" className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setMenu(false); a.resolve(); }}>
              <CircleCheck className="h-4 w-4" aria-hidden />标记解决</button>
          </>}
        </Popover>
      </div>
    </div>
  </li>;
}

// ---------------------------------------------------------------- 中间：老板助理

function BossChat({ g, alerts, onAck, back }: { g: Groups; alerts: ScopedAlert[]; onAck: (a: ScopedAlert) => void; back?: boolean }) {
  const { multi } = useContext(BossCtx);
  const shown = g.need.slice(0, 5);
  return <>
    {back ? <PhoneHead title="老板助理" back={href("boss")} /> : <header className="flex h-14 shrink-0 items-center gap-2.5 border-b border-line px-6">
      <h1 className="text-[14px] font-semibold">老板助理</h1>
      <span className="text-2xs text-faint">可查看全部 {g.all.length} 个会话</span>
    </header>}
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[720px] flex-col gap-6 px-4 py-6 md:px-6">
        <Bubble><p><Summary g={g} />{alerts.length > 0 && ` 另有 ${alerts.length} 条标注整理提醒。`}</p></Bubble>
        {alerts.map((a) => <AlertCard key={a.refKey} a={a} onAck={onAck} multi={multi} />)}
        {shown.length > 0 && <Bubble>
          <p className="mb-2 flex items-center">需要你跟进的骑手
            <a href={href("boss", back ? "todo" : undefined)} className="ml-auto text-[13px] text-primary hover:underline">全部 {g.need.length} 条</a></p>
          {back ? <ul className="-mx-4 rounded-[14px] bg-hover">{shown.map((it) => <PhoneRow key={it.c.refKey} {...it} />)}</ul> : <Queue items={shown} />}
        </Bubble>}
      </div>
    </div>
    <div className="shrink-0 px-4 pb-4 md:px-6 md:pb-5">
      <AssistantHint className="mx-auto max-w-[672px]" />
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

type Situation = { key: "need" | "human" | "ai" | "wait" | "done"; label: string; pill: string };
function situation(r: BoardRow): Situation {
  if (r.status === "resolved") return { key: "done", label: "已解决", pill: "pill-ok" };
  if (r.open_handoff) return { key: "need", label: "待人工", pill: "pill-red" };
  if (r.has_draft) return { key: "need", label: "待审批", pill: "pill-blue" };
  if (r.status === "human") return { key: "human", label: "人工接管", pill: "pill-warn" };
  if (r.status === "draft") return { key: "wait", label: "人机交互", pill: "pill-blue" };
  if (r.last_role === "customer") return { key: "ai", label: "AI 接待", pill: "pill-gray" };
  return { key: "wait", label: "AI 接待", pill: "pill-gray" };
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

function Board({ enabled, boards, back }: { enabled: DeviceConn[]; boards: Boards; back?: boolean }) {
  const { agents, staff, multi } = useContext(BossCtx);
  const { merged, pull } = boards;
  const [filter, setFilter] = useState<"all" | "need" | "active" | "done">("all");
  const [device, setDevice] = useState<DeviceKey | "all">("all");
  const [agent, setAgent] = useState<string | null>(null);
  const [q, setQ] = useState("");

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
    {back && <PhoneHead title="骑手总表" back={href("boss")} />}
    <header className={cx("shrink-0", back ? "px-4" : "px-6 pt-5")}>
      {!back && <h1 className="text-[20px] font-semibold leading-7">骑手总表</h1>}
      <div className={cx("flex flex-wrap items-center gap-x-1 gap-y-1.5 border-b border-line", !back && "mt-3")}>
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
    <div className={cx("min-h-0 flex-1 overflow-auto pb-6", back ? "px-4" : "px-6")}>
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

function StatusPanel({ all }: { all: Conv[] }) {
  const { agents, staff, multi } = useContext(BossCtx);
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
  const needsBoss = (c: Conv) => c.status === "human" || c.open_handoff || !!c.has_draft;
  const per = (a: ScopedAgent, f: (c: Conv) => boolean) => all.filter((c) => c.device === a.device && staff.keyOf(c) === a.refKey && c.status !== "resolved" && f(c)).length;
  const tabs = [["status", "状态"], ["follow", "跟进"], ["memory", "记忆"]] as const;
  return (
    <aside className="hidden w-[280px] shrink-0 flex-col border-l border-line xl:flex">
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
              {a.enabled ? <span className="text-right text-2xs tabular-nums text-muted">{human > 0 ? <span className="text-warn">需要你 {human}</span>
                : `接待 ${per(a, (c) => c.status === "bot" || c.status === "draft")}`}</span>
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
