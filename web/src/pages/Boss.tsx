// 老板台：左侧按「要不要老板管」排序的会话，中间老板助理对话 / 招聘看板，右侧全局状态。
// 老板助理的后端尚未接入：对话区先用现有数据生成简报和待处理卡片，输入框禁用。
import { useMemo, useState, type ReactNode } from "react";
import { Check, ChevronRight, Circle, Crown, Hand, KanbanSquare, Loader2, MessageSquare } from "lucide-react";
import { api, useConvStore, type AgentSummary, type ConversationItem } from "../core";
import { Avatar, cx, errText, go, href, relTime, toast, useMinuteTick } from "../ui";

const STAGES = ["新线索", "沟通中", "已推荐岗位", "待面试", "已入职", "不合适", "流失"];
const DONE_STAGES = new Set(["不合适", "流失"]);
const WINDOW_SEC = 48 * 3600;

const needsBoss = (c: ConversationItem) => c.status === "human" || c.open_handoff;
const aiThinking = (c: ConversationItem) => c.status === "bot" && c.last_role === "customer";

function useGroups() {
  const convs = useConvStore((s) => s.convs);
  return useMemo(() => {
    const all = [...(convs ?? [])].sort((a, b) => b.updated_at - a.updated_at);
    return {
      loaded: convs !== null,
      all,
      need: all.filter((c) => c.status !== "resolved" && needsBoss(c)),
      working: all.filter((c) => c.status === "bot" && !c.open_handoff),
      settled: all.filter((c) => c.status === "resolved"),
    };
  }, [convs]);
}

export default function Boss({ routeId, agents }: { routeId?: string; agents?: AgentSummary[] }) {
  useMinuteTick();
  const g = useGroups();
  const view = routeId === "board" ? "board" : "chat";
  const agentName = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a.name])), [agents]);
  const nameOf = (c: ConversationItem) => agentName.get(c.agent_id ?? "") ?? agentName.get("default") ?? "AI";
  return (
    <div className="flex h-full min-h-0 bg-panel">
      <BossList view={view} g={g} nameOf={nameOf} />
      <section className="flex min-w-0 flex-1 flex-col">
        {view === "board" ? <Board all={g.all} agents={agents} nameOf={nameOf} /> : <BossChat g={g} nameOf={nameOf} />}
      </section>
      {view === "chat" && <StatusPanel all={g.all} agents={agents} />}
    </div>
  );
}

// ---------------------------------------------------------------- 左栏

function BossList({ view, g, nameOf }: { view: string; g: ReturnType<typeof useGroups>; nameOf: (c: ConversationItem) => string }) {
  const [showSettled, setShowSettled] = useState(false);
  return (
    <aside className="hidden w-[288px] shrink-0 flex-col border-r border-line bg-sunken lg:flex">
      <div className="flex h-14 shrink-0 items-center px-4 text-[14px] font-semibold">老板台</div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        <a href={href("boss")} className={cx("boss-head", view === "chat" && "boss-head-on")}>
          <span className="boss-mark"><Crown className="h-3.5 w-3.5" aria-hidden /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13.5px] font-medium">老板助理</span>
            <span className="block truncate text-2xs text-faint">{g.need.length ? `${g.need.length} 件事等你处理` : "一切正常"}</span>
          </span>
        </a>
        <div className="ml-[22px] mt-1 border-l border-line pl-2">
          <a href={href("boss")} className={cx("boss-sub", view === "chat" && "boss-sub-on")}><MessageSquare className="h-3.5 w-3.5" aria-hidden />对话</a>
          <a href={href("boss", "board")} className={cx("boss-sub", view === "board" && "boss-sub-on")}><KanbanSquare className="h-3.5 w-3.5" aria-hidden />招聘看板
            <span className="ml-auto tabular-nums text-faint">{g.all.length}</span></a>
        </div>

        <Section title="需要你" count={g.need.length} tone="warn">
          {g.need.map((c) => <Row key={c.contact_id} c={c} icon={<Hand className="h-3.5 w-3.5 text-warn" aria-hidden />}
            sub={c.open_handoff ? "转人工" : "人工处理中"} subTone="warn" />)}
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

function BossChat({ g, nameOf }: { g: ReturnType<typeof useGroups>; nameOf: (c: ConversationItem) => string }) {
  const stages = countStages(g.all);
  const shown = g.need.slice(0, 6);
  return <>
    <header className="flex h-14 shrink-0 items-center gap-2.5 border-b border-line px-5">
      <span className="boss-mark"><Crown className="h-3.5 w-3.5" aria-hidden /></span>
      <h1 className="text-[14px] font-semibold">老板助理</h1>
      <span className="text-2xs text-faint">可查看全部 {g.all.length} 个会话</span>
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[680px] flex-col gap-6 px-6 py-6">
        <Bubble>
          <p className="font-medium">{g.need.length ? `有 ${g.need.length} 件事等你处理。` : "目前没有需要你处理的事。"}</p>
          <dl className="boss-stats">
            {["新线索", "沟通中", "待面试", "已入职"].map((s) => <div key={s}><dd>{stages.get(s) ?? 0}</dd><dt>{s}</dt></div>)}
          </dl>
        </Bubble>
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

// ---------------------------------------------------------------- 中间：招聘看板

function Board({ all, agents, nameOf }: { all: ConversationItem[]; agents?: AgentSummary[]; nameOf: (c: ConversationItem) => string }) {
  const [agent, setAgent] = useState<string | null>(null);
  const [stuck, setStuck] = useState(false);
  const list = all.filter((c) => (!agent || (c.agent_id ?? "default") === agent) && (!stuck || needsBoss(c)));
  const cols = [...STAGES, ...new Set(all.map((c) => c.stage).filter((s) => s && !STAGES.includes(s)))];
  return <>
    <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line px-5">
      <h1 className="text-[14px] font-semibold">招聘看板</h1>
      <div className="flex gap-1.5" role="group" aria-label="筛选">
        <button type="button" className={cx("boss-chip", !agent && "boss-chip-on")} onClick={() => setAgent(null)}>全部员工</button>
        {agents?.filter((a) => a.enabled).map((a) => <button key={a.id} type="button" className={cx("boss-chip", agent === a.id && "boss-chip-on")} onClick={() => setAgent(a.id)}>{a.name}</button>)}
        <button type="button" className={cx("boss-chip", stuck && "boss-chip-on")} aria-pressed={stuck} onClick={() => setStuck((v) => !v)}>只看需要你</button>
      </div>
    </header>
    <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto bg-app p-4">
      {cols.map((s) => {
        const cards = list.filter((c) => (c.stage || "新线索") === s);
        if (DONE_STAGES.has(s) && !cards.length) return null;
        return <div key={s} className={cx("flex w-[208px] shrink-0 flex-col gap-2", DONE_STAGES.has(s) && "opacity-70")}>
          <div className="flex items-center gap-1.5 px-1 text-[12.5px] font-medium">{s}<span className="tabular-nums text-faint">{cards.length}</span></div>
          <div className="flex min-h-0 flex-col gap-2 overflow-y-auto pb-2">
            {cards.map((c) => <a key={c.contact_id} href={href("inbox", c.contact_id)} className={cx("boss-card", needsBoss(c) && "boss-card-warn")}>
              <span className="flex items-center gap-2">
                <span className="truncate text-[13px] font-medium">{c.name}</span>
                {needsBoss(c) ? <span className="ml-auto shrink-0 text-2xs text-warn">需要你</span> : <span className="ml-auto shrink-0 text-2xs text-faint">{relTime(c.updated_at)}</span>}
              </span>
              <span className="line-clamp-2 text-[12px] leading-[17px] text-muted">{c.last_text || " "}</span>
              <span className="text-2xs text-faint">{nameOf(c)}</span>
            </a>)}
          </div>
        </div>;
      })}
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
              {a.enabled ? <span className="text-right text-2xs tabular-nums text-muted">接待 {per(a.id, (c) => c.status === "bot")}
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
