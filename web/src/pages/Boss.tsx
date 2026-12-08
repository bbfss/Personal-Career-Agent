// 工作台：左栏分类导航（待办 / 助理 + 按类型），中间待办队列或助理对话，右侧状态。
// 手机：大标题 + 一句话摘要 + 「需要你」分组列表 + 阶段。
// 当前范围内各设备的会话和告警合并展示；写操作走各条记录所属设备。
// 助理的后端尚未接入：对话区先用现有数据生成简报，输入框缩成一行提示。
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  BookOpen, Drama, Check, ChevronDown, ChevronLeft, ChevronRight, CircleCheck, Ellipsis, ListChecks, Loader2, MessageSquare, MessagesSquare, Sparkles,
} from "lucide-react";
import {
  activeVersion, customerKind, customerOutcome, taskCounts, retryDevice, resolveHistoryAgent, homePath, parseHomeRoute, useDeviceKey, proposalKind, proposalKinds, kindLabel, proposalTasks, stableOrder, visibleTasks, mergeAck, legacyFeed, nextWindowExpiryMs, isUnconfirmed, type BossFeed, type FeedAck, type ReviewFilter, errText, handoffContact, makeRef, platform, refKey, setContactStatus, stageField, stageOrder, supports, useConn, useConnections, useLegacySchema, useMergedConvs, useScopedAgents,
  useScopeFields, useWorkspace,
  type AgentSummary, type BossAlert, type DeviceConn, type DeviceKey, type FieldSpec, type ScopedAgent, type ScopedConversation,
} from "../core";
import { ProposalInbox } from "./ProposalInbox";
import { SourceBadge, Avatar, cx, DeviceBadge, DeviceIcon, go, href, Popover, relTime, TitlebarStrip, toast, useMedia, useMinuteTick } from "../ui";

const WINDOW_SEC = 48 * 3600;

type Conv = ScopedConversation;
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
const kindOf = customerKind;
type Item = { c: Conv; kind: Kind };
const SETTLED_CAP = 100;

/** 当前范围内的设备，本机在前 */
function useEnabled() {
  const conns = useConnections();
  const { scope } = useMergedConvs();
  return useMemo(() => conns.filter((c) => c.enabled && (scope === "all" || c.key === scope))
    .sort((a, b) => Number(b.isLocal) - Number(a.isLocal)), [conns, scope]);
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
  const convs = useMergedConvs().scoped;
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

export function bossFeedSource(conn: DeviceConn, changed: () => void) {
  const identity = conn.identityKey;
  let seq = 0, stopped = false;
  let base: BossFeed | undefined, baseFetchedAt = 0, error = "", truncated = false, alertsTruncated = false, countsReady = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0, generation = conn.generation, visit = 0;
  const localAlerts = new Map<number, BossFeed["alerts"][number]>();
  const pending = new Map<string, FeedAck & { writing: boolean }>();
  const valid = (generation: number) => !stopped && conn.identityKey === identity && generation === conn.generation;
  function scheduleExpiry(feed: BossFeed, failed = false) {
    clearTimeout(expiryTimer);
    const wait = nextWindowExpiryMs(feed);
    if (wait == null) return;
    const left = wait - (Date.now() - baseFetchedAt);
    const delay = failed ? Math.max(30_000, left) : Math.max(1000, left);
    expiryTimer = setTimeout(() => void reload(), Math.min(2_147_483_647, delay));
  }
  async function reload() {
    clearTimeout(timer);
    clearTimeout(expiryTimer);
    const generation = conn.generation, ticket = ++seq;
    if (stopped) return;
    const modern = supports(conn, "boss_feed_v1");
    if (modern === null || conn.status.phase !== "online") return;
    const confirmed = [...pending].filter(([, op]) => !op.writing);
    try {
      let feed: BossFeed, problem = "", limited = false, alertsLimited = false, ready = true;
      if (modern) feed = await conn.client.bossFeed();
      else {
        const [alerts, proposals] = await Promise.allSettled([conn.client.bossAlerts({ limit: 500 }), conn.client.proposalProposals({status: "open", limit: 500})]);
        const legacy = legacyFeed(alerts.status === "fulfilled" ? alerts.value : [], proposals.status === "fulfilled" ? proposals.value : [], Date.now()/1000);
        limited = legacy.truncated;
        alertsLimited = legacy.alertsTruncated;
        ready = proposals.status === "fulfilled";
        feed = legacy;
        problem = [alerts,proposals].flatMap(r => r.status === "rejected" ? [errText(r.reason)] : []).join(" · ");
        for (const [id, a] of localAlerts) {
          if (a.handled_at != null && a.handled_at < feed.window_start) { localAlerts.delete(id); continue; }
          if (!feed.alerts.some(row => row.proposal_id === a.proposal_id)) feed.alerts.push(a);
        }
      }
      if (!valid(generation) || seq !== ticket) return;
      revision++;
      base = feed; baseFetchedAt = Date.now(); error = problem; truncated = limited; alertsTruncated = alertsLimited; countsReady = ready;
      if (!problem) for (const [key,op] of confirmed) if (pending.get(key) === op) pending.delete(key);
      scheduleExpiry(feed);
    } catch (e) {
      if (!valid(generation) || seq !== ticket) return;
      error = errText(e);
      if (base) scheduleExpiry(base, true);
    }
    changed();
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(reload,300);
  }
  async function ack(key: string, displayed: number[], acked: boolean) {
    if (stopped || !base || pending.has(key) || !conn.canOperate || !displayed.length) return;
    const generation = conn.generation, currentVisit = visit;
    if (!supports(conn,"boss_feed_v1") && (!acked || displayed.length !== 1 ||
      !base.alerts.some(a => a.proposal_id === displayed[0] && a.status === "open" && !a.boss_ack_at))) return;
    const op = {ids: [...new Set(displayed)], acked, writing: true};
    pending.set(key,op);
    ++seq;
    changed();
    let applied: number[] = [];
    let inFlight: number[] = [];
    try {
      if (supports(conn, "boss_feed_v1")) {
        for (let i = 0; i < op.ids.length; i += 5000) {
          if (!valid(generation)) return;
          const chunk = op.ids.slice(i, i + 5000);
          inFlight = chunk;
          const result = await conn.client.setBossAcks(chunk, acked);
          const skipped = new Set(result.skipped.map(s => s.id));
          applied = applied.concat(chunk.filter(id => !skipped.has(id)));
          inFlight = [];
        }
      } else {
        inFlight = [op.ids[0]];
        const a = await conn.client.ackBossAlert(op.ids[0]);
        if (valid(generation) && currentVisit === visit) localAlerts.set(a.proposal_id,{...a, handled_at: a.boss_ack_at});
        applied = [a.proposal_id];
        inFlight = [];
      }
      op.ids = applied;
    } catch (e) {
      op.ids = isUnconfirmed(e) ? [...applied, ...inFlight] : applied;
      throw e;
    } finally {
      if (valid(generation)) {
        op.writing = false;
        changed();
        await reload();
      }
    }
  }
  const offEvent = conn.events.onEvent(e => {
    if (["boss_alert","proposal","handoff","draft"].includes(e.type) || (e.type === "conversation" && e.status !== undefined)) schedule();
  });
  const offReconnect = conn.events.onReconnect(schedule);
  const offFront = platform().onForeground(schedule);
  function sync() {
    if (conn.generation !== generation) {
      generation = conn.generation;
      // 重连前发出的写入，等新连接核对结果后再解锁。
      for (const op of pending.values()) op.writing = false;
    }
    void reload();
  }
  return {conn, identity, reload, sync, ack, busy: (key: string) => pending.has(key),
    get data() { return base && [...pending.values()].reduce(mergeAck,base); },
    get revision() { return revision; },
    get error() { return error; }, get truncated() { return truncated; }, get alertsTruncated() { return alertsTruncated; }, get countsReady() { return countsReady; },
    resetLegacy() { visit++; localAlerts.clear(); if (!supports(conn,"boss_feed_v1")) void reload(); },
    stop() { stopped = true; clearTimeout(timer); clearTimeout(expiryTimer); offEvent(); offReconnect(); offFront(); },
  };
}
type FeedSource = ReturnType<typeof bossFeedSource>;
export function useBossFeed(enabled: DeviceConn[]) {
  const slots = useRef(new Map<string,FeedSource>());
  const [,render] = useState(0);
  const sig = enabled.map(c => [c.identityKey,c.generation,c.status.phase,supports(c,"boss_feed_v1")].join("/")).join("|");
  const key = (c: DeviceConn) => c.identityKey;
  useEffect(() => {
    for (const [id,s] of slots.current) if (!enabled.some(c => key(c) === id)) { s.stop(); slots.current.delete(id); }
    for (const c of enabled) {
      let source = slots.current.get(key(c));
      if (!source) { source = bossFeedSource(c, () => render(n => n+1)); slots.current.set(key(c),source); }
      source.sync();
    }
    render(n => n+1);
  }, [sig]);
  useEffect(() => () => { slots.current.forEach(s => s.stop()); slots.current.clear(); },[]);
  return enabled.flatMap(c => slots.current.get(key(c)) ?? []);
}

/** 转人工原因：会话列表里没有，按需读取这几位客户的档案；收到新的转人工事件后重新读取 */
type Reason = { reason: string; urgency: string };
const REASON_MAX = 20;
function useHandoffReasons(items: Item[]) {
  const [reasons, setReasons] = useState<ReadonlyMap<string, Reason>>(new Map());
  const asked = useRef(new Set<string>());
  const conns = useEnabled();
  const open = items.filter((it) => it.kind === "take").slice(0, REASON_MAX).map((it) => it.c);
  const keyOf = (c: DeviceConn, id: string) => `${c.identityKey}:${id}`;
  const [tick, setTick] = useState(0);
  const sig = `${tick}|` + open.map((c) => c.refKey).join("|") + "|" + conns.map((c) => `${c.generation}:${c.status.phase}`).join("|");
  useEffect(() => {
    for (const row of open) {
      const c = conns.find((x) => x.key === row.device);
      if (!c || c.status.phase !== "online") continue;
      const key = keyOf(c, row.contact_id), generation = c.generation;
      if (asked.current.has(key)) continue;
      asked.current.add(key);
      c.client.contact(row.contact_id).then((contact) => {
        if (generation !== c.generation) return void asked.current.delete(key);
        c.workspace.learn(contact.schema);
        const latest = [...contact.handoffs].sort((x, y) => y.created_at - x.created_at)[0];
        if (latest) setReasons((m) => new Map(m).set(key, latest));
      }).catch(() => { asked.current.delete(key); /* 读不到原因时显示最后一条消息 */ });
    }
  }, [sig]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const offs = conns.map((c) => c.events.onEvent((e) => {
      const id = e.type === "handoff" ? handoffContact(e) : undefined;
      if (!id) return;
      asked.current.delete(keyOf(c, id));
      setTick((n) => n + 1);
    }));
    return () => offs.forEach((off) => off());
  }, [conns]);
  return (c: Conv): Reason | undefined => {
    const conn = conns.find((x) => x.key === c.device);
    return conn && c.open_handoff ? reasons.get(keyOf(conn, c.contact_id)) : undefined;
  };
}

// ---------------------------------------------------------------- 共享上下文

type Ctx = { sources: FeedSource[]; ready: boolean; partial: boolean; enabled: DeviceConn[]; staff: Staff; agents: ScopedAgent[]; multi: boolean; stage?: FieldSpec; reasonOf: (c: Conv) => Reason | undefined };
const BossCtx = createContext<Ctx>(null as unknown as Ctx);

export default function Boss({ routeId }: { routeId?: string; agents?: AgentSummary[] }) {
  useMinuteTick();
  const wide = useMedia("(min-width: 768px)");
  const enabled = useEnabled();
  const multi = enabled.filter((c) => c.status.phase === "online").length > 1;
  const agents = useScopedAgents();
  const staff = useStaff(agents);
  const g = useGroups();
  const sources = useBossFeed(enabled);
  const ready = enabled.length > 0 && enabled.length === sources.length && sources.every(s => s.countsReady);
  const partial = !ready && sources.some(s => s.countsReady) && sources.length === enabled.length &&
    sources.every(s => s.countsReady || !!s.error || s.conn.status.phase !== "online" && s.conn.status.phase !== "connecting");
  const device = useDeviceKey();
  const route = parseHomeRoute(routeId);
  const {view} = route;
  const filter = route.view === "todo" && route.filter !== "todo" ? route.filter ?? null : null;
  const counts = taskCounts(g.need.length, sources.flatMap(s => s.data ? proposalTasks(s.data,s.identity) : []));
  const alerts = counts.assistant;
  const scopeKey = JSON.stringify(enabled.map(c => c.identityKey));
  const detail = route.view === "proposals" && <div className="min-h-0 flex-1 overflow-auto">{wide && <TitlebarStrip overlap={20} />}<ProposalInbox key={routeId + device} kind={route.kind} connections={enabled}
    focus={route.personaId ? {device, personaId:route.personaId} : undefined} /></div>;
  const reasonOf = useHandoffReasons(g.need);
  const stage = stageField(useScopeFields());
  useLegacySchema(enabled);
  const ctx: Ctx = { staff, agents, multi, stage, reasonOf, sources, ready, partial, enabled };
  let body: ReactNode;
  if (!wide) {
    body = view === "assistant" ? <div className="flex h-full min-h-0 flex-col bg-panel"><BossChat key={scopeKey} g={g} alerts={alerts} back /></div>
      : route.view === "proposals" ? <div className="flex h-full flex-col"><PhoneHead title="提议待审" back={href("home")} />{detail}</div>
      : routeId === "todo" || filter ? <PhoneList g={g} filter={filter} />
      : <PhoneHome g={g} alerts={alerts} />;
  } else {
    body = (
      <div className="flex h-full min-h-0 bg-panel">
        <BossNav selected={route.view === "proposals" ? route.kind : undefined} view={view} filter={filter} g={g} alerts={alerts} />
        <section className="flex min-w-0 flex-1 flex-col">
          {view === "assistant" ? <BossChat key={scopeKey} g={g} alerts={alerts} />
            : detail || <Todo g={g} filter={filter} />}
        </section>
        {view !== "proposals" && <StatusPanel all={g.all} />}
      </div>
    );
  }
  return <BossCtx.Provider value={ctx}>{body}</BossCtx.Provider>;
}

// ---------------------------------------------------------------- 共用片段

/** 各阶段人数；没有阶段字段或各设备阶段不一致时为空 */
function useStageCounts(all: Conv[]): [string, number][] {
  const { stage } = useContext(BossCtx);
  if (!stage) return [];
  const n = new Map<string, number>();
  for (const c of all) if (c.stage) n.set(c.stage, (n.get(c.stage) ?? 0) + 1);
  return stageOrder(stage, n.keys()).map((s) => [s, n.get(s) ?? 0]);
}

/** 一句话摘要，代替统计格子 */
function Summary({ g }: { g: Groups }) {
  const { stage } = useContext(BossCtx);
  const n = g.need.length;
  if (!g.loaded) return <>正在加载…</>;
  if (!n) return <>目前没有需要你跟进的客户{g.working ? `，AI 正在接待 ${g.working} 位` : ""}。</>;
  const stages = new Set(g.need.map((it) => it.c.stage));
  const [only] = stages;
  const take = g.count.take;
  return <>现在有 <b className="font-semibold text-warn">{n} 位客户</b>等你跟进
    {take > 0 && (take === n ? "，都在等你接管" : `，其中 ${take} 位在等你接管`)}
    {stage && stages.size === 1 && only && `，${n > 1 ? "全部" : ""}在「${only}」`}。</>;
}

const today = () => {
  const d = new Date();
  return `${d.getMonth() + 1}月${d.getDate()}日 周${"日一二三四五六"[d.getDay()]}`;
};

/** 第二行：转人工原因优先，否则最后一条消息（我 / AI 前缀） */
function Preview({ c }: { c: Conv }) {
  const reason = useContext(BossCtx).reasonOf(c);
  if (reason?.reason) return <>{reason.urgency === "high" && <span className="mr-1 font-medium text-danger">紧急</span>}{reason.reason}</>;
  const who = c.last_role === "human" ? "我：" : c.last_role === "agent" ? "AI：" : "";
  return <>{who}{c.last_text || " "}</>;
}

/** 助理：未接入时缩成一行提示 */
function AssistantHint({ className }: { className?: string }) {
  return <label className={cx("flex h-10 items-center gap-2 rounded-[10px] border border-line px-3 text-[13px] text-faint", className)}>
    <Sparkles className="h-[15px] w-[15px] shrink-0" aria-hidden />
    <input disabled className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint" placeholder="交代一件事，或问问今天的情况" aria-label="给助理发消息" />
    <span className="shrink-0 text-2xs">助理接入后可用</span>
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
  const status = async (k: DeviceConn, s: "bot" | "human" | "resolved") => {
    await setContactStatus(k, c.contact_id, s);
  };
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
  const list = agents.filter((a) => a.device === c.device && (a.enabled || a.refKey === staff.keyOf(c)));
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

// ---------------------------------------------------------------- 新工作区设置

type SetupState = { done: boolean; text: string };
const FAILED: SetupState = { done: false, text: "读取失败" };
const skipKey = (c: DeviceConn) => `setup-skip-channel:${c.info?.device_id ?? c.key}`;

/** 还没有客户的工作区：四项设置的完成情况，全部完成后不再显示。旧服务端和只读访问不显示 */
function SetupList({ empty, className }: { empty: boolean; className?: string }) {
  const { scope, device } = useMergedConvs();
  const conn = useConn(device);
  const show = empty && scope !== "all" && !!conn?.canOperate && supports(conn, "workspace_v1") === true;
  return show ? <SetupRows key={conn.identityKey} conn={conn} className={className} /> : null;
}
function SetupRows({ conn, className }: { conn: DeviceConn; className?: string }) {
  const { info, error } = useWorkspace(conn.key);
  const [state, setState] = useState<{ models?: SetupState; wiki?: SetupState; channels?: SetupState }>({});
  const [skipped, setSkipped] = useState(() => platform().storage.get(skipKey(conn)) === "1");
  const generation = conn.generation;
  useEffect(() => {
    let alive = true;
    const run = (key: keyof typeof state, read: () => Promise<boolean>, yes: string, no: string) => void read()
      .then((done): SetupState => ({ done, text: done ? yes : no }), () => FAILED)
      .then((value) => { if (alive && generation === conn.generation) setState((s) => ({ ...s, [key]: value })); });
    const models = () => run("models", async () => (await conn.client.models()).some((m) => m.usable ?? (m.enabled !== false && (m.kind === "local" || m.key_configured))), "已配置", "未配置");
    const wiki = () => run("wiki", async () => (await conn.client.wiki()).length > 0, "已添加", "未添加");
    const channels = () => run("channels", async () => (await conn.client.channels()).some((c) => !c.builtin && c.enabled), "已接入", "未接入");
    models(); wiki(); channels();
    const off = conn.events.onEvent((e) => {
      if (e.type === "wiki") wiki();
      else if (e.type === "channel") channels();
    });
    return () => { alive = false; off(); };
  }, [conn, generation]);
  const skip = () => { platform().storage.set(skipKey(conn), "1"); setSkipped(true); };
  const { models, wiki, channels } = state;
  // 全部读完再显示，避免先出现再消失
  if ((!info && !error) || !models || !wiki || !channels) return null;
  const name: SetupState = info ? { done: !!info.name.trim(), text: info.name.trim() ? "已设置" : "未设置" } : FAILED;
  const rows: [string, string, SetupState][] = [
    ["工作区名称", "workspace", name], ["模型服务", "models", models], ["知识库", "wiki", wiki],
    ["渠道", "channels", skipped && !channels.done ? { done: true, text: "暂不设置" } : channels],
  ];
  if (rows.every(([, , s]) => s.done)) return null;
  return <section aria-label="工作区设置" className={className}>
    <ul className="divide-y divide-line rounded-[10px] border border-line">
      {rows.map(([label, page, s]) => <li key={page} className="flex items-center transition-colors first:rounded-t-[10px] last:rounded-b-[10px] hover:bg-hover">
        <a href={href(page, undefined, conn.key)} className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-3.5 text-[13px]">
          <span className="flex-1">{label}</span>
          <span className={s.done ? "text-ok" : "text-muted"}>{s.text}</span>
          <ChevronRight className="h-4 w-4 shrink-0 text-faint" aria-hidden />
        </a>
        {page === "channels" && !s.done && s !== FAILED && <button type="button" className="btn-ghost mr-1.5 h-8 shrink-0" onClick={skip}>暂不设置</button>}
      </li>)}
    </ul>
  </section>;
}

// ---------------------------------------------------------------- 电脑：左栏分类导航

const NAV = "flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg";
const NAV_ON = "bg-select font-medium text-fg hover:bg-select";

function BossNav({ selected, view, filter, g, alerts }: { selected?: ReviewFilter; view: string; filter: Kind | null; g: Groups; alerts: number }) {
  const {sources,ready,partial,enabled} = useContext(BossCtx);
  const alertsLowerBound = partial || sources.some(s => s.alertsTruncated || s.truncated);
  const customersReady = g.loaded && enabled.every(c => c.convs.convs !== null && !c.convs.error);
  const todoOn = view === "todo" && !filter;
  const Count = ({ n, hot, lowerBound }: { n: number | null; hot?: boolean; lowerBound?: boolean }) =>
    <span className={cx("ml-auto text-2xs tabular-nums", hot && !!n ? "font-semibold text-warn" : "text-faint")} aria-label={n === null ? "加载中" : (lowerBound ? "至少 " : "")+n}>{n === null ? "—" : n > 999 ? "999+" : lowerBound ? n+"+" : n}</span>;
  return (
    <aside className="flex w-[220px] shrink-0 flex-col border-r border-line xl:w-[240px]">
      <div className="app-drag flex h-12 shrink-0 items-center border-b border-line px-4 text-[14px] font-semibold">工作台</div>
      <nav aria-label="工作台" className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
        <a href={href("home")} aria-current={todoOn ? "page" : undefined} className={cx(NAV, todoOn && NAV_ON)}>
          <ListChecks className="h-4 w-4 shrink-0" aria-hidden />待办<Count n={customersReady ? g.need.length : null} hot /></a>
        <a href={href("home", "assistant")} aria-current={view === "assistant" ? "page" : undefined} className={cx(NAV, view === "assistant" && NAV_ON)}>
          <MessageSquare className="h-4 w-4 shrink-0" aria-hidden />助理<Count n={ready || partial ? alerts : null} lowerBound={alertsLowerBound} hot /></a>
        <div className="px-2.5 pb-1 pt-4 text-2xs font-medium text-faint">客户接待</div>
        {KINDS.map((k) => <a key={k} href={href("home", k)} aria-current={filter === k ? "page" : undefined} className={cx(NAV, filter === k && NAV_ON)}>
          <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden><span className={cx("h-[7px] w-[7px] rounded-full", KIND[k].dot)} /></span>
          {KIND[k].label}<Count n={customersReady ? g.count[k] : null} /></a>)}
        <ProposalRows nav selected={selected} />
      </nav>
    </aside>
  );
}

// ---------------------------------------------------------------- 电脑：待办队列

function Todo({ g, filter }: { g: Groups; filter: Kind | null }) {
  const items = itemsOf(g, filter);
  const shown = filter === "settled" ? items.slice(0, SETTLED_CAP) : items;
  return <>
    <header className="app-drag titlebar-end flex h-12 shrink-0 items-center gap-3 border-b border-line px-6">
      <h1 className="text-[14px] font-semibold">{filter ? KIND[filter].label : "待办"}</h1>
      <span className="text-2xs tabular-nums text-faint">{today()}</span>
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="w-full max-w-[880px] px-6 py-5 xl:px-7">
        {!filter && <SetupList empty={g.loaded && !g.all.length} className="mb-5" />}
        {!filter && <p className="text-[14px] leading-[22px] text-muted"><Summary g={g} /></p>}
        <div className={cx("mb-2 flex items-center gap-1.5 text-[12px] font-medium text-muted", !filter && "mt-4")}>
          {filter ? KIND[filter].label : "需要你"}<span className="font-normal tabular-nums text-faint">{items.length}</span>
          {shown.length > 1 && <span className="ml-auto font-normal text-faint">{filter === "settled" ? "按最近更新" : "按紧急程度"}</span>}
        </div>
        {!g.loaded ? <div className="py-6"><Loader2 className="h-4 w-4 animate-spin text-faint" aria-label="加载中" /></div>
          : shown.length ? <Queue items={shown} />
          : <p className="rounded-[10px] border border-dashed border-line px-4 py-6 text-center text-[13px] text-faint">
            {filter ? `没有${KIND[filter].label}的客户` : "暂无"}</p>}
        {filter === "settled" && items.length > SETTLED_CAP && <p className="mt-2 px-1 text-2xs text-faint">显示最近 {SETTLED_CAP} 位，其余在客户档案</p>}
        {!filter && <ProposalRows />}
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

function QueueRow({ c, kind, card }: Item & {card?: boolean}) {
  const { multi } = useContext(BossCtx);
  const a = useTodoActions(c, kind);
  const [menu, setMenu] = useState<"ai" | "more" | null>(null);
  const k = KIND[kind];
  return <li className={card ? "task-card" : "flex items-center gap-3 px-3.5 py-2.5 transition-colors first:rounded-t-[10px] last:rounded-b-[10px] hover:bg-hover"}>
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
      <a href={back} className="icon-btn h-11 w-11 text-fg" aria-label="返回工作台"><ChevronLeft className="h-7 w-7" strokeWidth={1.8} aria-hidden /></a>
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
  const { stage, sources, partial } = useContext(BossCtx);
  const alertsLowerBound = partial || sources.some(s => s.alertsTruncated || s.truncated);
  const stages = useStageCounts(g.all);
  const max = Math.max(1, ...stages.map(([, count]) => count));
  const n = g.need.length;
  return <div className="h-full overflow-y-auto bg-panel pb-6">
    <PhoneHead title="工作台" />
    <SetupList empty={g.loaded && !g.all.length} className="mx-4 mb-4" />
    <p className="px-4 pb-1 text-[14px] leading-[22px] text-muted"><Summary g={g} /></p>
    <PhoneSection title="需要你" link={n ? { href: href("home", "todo"), text: `全部 ${n} 条` } : undefined} />
    {!g.loaded ? <div className="px-4 py-3"><Loader2 className="h-4 w-4 animate-spin text-faint" aria-label="加载中" /></div>
      : n ? <ul className={GROUP}>{g.need.slice(0, PHONE_HOME_MAX).map((it) => <PhoneRow key={it.c.refKey} {...it} />)}</ul>
      : <p className={cx(GROUP, "px-4 py-4 text-[14px] text-faint")}>暂无</p>}
    <ProposalRows phone />
    {(alerts > 0 || g.need.length > 0 || sources.some(s => s.data && (s.data.customers.length || s.data.digests.length || s.data.alerts.length))) && <>
      <PhoneSection title="助理" />
      <a href={href("home", "assistant")} className={cx(GROUP, "flex min-h-[52px] items-center gap-3 px-4 text-[15px]")}>
        <Sparkles className="h-[18px] w-[18px] shrink-0 text-muted" aria-hidden />
        <span className="flex-1">{alerts ? "未完成的提醒" : "查看助理"}</span>{alerts > 0 && <span className="font-medium tabular-nums text-warn" aria-label={(alertsLowerBound ? "至少 " : "") + alerts + " 条未完成提醒"}>{alerts > 999 ? "999+" : alertsLowerBound ? alerts + "+" : alerts}</span>}
      </a>
    </>}
    {stages.length > 0 && <>
      <PhoneSection title={stage!.label} link={{ href: href("contacts"), text: "客户档案" }} />
      <ul className={GROUP}>
        {stages.map(([s, count]) => <li key={s} className="group flex h-[52px] items-center pl-4">
          <span className="flex h-full min-w-0 flex-1 items-center border-b border-line pr-4 text-[15px] group-last:border-b-0"><span className="min-w-0 truncate">{s}</span>
            <span className="ml-auto h-1 w-[88px] shrink-0 overflow-hidden rounded-full bg-line" aria-hidden><span className="block h-full rounded-full bg-primary/70" style={{ width: `${(count / max) * 100}%` }} /></span>
            <span className="w-8 shrink-0 text-right tabular-nums text-muted">{count}</span></span>
        </li>)}
      </ul>
    </>}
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
    <PhoneHead title="需要你" back={href("home")} />
    <nav aria-label="待办类型" className="flex shrink-0 gap-5 overflow-x-auto border-b border-line px-4 [scrollbar-width:none]">
      {tabs.map(([k, label, n]) => <a key={k} ref={cur === k ? tabRef : undefined} href={href("home", k)} aria-current={cur === k ? "page" : undefined}
        className={cx("flex h-11 shrink-0 items-center gap-1 whitespace-nowrap border-b-2 text-[15px]", cur === k ? "border-fg font-medium text-fg" : "border-transparent text-faint")}>
        {label}{n > 0 && <span className={cx("text-[12px] tabular-nums", k === "take" ? "font-semibold text-danger" : "text-faint")}>{n}</span>}</a>)}
    </nav>
    <div className="min-h-0 flex-1 overflow-y-auto py-3">
      {!g.loaded ? <div className="px-4 py-3"><Loader2 className="h-4 w-4 animate-spin text-faint" aria-label="加载中" /></div>
        : shown.length ? <ul className={GROUP}>{shown.map((it) => <PhoneRow key={it.c.refKey} {...it} />)}</ul>
        : <p className="px-4 py-10 text-center text-[14px] text-faint">{filter ? `没有${KIND[filter].label}的客户` : "没有需要你跟进的客户"}</p>}
      {filter === "settled" && items.length > SETTLED_CAP && <p className="mt-2 px-5 text-2xs text-faint">显示最近 {SETTLED_CAP} 位，其余在客户档案</p>}
    </div>
  </div>;
}

/** 编号头像（圆角方块，浅灰组内用面板底） */
function Tile({ name }: { name: string }) {
  const digits = /(\d+)$/.exec(name.trim())?.[1];
  return <span aria-hidden className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-panel text-[14px] font-semibold tabular-nums text-muted">
    {digits ? digits.slice(-2) : Array.from(name.trim())[0] ?? "?"}</span>;
}

function PhoneRow({ c, kind, card }: Item & {card?: boolean}) {
  const { multi } = useContext(BossCtx);
  const a = useTodoActions(c, kind);
  const [menu, setMenu] = useState(false);
  const k = KIND[kind];
  return <li className={card ? "task-card group relative" : "group relative flex items-center gap-3 pl-3"}>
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

// ---------------------------------------------------------------- 中间：助理

const kindIcon = {knowledge: BookOpen, skill: Sparkles, style: Drama};
function FeedErrors() {
  const {sources,enabled} = useContext(BossCtx);
  const anyOnline = enabled.some(c => c.status.phase === "online");
  return <>{enabled.map(c => {
    const source = sources.find(s => s.conn === c);
    const offline = c.status.phase !== "online" && c.status.phase !== "connecting";
    const authErr = c.status.phase === "unauthorized" || c.status.phase === "mismatch";
    if (offline && !authErr && anyOnline) return null;
    const error = offline ? "设备未连接" : source?.error;
    return error && <p role="alert" key={c.key} className="px-3 py-2 text-[13px] text-muted">{c.name} · {error}
      <button className="btn-ghost" onClick={() => void (offline ? retryDevice(c.key) : source?.reload())}>重试</button></p>;
  })}</>;
}

function ProposalRows({phone,nav,selected}: {phone?: boolean; nav?: boolean; selected?: ReviewFilter}) {
  const {sources,ready,partial} = useContext(BossCtx);
  const counts = sources.flatMap(s => s.data?.counts ?? []);
  const total = counts.reduce((n,c) => n+c.open,0);
  const limited = sources.some(s => s.truncated || s.alertsTruncated);
  const display = (n: number, truncated = false) => !ready && !partial ? "—" : n > 999 ? "999+" : truncated || partial ? n + "+" : n;
  if (phone && ready && !total) return <FeedErrors />;
  const row = (k:ReviewFilter) => {
    const group = k === "reviews" ? counts : counts.filter(c => c.kind === k), n = group.reduce((v,c) => v+c.open,0);
    const urgent = group.reduce((v,c) => v+c.urgent,0), Icon = k === "reviews" ? ListChecks : kindIcon[k];
    return <a key={k} href={href("home",homePath(k))} aria-current={selected === k ? "page" : undefined}
      className={nav ? cx(NAV,selected === k && NAV_ON) : cx("flex min-h-11 items-center gap-2.5 px-3.5 text-[13px] hover:bg-hover",phone && "min-h-[52px] text-[15px]")}>
      <Icon aria-hidden className="h-4 w-4" />{k === "reviews" ? "全部提议" : kindLabel[k]}{!nav && urgent > 0 && <span className="pill pill-red">高风险 {urgent}</span>}
      <span aria-label={ready || partial ? (partial || limited ? "至少 " : "")+n+" 条待审" : "加载中"} className={cx("ml-auto tabular-nums",group.some(c => c.unacked) ? "font-semibold text-warn" : "text-faint")}>{display(n,limited)}</span>
      {!nav && <ChevronRight className="h-4 w-4 text-faint" aria-hidden />}</a>;
  };
  return <>
    {phone ? <PhoneSection title="提议待审" /> : <div className="flex px-2.5 pb-1 pt-4 text-2xs font-medium text-faint">提议待审
      {nav && <span className="ml-auto" aria-label={ready || partial ? (partial || limited ? "至少 " : "")+total+" 条待审" : "加载中"}>{display(total,limited)}</span>}</div>}
    {!nav && <FeedErrors />}
    {!nav && ready && !total ? <p className="p-3 text-[13px] text-faint">没有待审提议</p> :
      <div className={nav ? "flex flex-col" : phone ? GROUP : "divide-y divide-line rounded-[10px] border border-line bg-panel"}>
        {row("reviews")}
        <details className="ml-3 border-l border-line pl-2" open={selected && selected !== "reviews" ? true : undefined}>
          <summary className="cursor-pointer px-2 py-2 text-2xs text-muted hover:text-fg">按类型查看</summary>
          <div className="flex flex-col">{proposalKinds.map(row)}</div>
        </details>
      </div>}
  </>;
}

type ProposalTask = ReturnType<typeof proposalTasks>[number] & {source: FeedSource};
type CustomerTask = {key: string; group: "customer"; done: boolean; time: number; c: Conv; outcome?: BossFeed["customers"][number]["outcome"]};
type AssistantTask = ProposalTask | CustomerTask;

function BossChat({ g, alerts, back }: { g: Groups; alerts: number; back?: boolean }) {
  const {sources,enabled,partial} = useContext(BossCtx);
  const alertsLowerBound = partial || sources.some(s => s.alertsTruncated || s.truncated);
  const previous = useRef<string[]>([]), seenOpen = useRef(new Set<string>());
  const [expanded,setExpanded] = useState(false);
  const [announcement,announce] = useState("");
  const proposal = sources.flatMap(source => source.data ? proposalTasks(source.data,source.identity).map(t => ({...t,source})) : []);
  const alertTasks = proposal.filter(t => t.group === "alert").sort((a,b) => b.time-a.time);
  const hiddenAlerts = new Set(alertTasks.filter(t => !t.done).slice(5));
  const overflow = new Map<string,{label: string; count: number}>();
  for (const t of hiddenAlerts) {
    const kind = proposalKind(t.alert.target), url = href("home",homePath(kind,t.alert.persona_id),t.source.conn.key);
    overflow.set(url,{label:kindLabel[kind],count:(overflow.get(url)?.count ?? 0)+1});
  }
  const digests = proposal.filter(t => t.group === "digest").sort((a,b) => proposalKinds.indexOf(a.digest.kind)-proposalKinds.indexOf(b.digest.kind));
  const keyOf = (c: Conv) => JSON.stringify([enabled.find(d => d.key === c.device)?.identityKey,"customer",c.contact_id]);
  const customers: CustomerTask[] = g.need.slice(0,5).map(({c}) => ({key:keyOf(c),group:"customer",c,done:false,time:c.updated_at}));
  const byDevice = new Map(sources.map(s => [s.conn.key,{data:s.data,revision:s.revision}]));
  const temporary = useRef(new Map<string,{time:number; revision?: number}>());
  for (const c of g.all) {
    const current = kindOf(c), key = keyOf(c);
    if (current && current !== "settled") { temporary.current.delete(key); continue; }
    const source = byDevice.get(c.device);
    const data = source?.data;
    const outcome = data?.customers.find(o => o.contact_id === c.contact_id);
    if (outcome) {
      temporary.current.delete(key);
      customers.push({key,group:"customer",c,done:true,time:outcome.handled_at,outcome:customerOutcome(c,outcome.outcome)});
    } else if (seenOpen.current.has(key) && (current === "settled" || c.status === "bot" || c.status === "draft")) {
      const cached = temporary.current.get(key) ?? {time:Date.now()/1000,revision:source?.revision};
      temporary.current.set(key,cached);
      if (cached.revision === source?.revision) customers.push({key,group:"customer",c,done:true,time:cached.time,outcome:customerOutcome(c,undefined,true)});
    }
  }
  const tasks = stableOrder<AssistantTask>(previous.current,[...alertTasks.filter(t => !hiddenAlerts.has(t)),...customers,...digests]);
  useEffect(() => {
    previous.current = tasks.map(t => t.key);
    tasks.forEach(t => { if (!t.done) seenOpen.current.add(t.key); });
  },[tasks]);
  const sourceRef = useRef(sources);
  sourceRef.current = sources;
  useEffect(() => () => sourceRef.current.forEach(s => s.resetLegacy()),[]);
  const {visible,more} = visibleTasks(tasks,seenOpen.current,expanded);
  return <>
    {back ? <PhoneHead title="助理" back={href("home")} /> : <header className="app-drag titlebar-end flex h-12 shrink-0 items-center border-b border-line px-6"><h1>助理</h1></header>}
    <div className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto flex max-w-[720px] flex-col gap-4 px-4 py-6">
      <FeedErrors />
      <Bubble><Summary g={g} />{alerts > 0 && (alertsLowerBound ? ` 另有至少 ${alerts} 条未完成的提醒。` : ` 另有 ${alerts} 条未完成的提醒。`)}</Bubble>
      <ul className="flex flex-col gap-2 pl-10 max-md:pl-0" aria-label="助理任务">
        {visible.map(t => {
          if (t.group !== "customer") return <ProposalTaskRow key={t.key} task={t} announce={announce} />;
          if (t.done) return <DoneTaskRow key={t.key} title={t.c.name} link={href("inbox",t.c.contact_id,t.c.device)} status={t.outcome === "approved" ? "已审批" : t.outcome === "resolved" ? "已解决" : "已交回 AI"} time={t.time} />;
          const Row = back ? PhoneRow : QueueRow;
          return <Row key={t.key} card c={t.c} kind={kindOf(t.c)!} />;
        })}
      </ul>
      {[...overflow].map(([url,o]) => <a key={url} href={url} className="text-primary">{o.label} · 其余 {o.count} 条</a>)}
      {g.need.length > 5 && <a href={href("home","todo")} className="text-primary">客户 · 其余 {g.need.length-5} 条</a>}
      {more > 0 && <button aria-expanded={expanded} className="btn-ghost" onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "更多已处理 "+more}</button>}
      <span className="sr-only" aria-live="polite">{announcement}</span>
    </div></div>
    <AssistantHint className="mx-auto mb-4 w-full max-w-[672px]" />
  </>;
}

function Checked() {
  return <span role="img" aria-label="已处理" className="task-check task-check-on"><Check size={14} /></span>;
}
function DoneTaskRow({title,link,status,time}: {title:string;link:string;status:string;time:number}) {
  return <li className="task-card task-card-done"><Checked /><a href={link} className="min-w-0 flex-1 truncate text-[13px]">{title}</a>
    <span className="pill">{status}</span><span className="text-2xs">{relTime(time)}</span></li>;
}
const alertStatus = {open:"已阅",accepted:"已接受",rejected:"已忽略",stale:"已过期",reverted:"已撤回"};
function ProposalTaskRow({task:t,announce}: {task: ProposalTask; announce: (text:string) => void}) {
  const {multi} = useContext(BossCtx);
  const [expanded,setExpanded] = useState(false);
  const a = t.group === "alert" ? t.alert : undefined, d = t.group === "digest" ? t.digest : undefined;
  const kind = a ? proposalKind(a.target) : d!.kind, persona = a?.persona_id ?? d?.persona_id;
  const conn = t.source.conn;
  const link = href("home", homePath(kind,persona),conn.key);
  const title = a?.title ?? (persona ? (resolveHistoryAgent(conn.agents.agents ?? [],persona)?.name ?? persona)+" · " : "")+kindLabel[kind]+"提醒";
  const ids = a ? (a.status === "open" ? [a.proposal_id] : []) : d!.open_ids;
  const canAck = conn.canOperate && ids.length > 0 && (supports(conn,"boss_feed_v1") || (!!a && !t.done));
  const status = a ? (t.done ? alertStatus[a.status] : alertKind(a).label) :
    d!.open ? (t.done ? "已阅 · " : "")+"待审 "+d!.open : "已处理 "+(d!.accepted+d!.rejected+d!.other);
  const details = d ? [d.open && "待审 "+d.open, d.accepted && "已接受 "+d.accepted, d.rejected && "已忽略 "+d.rejected].filter(Boolean).join(" · ") : undefined;
  async function toggle() {
    if (t.source.busy(t.key)) return;
    try {
      await t.source.ack(t.key,ids,!t.done);
      announce(title+(t.done ? "未阅" : "已阅")+(d?.open ? "，还有 "+d.open+" 条待审" : ""));
    } catch (e) { toast(errText(e),"error"); announce(errText(e)); }
  }
  return <li className={cx("task-card",t.done && "task-card-done")}>
    {canAck ? <button type="button" role="checkbox" aria-label={"已阅："+title} aria-checked={t.done} aria-disabled={t.source.busy(t.key)} className={cx("task-check",t.done && "task-check-on")} onClick={toggle}><Check size={14} /></button> : t.done && <Checked />}
    <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2">
      {t.done ? a ? <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className="min-w-0 flex-1 truncate text-left text-[13px]">{title}</button> : <a href={link} title={details} aria-description={details} className="min-w-0 flex-1 truncate text-[13px]">{title}</a> :
        <span className="text-[14px] font-medium">{title}</span>}
      {multi && <SourceBadge conn={conn} />}
      <span className={cx("pill",!t.done && (a ? alertKind(a).pill : "pill-gray"))}>{status}</span>
      <span className={cx("text-2xs",t.done ? "text-muted" : "text-faint")}>{relTime(t.time)}</span></div>
      {(!t.done || (a && expanded)) && <>
        {a?.rationale && <p className="text-[13px] text-muted">{a.rationale}</p>}
        {(a?.before_text || a?.after_text) && <p className="boss-quote line-clamp-3">{[a.before_text,a.after_text].filter(Boolean).join(" → ").replace(/<sep>/g," ")}</p>}
        {d && <><p className="text-[13px] text-muted">{d.titles.join(" · ")}</p><p className="text-2xs text-muted">{details}</p></>}
        <a href={link} className={t.done ? "text-primary" : "btn-primary mt-2 h-7"}>查看提议</a>
      </>}
    </div></li>;
}

function Bubble({ children }: { children: ReactNode }) {
  return <div className="flex gap-3">
    <span className="boss-mark mt-0.5"><Sparkles className="h-3.5 w-3.5" aria-hidden /></span>
    <div className="min-w-0 flex-1 text-[14px] leading-[22px]">{children}</div>
  </div>;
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
// ---------------------------------------------------------------- 右栏

function StatusPanel({ all }: { all: Conv[] }) {
  const { agents, staff, multi, stage } = useContext(BossCtx);
  const [tab, setTab] = useState<"status" | "follow" | "memory">("status");
  const stages = useStageCounts(all);
  const max = Math.max(1, ...stages.map(([, count]) => count));
  const now = Date.now() / 1000;
  const upcoming = all.filter((c) => c.status !== "resolved").flatMap((c) => {
    const age = now - c.updated_at;
    if (c.last_role === "customer" && c.channel.startsWith("wechat") && WINDOW_SEC - age < 12 * 3600 && age < WINDOW_SEC)
      return [{ c, when: `${Math.max(1, Math.round((WINDOW_SEC - age) / 3600))} 小时`, text: "微信回复窗口到期", urgent: true }];
    if (c.last_role === "customer" && age > 600) return [{ c, when: relTime(c.updated_at), text: "客户在等回复", urgent: age > 3600 }];
    if (c.last_role !== "customer" && age > 86400) return [{ c, when: `${Math.floor(age / 86400)} 天`, text: "客户没回复", urgent: false }];
    return [];
  }).sort((a, b) => Number(b.urgent) - Number(a.urgent)).slice(0, 8);
  const needsBoss = (c: Conv) => c.status === "human" || c.open_handoff || !!c.has_draft;
  const per = (a: ScopedAgent, f: (c: Conv) => boolean) => all.filter((c) => c.device === a.device && staff.keyOf(c) === a.refKey && c.status !== "resolved" && f(c)).length;
  const tabs = [["status", "状态"], ["follow", "跟进"], ["memory", "记忆"]] as const;
  return (
    <aside className="hidden w-[280px] shrink-0 flex-col border-l border-line xl:flex">
      <nav className="app-drag flex h-12 shrink-0 items-end gap-5 border-b border-line px-4" role="tablist">
        {tabs.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
          className={cx("border-b-2 pb-3.5 text-[13px]", tab === k ? "border-fg font-medium text-fg" : "border-transparent text-faint hover:text-fg")}>{label}</button>)}
      </nav>
      {tab !== "status" ? <p className="p-5 text-[13px] text-faint">{tab === "follow" ? "跟进事项" : "记忆"}在助理接入后显示</p> :
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Panel title="AI 员工" link={href("agents")}>
          {agents.filter(a => a.enabled || per(a, () => true) > 0).map((a) => {
            const human = per(a, needsBoss);
            const sub = activeVersion(a);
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
        {stages.length > 0 && <Panel title={stage!.label} link={href("contacts")}>
          <div className="flex flex-col gap-2 px-1">
            {stages.map(([s, count]) => <div key={s} className="grid grid-cols-[76px_1fr_24px] items-center gap-2 text-[13px] text-muted">
              <span className="truncate" title={s}>{s}</span><span className="h-1.5 overflow-hidden rounded-full bg-hover"><span className="block h-full rounded-full bg-primary/70" style={{ width: `${(count / max) * 100}%` }} /></span>
              <span className="text-right tabular-nums">{count}</span></div>)}
          </div>
        </Panel>}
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
