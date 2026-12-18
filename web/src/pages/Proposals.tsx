// 员工页「提议」：自动整理（可手动立即整理）、逐条归因明细，以及「反馈机制」「示范样本」两个审阅栏目。
// 提议接受即刻生效；待审阅的在上，已接受与已处理的折叠在下方，展开后可逐条查看、撤回。
import { useId, useCallback, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, ListChecks } from "lucide-react";
import {
  agentPath, activeVersion as onlineVersion, DeviceContext, kindLabel, proposalKind, type DeviceConn, type DeviceKey, type ProposalKind, useMergedConvs, type Agent, type ApiClient, resolveHistoryAgent, useDeviceAgents, ApiError, useClient, useDeviceConn, useDeviceKey,
  type ConflictChoice, type ProposalCategory, type Proposal, type ProposalEvidenceRecord, type ProposalStatus, type ProposalRun, type ProposalRunDetail, type ProposalRunItem, type ProposalRunStatus, type ProposalTarget,
} from "../core";
import { Avatar, SourceBadge, cx, errText, href, relTime, Select, Spinner, toast } from "../ui";

// ---------------------------------------------------------------- 文案映射

const ACTIVE = new Set<ProposalRunStatus>(["queued", "attributing", "merging"]);
const RUN_STATUS: Record<ProposalRunStatus, { label: string; pill: string }> = {
  queued: { label: "排队中", pill: "pill-gray" },
  attributing: { label: "归因中", pill: "pill-blue" },
  merging: { label: "合并中", pill: "pill-blue" },
  done: { label: "已完成", pill: "pill-ok" },
  no_change: { label: "无新标注", pill: "pill-gray" },
  failed: { label: "失败", pill: "pill-red" },
};
const TARGET_LABEL: Record<ProposalTarget, string> = {
  persona_style: "言语风格", playbook_rule: "接待规则", skill_sop: "业务技能", wiki_fact: "知识核对", example: "黄金对比例子",
};
const PROPOSAL_STATUS: Record<ProposalStatus, { label: string; pill: string }> = {
  open: { label: "待审阅", pill: "pill-blue" },
  accepted: { label: "已接受", pill: "pill-ok" },
  reverted: { label: "已撤回", pill: "pill-gray" },
  rejected: { label: "已忽略", pill: "pill-gray" },
  stale: { label: "已过期", pill: "pill-warn" },
};
const ITEM_STATUS: Record<string, string> = { unattributable: "无法归因", covered: "已覆盖", clue: "线索", expired: "已忽略", pending: "待整理", leased: "整理中" };
const REASON: Record<string, string> = {
  style_nuance: "语感微调", insufficient_evidence: "证据不足", one_off_fact: "一次性事实", client_state: "客户个人情况", contradictory: "前后矛盾", other: "其他",
};
const EVIDENCE_FROM = { rejected: "原回复", chosen: "改写", comment: "批注" } as const;
const SOURCE_BADGE: Record<string, { label: string; pill: string }> = {
  draft_edit: { label: "人机交互", pill: "pill-blue" },
  selection: { label: "划词标注", pill: "pill-gray" },
  message: { label: "整轮标注", pill: "pill-gray" },
  human_reply: { label: "人工回复", pill: "pill-ok" },
};

const showText = (t: string) => t.replace(/<sep>/g, "\n");
const isDataIssue = (target: ProposalTarget, payload: Record<string, unknown> | undefined, flag?: boolean) =>
  target === "wiki_fact" && !!(flag ?? payload?.data_source_issue);
const targetPill = (target: ProposalTarget, dataIssue: boolean) =>
  dataIssue ? <span className="pill pill-warn">数据源异常</span> : <span className="pill pill-gray">{TARGET_LABEL[target] ?? target}</span>;

// ---------------------------------------------------------------- 折叠栏目

/** 「学习与提议」页的全部展开 / 收起：在带 data-fold-scope 的容器上派发，容器内的栏目各自响应。 */
export const FOLD_ALL_EVENT = "fold-all";

/**
 * 栏目展开状态：数据首次就绪时按 auto 定下默认（未知前视为收起），之后不再随数据自动开合，
 * 免得接受完最后一条或批次处理完时栏目突然收起；用户切换后保持其选择。
 */
export function useFold(auto?: boolean) {
  const [initial, setInitial] = useState(auto);
  if (initial === undefined && auto !== undefined) setInitial(auto);
  const [user, setUser] = useState<boolean>();
  const [touched, setTouched] = useState(false);
  const set = useCallback((open: boolean) => { setTouched(true); setUser(open); }, []);
  return { open: user ?? initial ?? auto ?? false, set, animate: touched };
}
export type FoldState = ReturnType<typeof useFold>;

type FoldProps = {
  fold: FoldState; title: ReactNode; summary?: ReactNode; actions?: ReactNode; children: ReactNode; level?: 2 | 3;
} & Omit<HTMLAttributes<HTMLElement>, "title" | "children">;

/**
 * 可折叠栏目：整行标题可点，箭头旋转指示状态；右侧操作区点击不触发折叠。
 * 内容始终挂载（保留编辑中的表单与已加载数据），收起后 inert 且不可见；高度用 grid 行 0fr↔1fr 平滑过渡。
 */
export function FoldSection({ fold, title, summary, actions, children, level = 2, className, ...rest }: FoldProps) {
  const { open, set, animate } = fold;
  const id = useId();
  const section = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  // 过渡结束前保持裁切，展开稳定后放开 overflow，避免内部弹层与焦点环被裁掉
  const [settledAt, setSettledAt] = useState(open);
  const settled = !animate || settledAt === open;
  useEffect(() => {
    if (settledAt === open) return;
    const timer = setTimeout(() => setSettledAt(open), 240);
    return () => clearTimeout(timer);
  }, [open, settledAt]);
  useEffect(() => { body.current?.toggleAttribute("inert", !open); }, [open]);
  const setRef = useRef(set);
  setRef.current = set;
  useEffect(() => {
    const scope = section.current?.closest("[data-fold-scope]");
    if (!scope) return;
    const onAll = (e: Event) => setRef.current(!!(e as CustomEvent<boolean>).detail);
    scope.addEventListener(FOLD_ALL_EVENT, onAll);
    return () => scope.removeEventListener(FOLD_ALL_EVENT, onAll);
  }, []);
  const Heading = `h${level}` as const;
  return <section ref={section} aria-labelledby={`${id}-h`} className={cx("gap-0", className)} {...rest}>
    <div onClick={() => set(!open)}
      className="group/fold -mx-2 flex min-h-10 cursor-pointer flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-lg px-2 py-1 transition-colors duration-100 hover:bg-hover/60">
      <Heading id={`${id}-h`} className="min-w-0">
        <button type="button" aria-expanded={open} aria-controls={`${id}-b`} className="-ml-0.5 flex min-w-0 items-center gap-1.5 rounded-md text-left">
          <ChevronRight aria-hidden strokeWidth={2.25}
            className={cx("h-4 w-4 shrink-0 text-faint transition-transform duration-200 ease-out group-hover/fold:text-muted motion-reduce:transition-none", open && "rotate-90")} />
          <span className="truncate">{title}</span>
        </button>
      </Heading>
      {summary && <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-2xs">{summary}</span>}
      {actions && <div className="ml-auto flex shrink-0 cursor-default items-center gap-2" onClick={(e) => e.stopPropagation()}>{actions}</div>}
    </div>
    <div id={`${id}-b`} ref={body}
      className={cx("grid", animate && "transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none", open ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}>
      <div className={cx("min-h-0", !(open && settled) && "overflow-hidden", !open && settled && "invisible")}>
        <div className="flex flex-col gap-4 pt-4">{children}</div>
      </div>
    </div>
  </section>;
}

/** 栏目标题旁的计数药丸：有待办时用强调色，清空后退回中性灰。 */
export function CountPill({ active, children }: { active: boolean; children: ReactNode }) {
  return <span className={cx("pill tabular-nums", active ? "pill-blue" : "pill-gray")}>{children}</span>;
}

// ---------------------------------------------------------------- 数据

export function useReadOnly() {
  const conn = useDeviceConn();
  return !conn?.canOperate;
}

export function loadProposalReview(client: ApiClient, agent: Pick<Agent, "persona_id">) {
  const personaId = agent.persona_id;
  if (!personaId) throw new Error("需更新此设备");
  return Promise.all([client.proposalRuns({ persona_id: personaId, limit: 50 }), client.proposalProposals({ persona_id: personaId, scope: "persona", limit: 500 })]);
}

function useProposals(personaId: string) {
  const conn = useDeviceConn();
  const client = useClient();
  const [runs, setRuns] = useState<ProposalRun[]>();
  const [proposals, setProposals] = useState<Proposal[]>();
  const [error, setError] = useState("");
  const load = useCallback(() => {
    const gen = conn?.generation;
    return loadProposalReview(client, { persona_id: personaId })
      .then(([r, p]) => { if (gen !== conn?.generation) return; setRuns(r); setProposals(p); setError(""); })
      .catch((e) => { if (gen === conn?.generation) setError(errText(e)); });
  }, [conn, client, personaId]);
  useEffect(() => { setRuns(undefined); setProposals(undefined); setError(""); }, [client, personaId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!conn) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => void load(), 150); };
    const offEvent = conn.events.onEvent((e) => { if (e.type === "proposal" && e.persona_id === personaId) schedule(); });
    const offReconnect = conn.events.onReconnect(schedule);
    return () => { clearTimeout(timer); offEvent(); offReconnect(); };
  }, [conn, personaId, load]);
  const upsertRun = (r: ProposalRun) => setRuns((rs) => [r, ...(rs ?? []).filter((x) => x.id !== r.id)].sort((a, b) => b.id - a.id));
  const updateProposal = (p: Proposal) => setProposals((ps) => ps?.map((x) => (x.id === p.id ? p : x)));
  return { runs, proposals, error, load, upsertRun, updateProposal };
}

// ---------------------------------------------------------------- 主体

export function ProposalSections({ agent, activeVersion, onTextChanged }: { agent: Agent; activeVersion: string; onTextChanged: () => void }) {
  const personaId = agent.persona_id!;
  const device = useDeviceKey();
  const conn = useDeviceConn();
  const [model, setModel] = useState<{ label: string; usable: boolean }>();
  const [modelError, setModelError] = useState(false);
  const seq = useRef(0);
  const client = useClient();
  const refreshModel = useCallback(async () => {
    const request = ++seq.current, generation = conn?.generation;
    const valid = () => seq.current === request && conn?.generation === generation;
    try {
      const [{ effective }, services] = await Promise.all([client.proposalSettings(), client.models()]);
      if (valid()) {
        setModelError(false);
        setModel({ usable: effective.usable, label: [services.find(s => s.id === effective.provider)?.label ?? effective.provider, effective.model].filter(Boolean).join(" / ") });
      }
    } catch { if (valid()) setModelError(true); }
  }, [conn, client]);
  useEffect(() => {
    void refreshModel();
    const off = conn?.events.onReconnect(refreshModel);
    const visible = () => { if (document.visibilityState === "visible") void refreshModel(); };
    document.addEventListener("visibilitychange", visible);
    return () => { seq.current++; off?.(); document.removeEventListener("visibilitychange", visible); };
  }, [conn, refreshModel]);
  const readOnly = useReadOnly();
  const { runs, proposals, error, load, upsertRun, updateProposal } = useProposals(personaId);
  const [runId, setRunId] = useState<number>();
  const [detail, setDetail] = useState(false);
  const [starting, setStarting] = useState(false);
  const run = runs?.find((r) => r.id === runId) ?? runs?.[0];
  const active = runs?.find((r) => ACTIVE.has(r.status));
  const feedback = useMemo(() => proposals?.filter((p) => p.category === "feedback") ?? [], [proposals]);
  const examples = useMemo(() => proposals?.filter((p) => p.category === "example") ?? [], [proposals]);

  const start = async () => {
    setStarting(true);
    try {
      const r = await client.triggerProposals(agent, { version: activeVersion });
      upsertRun(r);
      setRunId(r.id);
    } catch (e) {
      toast(errText(e), "error");
      void load();
    } finally {
      setStarting(false);
    }
  };
  const common = { activeVersion, reload: load, onUpdate: updateProposal, onTextChanged };
  const overview = useFold(true);
  const pendingTotal = proposals?.filter((p) => p.status === "open").length ?? 0;
  const runState = run && (RUN_STATUS[run.status] ?? { label: run.status, pill: "pill-gray" });
  const modelMissing = modelError || (!!model && !model.usable);

  return <>
    <FoldSection fold={overview} title="提议"
      summary={<>
        {active ? <span role="status" className="pill pill-blue gap-1"><Spinner className="h-3 w-3" />{RUN_STATUS[active.status].label}…</span>
          : !overview.open && run && runState && <>
            <span className={cx("pill", runState.pill)}>{run.status === "failed" ? "整理失败" : runState.label}</span>
            <span className="tabular-nums text-faint">整理于 {relTime(run.started_at)}</span>
          </>}
        {modelMissing && <span className="pill pill-warn">{modelError ? "模型信息加载失败" : "没有可用模型"}</span>}
        {!!proposals && pendingTotal > 0 && <CountPill active>{pendingTotal} 条待审阅</CountPill>}
      </>}
      actions={<button type="button" className="btn-outline" disabled={readOnly || starting || !!active || !runs || !model?.usable || modelError} onClick={start}>{starting && <Spinner />}立即整理</button>}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {modelError ? <p role="alert" className="flex flex-wrap items-center gap-2 text-[13px] text-danger">模型信息加载失败<button type="button" className="btn-outline h-7 px-2.5 text-[12.5px]" onClick={refreshModel}>重试</button></p>
          : !model ? <Spinner /> : <p role={model.usable ? undefined : "alert"} className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[13px] text-muted">
            {model.usable ? <><span className="text-faint">提议模型</span><span className="min-w-0 truncate text-fg">{model.label}</span></> : <span className="text-warn">没有可用的提议模型</span>}
            <a className="text-primary hover:underline" href={href("proposals", undefined, device)}>{model.usable ? "更改" : "去设置"}</a>
          </p>}
        <CompanyQueueLinks />
      </div>
      {error && !runs ? <p role="alert" className="flex flex-wrap items-center gap-3 text-[13px] text-danger">{error}<button type="button" className="btn-outline" onClick={() => void load()}>重试</button></p>
        : !runs ? <Spinner />
        : !run ? <p className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-[13px] text-muted">暂无提议记录，有新人工回复、改稿或批注时会自动整理</p>
        : <>
          <RunSummary runs={runs} run={run} onPick={(id) => setRunId(id)} open={detail} onToggle={() => setDetail((v) => !v)} />
          {run.status === "failed" && run.error && <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-[13px] text-danger">{run.error}</p>}
          {detail && <RunDetail run={run} />}
        </>}
    </FoldSection>
    <ProposalColumn collapsible title="规则与流程" category="feedback" items={feedback} loaded={!!proposals} {...common} />
    <ProposalColumn collapsible title="黄金对比例子" category="example" items={examples} loaded={!!proposals} {...common} />
  </>;
}

function RunSummary({ runs, run, onPick, open, onToggle }: { runs: ProposalRun[]; run: ProposalRun; onPick: (id: number) => void; open: boolean; onToggle: () => void }) {
  const st = RUN_STATUS[run.status] ?? { label: run.status, pill: "pill-gray" };
  const c = run.counts;
  const full = `标注 ${c.total} · 归因 ${c.attributed} · 无法归因 ${c.unattributable} · 已覆盖 ${c.covered} · 线索 ${c.clues} · 已忽略 ${c.expired} · 提议 ${c.proposals} · 数据告警 ${c.boss_alerts}`;
  const stats: [string, number][] = [["标注", c.total], ["归因", c.attributed], ["反馈", c.feedback_proposals], ["示范", c.example_proposals]];
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-line bg-sunken/50 px-3 py-2 text-[13px]">
    {runs.length > 1
      ? <Select
          variant="compact"
          aria-label="整理记录"
          menuClassName="min-w-64"
          value={String(run.id)}
          onChange={(v) => onPick(Number(v))}
          options={runs.map((r) => ({
            value: String(r.id),
            label: `#${r.id} · ${r.base_version} · ${relTime(r.started_at)}${r.trigger === "auto" ? " · 自动" : ""} · ${RUN_STATUS[r.status]?.label ?? r.status}`,
          }))}
        />
      : <span className="text-muted"><span className="font-mono tabular-nums">#{run.id}</span> · {run.base_version} · {relTime(run.started_at)}</span>}
    <span className={cx("pill", st.pill)}>{st.label}</span>
    {run.trigger === "auto" && <span className="pill pill-gray">自动</span>}
    {!ACTIVE.has(run.status) && <span className="flex flex-wrap items-center gap-x-3 gap-y-1" title={full}>
      {stats.map(([label, n]) => <span key={label} className="inline-flex items-baseline gap-1">
        <span className="text-2xs text-faint">{label}</span><span className="font-medium tabular-nums">{n}</span>
      </span>)}
    </span>}
    {run.annotation_ids.length > 0 && <button type="button" className="btn-ghost -my-1 -mr-1.5 ml-auto h-7 px-2" aria-expanded={open} onClick={onToggle}>
      归因明细<ChevronDown aria-hidden className={cx("h-3.5 w-3.5 transition-transform duration-200", open && "rotate-180")} />
    </button>}
  </div>;
}

// ---------------------------------------------------------------- 归因明细

function RunDetail({ run }: { run: ProposalRun }) {
  const client = useClient();
  const [data, setData] = useState<ProposalRunDetail>();
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);
  const load = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    let alive = true;
    setError("");
    client.proposalRun(run.id).then((d) => alive && setData(d)).catch((e) => alive && setError(errText(e)));
    return () => { alive = false; };
  }, [client, run.id, run.status, nonce]);
  if (error) return <p role="alert" className="flex flex-wrap items-center gap-3 text-[13px] text-danger">{error}<button type="button" className="btn-outline" onClick={load}>重试</button></p>;
  if (!data || data.id !== run.id) return <Spinner />;
  if (!data.items.length) return <p className="text-[13px] text-muted">本次没有处理标注。</p>;
  return <ul className="anim-in flex flex-col gap-2" aria-label={`第 ${run.id} 次整理的归因明细`}>
    {data.items.map((item) => <AttributionItem key={item.annotation_id} item={item} />)}
  </ul>;
}

function AttributionItem({ item }: { item: ProposalRunItem }) {
  const a = item.attribution;
  const attributed = a?.verdict === "attributed" && !!a.target;
  const statusLabel = item.proposal_status === "proposed" ? null : ITEM_STATUS[item.proposal_status] ?? item.proposal_status;
  const srcBadge = SOURCE_BADGE[item.source];
  return <li className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
    <div className="flex flex-wrap items-center gap-1.5">
      {attributed ? targetPill(a.target!, isDataIssue(a.target!, a.payload, a.data_source_issue)) : <span className="pill pill-gray">无法归因</span>}
      {srcBadge && <span className={cx("pill", srcBadge.pill)}>{srcBadge.label}</span>}
      {(item.tool_trace_count ?? 0) > 0 && <span className="pill pill-gray">工具 {item.tool_trace_count}</span>}
      {(item.tool_feedback_count ?? 0) > 0 && <span className="pill pill-warn">工具标错 {item.tool_feedback_count}</span>}
      {statusLabel && (attributed || statusLabel !== "无法归因") && <span className="pill pill-gray">{statusLabel}</span>}
      {a?.confidence != null && <span className="text-2xs tabular-nums text-faint">置信 {a.confidence.toFixed(2)}</span>}
      {!attributed && a?.reason_code && <span className="text-2xs text-faint">{REASON[a.reason_code] ?? a.reason_code}</span>}
      {a?.gate_failed && <span className="pill pill-red" title={a.gate_note ?? undefined}>门禁 {a.gate_failed}</span>}
      {a?.data_source_issue && <span className="pill pill-warn">G8 数据源异常</span>}
      {a?.sensitive && <span className="pill pill-red">敏感</span>}
      <span className="ml-auto font-mono text-2xs tabular-nums text-faint">#{item.annotation_id}</span>
    </div>
    <dl className="grid grid-cols-[3rem_1fr] gap-x-2 gap-y-1 text-[13px]">
      <dt className="text-2xs leading-5 text-faint">原回复</dt><dd className="whitespace-pre-wrap break-words text-muted">{showText(item.rejected)}</dd>
      {item.chosen && <><dt className="text-2xs leading-5 text-faint">改写</dt><dd className="whitespace-pre-wrap break-words">{showText(item.chosen)}</dd></>}
      {item.comment && <><dt className="text-2xs leading-5 text-faint">批注</dt><dd className="break-words">{item.comment}</dd></>}
    </dl>
    {a?.observed_error && <p className="text-[13px]">{a.observed_error}</p>}
    {!!a?.more?.length && <ul className="flex flex-col gap-1" aria-label="同一标注的其他归因">
      {a.more.map((m, i) => <li key={i} className="flex min-w-0 items-center gap-1.5 text-[13px]">
        {m.target && targetPill(m.target, isDataIssue(m.target, m.payload))}<span className="min-w-0 truncate">{m.observed_error}</span>
      </li>)}
    </ul>}
    {!!a?.evidence.length && <ul className="flex flex-wrap gap-1.5" aria-label="证据">
      {a.evidence.map((ev, i) => <li key={i} className="inline-flex max-w-full items-center gap-1 rounded bg-hover px-1.5 py-0.5 text-2xs">
        <span className="shrink-0 text-faint">{EVIDENCE_FROM[ev.from] ?? ev.from}</span><q className="truncate text-fg">{ev.quote}</q>
      </li>)}
    </ul>}
    {a?.gate_note && !a.gate_failed && <p className="text-2xs text-faint">{a.gate_note}</p>}
  </li>;
}

// ---------------------------------------------------------------- 审阅栏目

const ORDER: Record<ProposalStatus, number> = { open: 0, accepted: 1, stale: 2, reverted: 3, rejected: 4 };
const byNewest = (a: Proposal, b: Proposal) => b.id - a.id;

type ColumnProps = {
  headingLevel?: 2 | 3 | 4; pendingOnly?: boolean; truncated?: boolean;
  /** 员工「学习与提议」页：标题行可折叠，有待审阅时默认展开 */
  collapsible?: boolean;
  title: string; category: ProposalCategory; items: Proposal[]; loaded: boolean; activeVersion: string;
  reload: () => Promise<unknown>; onUpdate: (p: Proposal) => void; onTextChanged: () => void;
};

export function ProposalColumn({ headingLevel = 2, pendingOnly, truncated, collapsible, title, items, loaded, activeVersion, reload, onUpdate, onTextChanged }: ColumnProps) {
  const conn = useDeviceConn();
  const client = useClient();
  const readOnly = useReadOnly();
  const [bulk, setBulk] = useState(false);
  const id = useId();
  const Heading = (`h${headingLevel}` as const);
  const [limit,setLimit] = useState(20);
  const pending = items.filter((p) => p.status === "open").sort(byNewest);
  const reviewGroups = new Map<string, Proposal[]>();
  for (const item of pending) {
    const scene = item.target === "playbook_rule" && item.payload.scene;
    const key = scene ? JSON.stringify([item.persona_id, item.persona_version, scene]) : String(item.id);
    if (!reviewGroups.has(key)) reviewGroups.set(key, []);
    reviewGroups.get(key)!.push(item);
  }
  const accepted = items.filter((p) => p.status === "accepted").sort(byNewest);
  const closed = items.filter((p) => p.status !== "open" && p.status !== "accepted")
    .sort((a, b) => ORDER[a.status] - ORDER[b.status] || byNewest(a, b));
  const mixed = pending.some(p => p.persona_version !== activeVersion);
  const eligible = bulkReviewItems(pending, activeVersion);
  const open = eligible.length;
  const rowProps = { reload, onUpdate, onTextChanged };

  const acceptAll = async () => {
    setBulk(true);
    // 服务端批量接口没有版本条件，且可能包含当前页未显示的待审项。
    let accepted = 0;
    const failures: string[] = [];
    const identity = conn?.identityKey, generation = conn?.generation;
    for (const p of eligible) {
      if (!conn?.canOperate || conn.identityKey !== identity || conn.generation !== generation) {
        failures.push("设备连接已更改"); break;
      }
      try { onUpdate(await client.acceptProposal(p.id)); accepted++; }
      catch (e) { failures.push(errText(e)); }
    }
    const skipped = pending.length - eligible.length;
    const parts = [`已接受 ${accepted} 条`, skipped && `跳过 ${skipped} 条`, failures.length && `${failures.length} 条失败：${failures[0]}`];
    toast(parts.filter(Boolean).join("，"), failures.length ? "error" : "ok");
    if (accepted) onTextChanged();
    setBulk(false);
    void reload();
  };

  const bulkButton = <button type="button" className="btn-outline" disabled={readOnly || truncated || !open || bulk} onClick={acceptAll}>
    {bulk && <Spinner />}{mixed ? "接受线上版" : "一键全部接受"}{open > 0 && <span className="tabular-nums text-faint">{open}</span>}
  </button>;
  const empty = (text: string) => <p className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-[13px] text-muted">{text}</p>;
  const settledCount = accepted.length + closed.length;
  const body = !loaded ? <Spinner />
    : !items.length ? empty("暂无提议")
    : <>
      {pending.length ? <ul className="flex flex-col gap-3">
        {Array.from(reviewGroups.entries()).slice(0, limit).map(([key, group]) => {
          const first = group[0];
          if (first.target !== "playbook_rule" || !first.payload.scene)
            return <ProposalCard key={key} activeVersion={activeVersion} p={first} {...rowProps} />;
          return <li key={key}>
            <h3 className="mb-2 font-medium">{String(first.payload.scene)}</h3>
            <ul className="flex flex-col gap-2">{group.map(p =>
              <ProposalCard key={p.id} activeVersion={activeVersion} p={p} {...rowProps} />)}</ul>
          </li>;
        })}
      </ul> : empty("没有待审阅的提议")}
      {reviewGroups.size > limit && <MoreRows more={() => setLimit(limit + 20)} />}
      {!pendingOnly && settledCount > 0 && <div className="flex flex-col gap-0.5">
        <SettledGroup label="已接受" items={accepted} {...rowProps} />
        <SettledGroup label="已撤回、忽略或过期" items={closed} {...rowProps} />
      </div>}
    </>;

  const fold = useFold(loaded ? pending.length > 0 : undefined);
  if (collapsible) return <FoldSection fold={fold} title={title} level={headingLevel === 4 ? 3 : headingLevel}
    summary={!loaded ? <span className="text-faint">加载中…</span> : <>
      <CountPill active={pending.length > 0}>{pending.length ? `${pending.length} 条待审阅` : "无待审阅"}</CountPill>
      {accepted.length > 0 && <span className="tabular-nums text-faint">已接受 {accepted.length}</span>}
    </>}
    actions={pending.length > 0 ? bulkButton : undefined}>
    {body}
  </FoldSection>;

  return <section aria-labelledby={id}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Heading id={id}>{title}</Heading>
      {bulkButton}
    </div>
    {body}
  </section>;
}

type Action = "accept" | "reject" | "revert";
const DONE: Record<Action, string> = { accept: "已接受", reject: "已忽略", revert: "已撤回" };

type RowProps = { reload: () => Promise<unknown>; onUpdate: (p: Proposal) => void; onTextChanged: () => void };

function useProposalAction(p: Proposal, { reload, onUpdate, onTextChanged }: RowProps) {
  const client = useClient();
  const readOnly = useReadOnly();
  const [busy, setBusy] = useState<Action | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const act = async (kind: Action) => {
    setBusy(kind);
    try {
      const next = kind === "accept" ? await client.acceptProposal(p.id) : kind === "reject" ? await client.rejectProposal(p.id) : await client.revertProposal(p.id);
      onUpdate(next);
      if (kind !== "reject") onTextChanged();
      toast(kind === "accept" && next.applied_ref ? `已接受，写入 ${next.applied_ref}` : DONE[kind], "ok");
    } catch (e) {
      toast(errText(e), "error");
      if (e instanceof ApiError && (e.status === 409 || e.status === 404)) void reload();
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  return { busy, act, readOnly };
}

/** 已处理提议的折叠分组：默认收起成一行，展开后逐条列出。 */
export function SettledGroup({ label, items, ...rowProps }: { label: string; items: Proposal[] } & RowProps) {
  const [open, setOpen] = useState(false);
  const [limit,setLimit] = useState(20);
  if (!items.length) return null;
  return <div>
    <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
      className="-mx-2 flex min-h-8 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-muted transition-colors duration-100 hover:bg-hover hover:text-fg">
      <ChevronRight aria-hidden className={cx("h-3.5 w-3.5 transition-transform duration-200", open && "rotate-90")} />
      {label}<span className="tabular-nums text-faint">{items.length}</span>
    </button>
    {open && <ul className="anim-in mt-1 divide-y divide-line overflow-hidden rounded-lg border border-line">
      {items.slice(0,limit).map((p) => <SettledRow key={p.id} p={p} {...rowProps} />)}
    </ul>}
    {open && items.length > limit && <MoreRows more={() => setLimit(limit+20)} />}
  </div>;
}

/** 已处理提议的一行：标题与时间一眼扫过，点开看改动；已接受的可直接撤回。 */
function SettledRow({ p, ...rowProps }: { p: Proposal } & RowProps) {
  const [open, setOpen] = useState(false);
  const { busy, act, readOnly } = useProposalAction(p, rowProps);
  const st = PROPOSAL_STATUS[p.status] ?? { label: p.status, pill: "pill-gray" };
  const when = p.status === "reverted" ? p.reverted_at : p.decided_at ?? p.created_at;
  const note = p.status === "reverted" ? p.revert_note : p.decision_note;
  return <li className={cx(p.status !== "accepted" && "text-muted")}>
    <div className="flex items-center gap-2 px-3 py-2 transition-colors duration-100 hover:bg-hover/50">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
        <ChevronRight aria-hidden className={cx("h-3.5 w-3.5 shrink-0 text-faint transition-transform duration-200", open && "rotate-90")} />
        {p.scope !== "company" ? targetPill(p.target, isDataIssue(p.target, p.payload)) : p.target === "skill_sop" && <span className="pill pill-gray">{skillAction(p)}</span>}
        {p.status !== "accepted" && <span className={cx("pill", st.pill)}>{st.label}</span>}
        <span className="min-w-0 truncate text-[13px]">{p.title}</span>
        {when && <span className="ml-auto shrink-0 text-2xs tabular-nums text-faint">{relTime(when)}</span>}
      </button>
      {p.status === "accepted" && <button type="button" className="btn-outline h-7 shrink-0 px-3 text-[12.5px]" disabled={readOnly || !!busy} onClick={() => act("revert")}>
        {busy === "revert" && <Spinner />}撤回<span className="sr-only">：{p.title}</span>
      </button>}
    </div>
    {open && <div className="anim-in flex flex-col gap-2.5 px-3 pb-3 pl-8">
      {p.rationale && <p className="text-[13px] text-muted">{p.rationale}</p>}
      {p.category === "example" ? <ExampleView p={p} /> : <Diff before={p.before_text} after={p.after_text} labels={diffLabels(p)} />}
      <p className="text-2xs text-muted">
        {p.status === "accepted" ? (p.applied_ref === "manual" ? "已转人工处理" : <>已写入 <code className="font-mono">{p.applied_ref}</code></>)
          : p.status === "stale" ? "目标内容已变化，提议过期" : st.label}
        {note && <> · {note}</>}
      </p>
    </div>}
  </li>;
}

function ProposalCard({ p, activeVersion, ...rowProps }: { p: Proposal; activeVersion?: string } & RowProps) {
  const { busy, act, readOnly } = useProposalAction(p, rowProps);
  const st = PROPOSAL_STATUS[p.status] ?? { label: p.status, pill: "pill-gray" };
  const dataIssue = isDataIssue(p.target, p.payload);
  const faded = p.status === "reverted" || p.status === "rejected" || p.status === "stale";

  return <li data-proposal={p.id} className={cx("flex flex-col gap-3 rounded-xl border border-line bg-panel p-4 shadow-[0_1px_2px_rgb(0_0_0/0.03)] transition-colors duration-150 hover:border-input-line", faded && "text-muted")}>
    <div className="flex flex-wrap items-center gap-1.5">
      {targetPill(p.target, dataIssue)}
      {activeVersion && p.status === "open" && p.persona_version !== activeVersion && <span className="pill pill-warn">写入 {p.persona_version} · 非线上</span>}
      {p.sensitive && <span className="pill pill-red" title="涉及金额，需逐条确认">敏感</span>}
      {!!p.payload?.previously_rejected && <span className="pill pill-warn" title="之前被拒绝或撤回过，又有新客户出现同样的情况">曾被拒绝</span>}
      <span className={cx("pill", st.pill)}>{st.label}</span>
      {p.target_ref && <span className="min-w-0 truncate font-mono text-2xs text-faint" title={p.target_ref}>{p.target_ref}</span>}
      <span className="ml-auto shrink-0 text-2xs tabular-nums text-faint">{relTime(p.created_at)}</span>
    </div>
    <div>
      <p className="font-medium leading-6">{p.target === "playbook_rule" && p.payload.condition ? "条件：" + String(p.payload.condition) : p.title}</p>
      {p.rationale && <p className="mt-0.5 text-[13px] leading-5 text-muted">{p.rationale}</p>}
    </div>
    {p.category === "example" ? <ExampleView p={p} /> : p.target === "playbook_rule" ?
      <div><b>{p.payload.operation === "retire" ? "废弃依据" : "怎么做"}</b>
        <Diff before={String((p.payload.prev_rule as {action?: string} | undefined)?.action ?? p.before_text ?? "")} after={String(p.payload.action ?? p.after_text ?? "")} />
        {!!p.payload.reply && <div className="mt-2 rounded-md bg-hover p-3 text-[13px]">
          <p className="text-muted">前文摘要　{String(p.payload.context_summary)}</p>
          <p className="whitespace-pre-wrap">真人回复　{String(p.payload.reply)}</p>
        </div>}</div>
      : <Diff before={p.before_text} after={p.after_text} />}
    {!!p.evidence?.length && <EvidenceToggle p={p} />}
    <div className="flex flex-wrap items-center gap-2">
      {p.status === "open" && <>
        <button type="button" className="btn-primary h-7 px-3 text-[13px]" disabled={readOnly || !!busy} onClick={() => act("accept")}>{busy === "accept" && <Spinner />}接受<span className="sr-only">：{p.title}</span></button>
        <button type="button" className="btn-ghost h-7 px-3 text-[13px]" disabled={readOnly || !!busy} onClick={() => act("reject")}>{busy === "reject" && <Spinner />}忽略<span className="sr-only">：{p.title}</span></button>
      </>}
      {p.status === "accepted" && <>
        <span className="min-w-0 text-2xs text-muted">
          {p.applied_ref === "manual" ? "已转人工处理" : <>已写入 <code className="font-mono">{p.applied_ref}</code></>}
          {p.decided_at && <> · {relTime(p.decided_at)}</>}
        </span>
        <button type="button" className="btn-outline ml-auto h-7 px-3 text-[13px]" disabled={readOnly || !!busy} onClick={() => act("revert")}>{busy === "revert" && <Spinner />}撤回<span className="sr-only">：{p.title}</span></button>
      </>}
      {p.status === "reverted" && <span className="text-2xs text-muted">已撤回{p.reverted_at && <> · {relTime(p.reverted_at)}</>}{p.revert_note && <> · {p.revert_note}</>}</span>}
      {p.status === "rejected" && <span className="text-2xs text-muted">已忽略{p.decided_at && <> · {relTime(p.decided_at)}</>}{p.decision_note && <> · {p.decision_note}</>}</span>}
      {p.status === "stale" && <span className="text-2xs text-warn">目标内容已变化，提议过期</span>}
    </div>
  </li>;
}

function Diff({ before, after, labels }: { before: string | null; after: string | null; labels?: [string, string] }) {
  if (!before && !after) return null;
  return <div className="overflow-hidden rounded-md border border-line text-[13px]">
    {before && <DiffLine kind="del" label={labels?.[0]}>{showText(before)}</DiffLine>}
    {after && <DiffLine kind="add" label={labels?.[1]}>{showText(after)}</DiffLine>}
  </div>;
}

function DiffLine({ kind, label, children }: { kind: "del" | "add"; label?: string; children: ReactNode }) {
  const del = kind === "del";
  return <div className={cx("flex gap-2 px-3 py-2", del ? "bg-danger-soft/60" : "bg-ok-soft/70", !del && "border-t border-line first:border-t-0")}>
    <span aria-hidden className={cx("select-none font-mono", del ? "text-danger" : "text-ok")}>{del ? "−" : "+"}</span>
    <div className="min-w-0 flex-1">
      <span className={cx(label ? "mb-0.5 block text-2xs text-muted" : "sr-only")}>{label ?? (del ? "删除" : "新增")}</span>
      <p className="whitespace-pre-wrap break-words">{children}</p>
    </div>
  </div>;
}

type ExampleFact = { subject?: string; predicate?: string; value?: string; qualifier?: string | null };
type ExamplePayload = {
  source?: string;
  comparison_source?: string;
  messages?: { role: string; content: string }[];
  reference_facts?: ExampleFact[];
};

function ExampleView({ p }: { p: Proposal }) {
  const situation = typeof p.payload.situation === "string" ? p.payload.situation : "";
  const action = typeof p.payload.action === "string" ? p.payload.action : "";
  const example = p.payload.example as ExamplePayload | undefined;
  const factsRaw = Array.isArray(p.payload.reference_facts) ? (p.payload.reference_facts as ExampleFact[]) : (example?.reference_facts ?? []);
  const facts = factsRaw
    .map((f) => [f.subject, f.predicate, f.value].filter(Boolean).join("：") + (f.qualifier ? `（${f.qualifier}）` : ""))
    .filter(Boolean);
  const question = [...(example?.messages ?? [])].reverse().find((m) => m.role === "user")?.content;
  const compSrc = typeof p.payload.comparison_source === "string" ? p.payload.comparison_source : (example?.comparison_source ?? "");
  const labels: [string, string] = compSrc === "synthetic_on_policy"
    ? ["普通 AI 写法", "员工原话"]
    : compSrc === "real_draft"
      ? ["原 AI 草稿", "员工改写"]
      : ["原回复", example?.source === "human" ? "人工回复" : "优质改写"];
  return <>
    {question && <p className="text-[13px] text-muted">客户：{showText(question)}</p>}
    {(action || (situation && situation !== action)) && <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
      {action && <span className="pill pill-gray">动作 · {action}</span>}
      {situation && situation !== action && <span className="pill pill-gray">意图 · {situation}</span>}
    </div>}
    {facts.length > 0 && <ul className="flex flex-wrap gap-1 text-2xs text-muted" aria-label="参考事实">
      {facts.map((text, i) => <li key={i} className="rounded bg-hover px-1.5 py-0.5">{text}</li>)}
    </ul>}
    <Diff before={p.before_text} after={p.after_text} labels={labels} />
  </>;
}

// ---------------------------------------------------------------- 证据

type Quote = { key: string; quote: string; contact_id: string; persona_id: string; at?: number; turn?: string };

function dedupeQuotes(list: Quote[]): Quote[] {
  const seen = new Set<string>();
  return list.filter((q) => {
    const key = `${q.contact_id}\0${q.quote.trim()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 证据抽屉：company 提议首次展开时拉取完整证据，失败或为空时回退到提议自带的引用。 */
function EvidenceToggle({ p, lazy }: { p: Proposal; lazy?: boolean }) {
  const { agents } = useDeviceAgents();
  const device = useDeviceKey();
  const conversations = useMergedConvs().convs;
  const client = useClient();
  const conn = useDeviceConn();
  const [open, setOpen] = useState(false);
  const [records, setRecords] = useState<ProposalEvidenceRecord[] | null>();
  const fallback = dedupeQuotes((p.evidence ?? []).map((e, i) => ({ key: `e${i}`, quote: e.quote, contact_id: e.contact_id, persona_id: e.persona_id, at: e.observed_at })));
  const fetched = dedupeQuotes((records ?? []).flatMap((r) => r.quotes.map((q, i) => ({
    key: `${r.observation_id}:${i}`, quote: q.quote, contact_id: r.contact_id, persona_id: r.persona_id, at: q.observed_at ?? r.observed_at, turn: q.turn,
  }))));
  const quotes = fetched.length ? fetched : fallback;
  const loading = lazy && open && records === undefined;
  useEffect(() => {
    if (!lazy || !open || records !== undefined) return;
    let alive = true;
    const gen = conn?.generation;
    client.proposalEvidence(p.id)
      .then((r) => { if (alive && gen === conn?.generation) setRecords(r); })
      .catch(() => { if (alive && gen === conn?.generation) setRecords(null); });
    return () => { alive = false; };
  }, [lazy, open, records, client, conn, p.id]);
  const count = fetched.length || fallback.length;
  return <div>
    <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
      className="-mx-2 flex min-h-7 items-center gap-1 rounded-md px-2 text-2xs text-muted hover:bg-hover hover:text-fg">
      <ChevronRight aria-hidden className={cx("h-3 w-3 transition-transform", open && "rotate-90")} />
      证据{count > 0 && <span className="tabular-nums text-faint">{count}</span>}
    </button>
    {open && (loading ? <Spinner />
      : !quotes.length ? <p className="pl-4 text-2xs text-faint">没有证据记录</p>
      : <ul className="mt-1 flex flex-col gap-1.5 border-l-2 border-line pl-3" aria-label={`证据：${p.title}`}>
        {quotes.map((q) => <li key={q.key} className="text-[13px]">
          <q className="whitespace-pre-wrap break-words">{showText(q.quote)}</q>
          <span className="ml-2 inline-flex flex-wrap items-center gap-1 align-middle">
            {q.contact_id && (conversations?.some(c => c.device === device && c.contact_id === q.contact_id) ? <a className="text-primary" href={href("inbox",q.contact_id,device)}>{q.contact_id}</a> : <span className="font-mono text-2xs text-faint" title="客户">{q.contact_id}</span>)}
            {q.persona_id && <span className="pill pill-gray">{resolveHistoryAgent(agents ?? [], q.persona_id)?.name ?? q.persona_id}</span>}
            {q.at && <span className="text-2xs text-faint">{relTime(q.at)}</span>}
          </span>
        </li>)}
      </ul>)}
  </div>;
}

// ---------------------------------------------------------------- 公司级待审：知识库口径 / 技能 SOP

export type CompanyTarget = "wiki_fact" | "skill_sop";
const COMPANY_LIMIT: Record<CompanyTarget, number> = { wiki_fact: 200, skill_sop: 100 };
const hasFlag = (p: Proposal, f: string) => !!p.flags?.includes(f);
const isConflict = (p: Proposal) => p.target === "wiki_fact" && (p.payload?.action === "conflict" || hasFlag(p, "conflict"));
const isCommitment = (p: Proposal) => p.payload?.action === "commitment" || hasFlag(p, "commitment");
/** 与后端一键接受的跳过规则一致：需逐条人工确认 */
const needsManual = (p: Proposal) => isConflict(p) || isCommitment(p) || hasFlag(p, "single_source") || !!p.payload?.data_source_issue
  || (p.target === "wiki_fact" && !p.payload?.action && !(p.payload?.wiki_path && p.before_text && p.after_text));
export function bulkReviewItems(pending: Proposal[], activeVersion: string) {
  return pending.filter(p => p.status === "open" && p.persona_version === activeVersion && !p.sensitive && !needsManual(p))
    .sort((a, b) => a.id - b.id);
}
const str = (v: unknown) => (typeof v === "string" ? v : "");
const skillAction = (p: Proposal) => (p.payload?.action === "create" ? "新建" : "更新");
const diffLabels = (p: Proposal): [string, string] | undefined =>
  isConflict(p) ? [str(p.payload?.stale_quote) ? "Wiki 原文" : "此前说法", "聊天说法"] : undefined;
const openCount = (items?: Proposal[]) => items?.filter((p) => p.status === "open").length ?? 0;

/** 公司级提议列表：按设备连接代次丢弃过期响应，收到提议 / 告警事件或重连后刷新。 */
function usePendingList(target?: CompanyTarget, openOnly = false) {
  const conn = useDeviceConn();
  const client = useClient();
  const [items, setItems] = useState<Proposal[]>();
  const [error, setError] = useState("");
  const [truncated,setTruncated] = useState(false);
  const seq = useRef(0), inflight = useRef(0);
  const load = useCallback(() => {
    const ticket = ++seq.current;
    const gen = conn?.generation;
    const live = () => ticket === seq.current && gen === conn?.generation;
    const scope = target ? "company" : "persona";
    inflight.current++;
    return Promise.all([client.proposalProposals({scope,target,status:"open",limit:500}),
      target && !openOnly ? client.proposalProposals({scope,target,limit:COMPANY_LIMIT[target]}) : Promise.resolve([])])
      .then(([open,recent]) => {
        if (!live()) return;
        const merged = new Map(open.map(p => [p.id,p]));
        for (const p of recent) if (p.status !== "open" || !merged.has(p.id)) merged.set(p.id,p);
        setItems([...merged.values()]); setTruncated(open.length >= 500); setError("");
      })
      .catch((e) => { if (live()) setError(errText(e)); })
      .finally(() => { inflight.current = Math.max(0, inflight.current - 1); });
  }, [conn, conn?.identityKey, conn?.generation, client, target, openOnly]);
  useEffect(() => { setItems(undefined); setError(""); setTruncated(false); return () => {seq.current++;}; }, [load]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!conn) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => void load(), 150); };
    const offEvent = conn.events.onEvent((e) => { if (e.type === "proposal" || e.type === "boss_alert") schedule(); });
    const offReconnect = conn.events.onReconnect(schedule);
    return () => { clearTimeout(timer); offEvent(); offReconnect(); };
  }, [conn, load]);
  const update = useCallback((p: Proposal) => {
    const superseded = inflight.current > 0;
    seq.current++;
    setItems(ps => ps?.map(x => x.id === p.id ? p : x));
    if (superseded) void load();
  }, [load]);
  return { items, truncated, error, load, update, open: openCount(items) };
}
export const useCompanyProposals = (target: CompanyTarget, openOnly = false) => usePendingList(target,openOnly);
export const useStylePending = () => usePendingList();
export type CompanyProposals = ReturnType<typeof useCompanyProposals>;

/** 员工页顶部：同设备上公司级待审队列的入口 */
function CompanyQueueLinks() {
  const device = useDeviceKey();
  const wiki = useCompanyProposals("wiki_fact", true);
  const sop = useCompanyProposals("skill_sop", true);
  if (!wiki.open && !sop.open) return null;
  return <nav aria-label="公司级待审" className="flex flex-wrap items-center gap-2 text-[13px]">
    {wiki.open > 0 && <a className="user-chip pl-2.5" href={href("wiki", "pending", device)}>待审口径<span className="tabular-nums text-faint">{wiki.open}</span></a>}
    {sop.open > 0 && <a className="user-chip pl-2.5" href={href("skills", "pending", device)}>待审 SOP<span className="tabular-nums text-faint">{sop.open}</span></a>}
  </nav>;
}

const QUEUE_TITLE: Record<CompanyTarget, string> = { wiki_fact: "待审口径", skill_sop: "待审 SOP" };

/** 知识库 / 技能侧栏顶部的待审入口 */
export function QueueEntry({ target, open, active }: { target: CompanyTarget; open: number; active: boolean }) {
  const device = useDeviceKey();
  return <a href={href(target === "wiki_fact" ? "wiki" : "skills", "pending", device)} aria-current={active ? "page" : undefined}
    className={cx("mt-2 flex min-h-8 items-center gap-2 rounded-md px-2.5 text-[13px] transition-colors", active ? "bg-select font-medium" : "hover:bg-hover")}>
    <ListChecks aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted" />
    <span className="min-w-0 flex-1 truncate">{QUEUE_TITLE[target]}</span>
    {open > 0 && <span className="pill pill-blue tabular-nums">{open}<span className="sr-only"> 条待审</span></span>}
  </a>;
}

type QueueProps = { target: CompanyTarget; data: CompanyProposals; onApplied: () => void };
function MoreRows({more}: {more: () => void}) {
  return <button className="btn-ghost" onClick={more}>再显示 20 条</button>;
}
function useCompanyBulk(data: CompanyProposals, onApplied: () => void) {
  const conn = useDeviceConn();
  const client = useClient();
  const readOnly = useReadOnly();
  const [bulk, setBulk] = useState(false);
  const { items, load, update } = data;
  const pending = (items ?? []).filter((p) => p.status === "open").sort(byNewest);
  const auto = pending.filter((p) => !needsManual(p) && !p.sensitive);


  // 后端一键接受不区分 wiki_fact / skill_sop，这里只逐条接受本队列可自动接受的提议，避免顺带写入另一类
  const acceptAll = async () => {
    setBulk(true);
    let ok = 0;
    const failed: string[] = [];
    const identity = conn?.identityKey, generation = conn?.generation;
    for (const p of auto) {
      if (!conn?.canOperate || conn.identityKey !== identity || conn.generation !== generation) {
        failed.push("设备连接已更改"); break;
      }
      try { update(await client.acceptProposal(p.id)); ok++; }
      catch (e) { failed.push(errText(e)); }
    }
    const manual = pending.filter(needsManual).length;
    const sensitive = pending.filter((p) => !needsManual(p) && p.sensitive).length;
    const parts = [
      ok && `已接受 ${ok} 条`,
      sensitive && `跳过 ${sensitive} 条敏感项`,
      manual && `${manual} 条需逐条确认`,
      failed.length && `${failed.length} 条失败：${failed[0]}`,
    ].filter(Boolean);
    toast(parts.join("；") || "没有可接受的提议", failed.length ? "error" : ok ? "ok" : "info");
    if (ok) onApplied();
    setBulk(false);
    void load();
  };

  return {readOnly,bulk,auto,acceptAll};
}
function BulkButton({target,data,onApplied}: QueueProps) {
  const {readOnly,bulk,auto,acceptAll} = useCompanyBulk(data,onApplied);
  return <>{target === "wiki_fact" && <button type="button" className="btn-outline" disabled={data.truncated || !!data.error || readOnly || bulk || !auto.length} onClick={acceptAll}>
        {bulk && <Spinner />}一键全部接受{auto.length > 0 && <span className="tabular-nums text-faint">{auto.length}</span>}
      </button>}</>;
}
export function CompanyQueue({ target, data, onApplied, onBack }: { target: CompanyTarget; data: CompanyProposals; onApplied: () => void; onBack?: () => void }) {
  return <div className="flex h-full min-h-0 flex-col bg-panel">
    <header className="editor-bar app-drag titlebar-end">
      {onBack && <button type="button" onClick={onBack} className="icon-btn" aria-label="返回"><ArrowLeft className="h-4 w-4" /></button>}
      <h1 className="min-w-0 flex-1 truncate">{QUEUE_TITLE[target]}{data.open > 0 && <span className="ml-2 text-[13px] font-normal tabular-nums text-muted">{data.open}</span>}</h1>
      <BulkButton target={target} data={data} onApplied={onApplied} />
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto"><div className="page-content settings-form"><CompanyQueueBody target={target} data={data} onApplied={onApplied} /></div></div>
  </div>;
}
function CompanyQueueBody({target,data,onApplied}: QueueProps) {
  const id = useId();
  const [limit,setLimit] = useState(20), [urgentLimit,setUrgentLimit] = useState(20);
  const {items,error,load,update} = data;
  const rowProps = {reload:load,onUpdate:update,onTextChanged:onApplied};
  const pending = (items ?? []).filter(p => p.status === "open").sort(byNewest);
  const urgent = pending.filter((p) => isConflict(p) || isCommitment(p)).sort((a, b) => Number(isCommitment(a)) - Number(isCommitment(b)) || byNewest(a, b));
  const rest = pending.filter((p) => !urgent.includes(p));
  const accepted = (items ?? []).filter((p) => p.status === "accepted").sort(byNewest);
  const closed = (items ?? []).filter((p) => p.status !== "open" && p.status !== "accepted").sort((a, b) => ORDER[a.status] - ORDER[b.status] || byNewest(a, b));
  return <>{data.truncated && <p>仅加载最近 500 条</p>}
        {error ? <p role="alert" className="flex flex-wrap items-center gap-3 text-[13px] text-danger">{error}<button type="button" className="btn-outline" onClick={() => void load()}>重试</button></p>
          : !items ? <Spinner />
          : <>
            {urgent.length > 0 && <section aria-labelledby={id+"-urgent"}>
              <h2 id={id+"-urgent"}>冲突与个人承诺</h2>
              <ul className="flex flex-col gap-3">{urgent.slice(0,urgentLimit).map((p) => <CompanyCard key={p.id} p={p} {...rowProps} />)}</ul>
              {urgent.length > urgentLimit && <MoreRows more={() => setUrgentLimit(urgentLimit+20)} />}
            </section>}
            <section aria-label={QUEUE_TITLE[target]}>
              {urgent.length > 0 && <h2 id={id+"-open"}>{target === "wiki_fact" ? "口径更新" : "流程更新"}</h2>}
              {rest.length ? <ul className="flex flex-col gap-3" aria-labelledby={urgent.length ? id+"-open" : undefined} aria-label={urgent.length ? undefined : QUEUE_TITLE[target]}>
                {rest.slice(0,limit).map((p) => <CompanyCard key={p.id} p={p} {...rowProps} />)}
              </ul> : !urgent.length && <p className="text-[13px] text-muted">没有待审阅的提议</p>}
              {rest.length > limit && <MoreRows more={() => setLimit(limit+20)} />}
              <SettledGroup label="已接受" items={accepted} {...rowProps} />
              <SettledGroup label="已处理" items={closed} {...rowProps} />
            </section>
          </>}
  </>;
}


type Busy = "accept" | "reject" | ConflictChoice;

function CompanyCard({ p, reload, onUpdate, onTextChanged: onApplied }: { p: Proposal } & RowProps) {
  const { agents } = useDeviceAgents();
  const device = useDeviceKey();
  const client = useClient();
  const readOnly = useReadOnly();
  const [busy, setBusy] = useState<Busy | null>(null);
  const [mode, setMode] = useState<"edit" | "scoped" | null>(null);
  const initial = { title: p.title, after_text: p.after_text ?? "", scope_note: str(p.payload?.scope_note) };
  const [form, setForm] = useState(initial);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const wiki = p.target === "wiki_fact";
  const conflict = isConflict(p);
  const dataIssue = isDataIssue(p.target, p.payload);
  const tools = Array.isArray(p.payload?.tools) ? (p.payload.tools as unknown[]).map(String) : [];
  const skillId = str(p.payload?.skill_id);
  const targetId = wiki ? str(p.payload?.wiki_path) || p.target_ref?.match(/^wiki\/(.+)$/)?.[1]
    : skillId || p.target_ref?.match(/^skills\/([^/]+)\/SKILL\.md$/)?.[1];
  const creating = p.payload?.action === "create" || p.payload?.action === "create_doc";
  const edits = () => Object.fromEntries((Object.keys(initial) as (keyof typeof initial)[])
    .filter((k) => form[k].trim() !== initial[k].trim()).map((k) => [k, form[k].trim()]));

  const run = async (kind: Busy, call: () => Promise<Proposal>, done: string) => {
    setBusy(kind);
    try {
      const next = await call();
      onUpdate(next);
      if (next.status === "accepted") onApplied();
      toast(next.applied_ref === "manual" ? "已转人工处理" : next.status === "accepted" && next.applied_ref ? `${done}，写入 ${next.applied_ref}` : done, "ok");
      if (mounted.current) setMode(null);
    } catch (e) {
      toast(errText(e), "error");
      if (e instanceof ApiError && (e.status === 409 || e.status === 404)) void reload();
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  const accept = () => {
    const ed = mode === "edit" ? edits() : {};
    return run("accept", () => client.acceptProposal(p.id, Object.keys(ed).length ? { edits: ed } : undefined), "已接受");
  };
  const resolve = (choice: ConflictChoice) => {
    const ed = choice === "scoped" ? { ...edits(), scope_note: form.scope_note.trim() } : {};
    return run(choice, () => client.resolveConflictProposal(p.id, { choice, ...(Object.keys(ed).length ? { edits: ed } : {}) }), choice === "wiki" ? "已保留 Wiki" : "已接受");
  };
  const off = readOnly || !!busy;
  const field = (k: keyof typeof initial, label: string, multi?: boolean, required?: boolean) => <label className="flex flex-col gap-1 text-2xs text-muted">
    {label}
    {multi
      ? <textarea className="input min-h-20 resize-y py-1.5 text-[13px] text-fg" value={form[k]} required={required} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))} />
      : <input className="input text-[13px] text-fg" value={form[k]} required={required} autoFocus={required} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))} />}
  </label>;

  return <li data-proposal={p.id} className="flex flex-col gap-2.5 rounded-lg border border-line p-3.5">
    <div className="flex flex-wrap items-center gap-1.5">
      {wiki ? <>
        {conflict && <span className="pill pill-red">冲突</span>}
        {isCommitment(p) && <span className="pill pill-warn">个人承诺</span>}
        {dataIssue && <span className="pill pill-warn">数据源异常</span>}
      </> : <span className="pill pill-blue">{skillAction(p)}</span>}
      {p.sensitive && <span className="pill pill-red" title="涉及金额，需逐条确认">敏感</span>}
      {hasFlag(p, "single_source") && <span className="pill pill-gray" title="仅一位客户的对话证据">单一来源</span>}
      {hasFlag(p, "historical") && <span className="pill pill-gray" title="证据均早于 60 天">历史</span>}
      {!!p.payload?.previously_rejected && <span className="pill pill-warn" title="之前被拒绝或撤回过，又有新客户出现同样的情况">曾被拒绝</span>}
      {(p.source_persona_ids ?? []).map((id) => <span key={id} className="pill pill-gray" title="来源员工">{resolveHistoryAgent(agents ?? [], id)?.name ?? id}</span>)}
      {(skillId || p.target_ref) && <span className="min-w-0 truncate font-mono text-2xs text-faint" title={skillId || p.target_ref || undefined}>{skillId || p.target_ref}</span>}
      <span className="ml-auto shrink-0 text-2xs tabular-nums text-faint">{relTime(p.created_at)}</span>
    </div>
    <div>
      <p className="font-medium leading-6">{p.title}</p>
      {p.rationale && <p className="mt-0.5 text-[13px] leading-5 text-muted">{p.rationale}</p>}
    </div>
    {tools.length > 0 && <ul className="flex flex-wrap gap-1" aria-label="关联工具">
      {tools.map((t) => <li key={t} className="pill pill-gray font-mono" translate="no">{t}</li>)}
    </ul>}
    <Diff before={p.before_text} after={p.after_text} labels={diffLabels(p)} />
    {wiki && !!str(p.payload?.scope_note) && mode !== "edit" && <p className="text-2xs text-muted">适用范围：{str(p.payload?.scope_note)}</p>}
    {mode === "edit" && <div className="flex flex-col gap-2 rounded-md bg-sunken p-3">
      {field("title", "标题")}
      {field("after_text", "正文", true)}
      {field("scope_note", "适用范围")}
    </div>}
    {mode === "scoped" && <form className="flex flex-wrap items-end gap-2 rounded-md bg-sunken p-3" onSubmit={(e) => { e.preventDefault(); if (form.scope_note.trim()) void resolve("scoped"); }}>
      <div className="min-w-48 flex-1">{field("scope_note", "适用范围", false, true)}</div>
      <button type="submit" className="btn-primary h-7 px-3 text-[13px]" disabled={off || !form.scope_note.trim()}>{busy === "scoped" && <Spinner />}确认并存</button>
      <button type="button" className="btn-ghost h-7 px-3 text-[13px]" disabled={!!busy} onClick={() => setMode(null)}>取消</button>
    </form>}
    <a className="self-start text-2xs text-primary" href={href(wiki ? "wiki" : "skills", creating ? "pending" : targetId || "pending",device)}>{wiki ? "查看知识库" : "查看技能"}</a>
    <EvidenceToggle p={p} lazy />
    <div className="flex flex-wrap items-center gap-2">
      {conflict ? <>
        <button type="button" className="btn-outline h-7 px-3 text-[13px]" disabled={off} onClick={() => resolve("wiki")}>{busy === "wiki" && <Spinner />}保留 Wiki<span className="sr-only">：{p.title}</span></button>
        <button type="button" className="btn-primary h-7 px-3 text-[13px]" disabled={off} onClick={() => resolve("chat")}>{busy === "chat" && <Spinner />}采纳聊天<span className="sr-only">：{p.title}</span></button>
        {mode !== "scoped" && <button type="button" className="btn-outline h-7 px-3 text-[13px]" disabled={off} onClick={() => setMode("scoped")}>加范围并存<span className="sr-only">：{p.title}</span></button>}
      </> : <>
        <button type="button" className="btn-primary h-7 px-3 text-[13px]" disabled={off || (mode === "edit" && !form.after_text.trim())} onClick={accept}>
          {busy === "accept" && <Spinner />}{mode === "edit" ? "接受修改" : "接受"}<span className="sr-only">：{p.title}</span>
        </button>
        {wiki && <button type="button" className="btn-ghost h-7 px-3 text-[13px]" disabled={off} aria-pressed={mode === "edit"}
          onClick={() => { setMode((m) => (m === "edit" ? null : "edit")); setForm(initial); }}>{mode === "edit" ? "取消编辑" : "编辑"}<span className="sr-only">：{p.title}</span></button>}
        <button type="button" className="btn-ghost h-7 px-3 text-[13px]" disabled={off} onClick={() => run("reject", () => client.rejectProposal(p.id), "已忽略")}>{busy === "reject" && <Spinner />}忽略<span className="sr-only">：{p.title}</span></button>
      </>}
    </div>
  </li>;
}

type InboxFocus = {device: DeviceKey; personaId: string};
type Changed = (p: Proposal) => void;
export function ProposalInbox({kind, focus, connections}: {kind: ProposalKind; focus?: InboxFocus; connections: DeviceConn[]}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const lastFocusedCard = useRef<HTMLElement | null>(null);
  const [status,setStatus] = useState("");
  const [emptySources,setEmptySources] = useState<ReadonlySet<string>>(new Set());
  const reportEmpty = useCallback((id: string, empty: boolean) => setEmptySources(previous => {
    if (previous.has(id) === empty) return previous;
    const next = new Set(previous);
    if (empty) next.add(id); else next.delete(id);
    return next;
  }),[]);
  const sorted = [...connections].sort((a,b) => Number(b.key === focus?.device)-Number(a.key === focus?.device));
  const first = sorted.find(c => c.status.phase === "online" && !emptySources.has(c.identityKey));
  function changed(p: Proposal) {
    setStatus(p.title+" · "+PROPOSAL_STATUS[p.status].label);
    const card = document.activeElement === document.body ? lastFocusedCard.current : document.activeElement?.closest<HTMLElement>("[data-proposal]");
    if (card?.dataset.proposal !== String(p.id)) return;
    const cards = Array.from(heading.current?.parentElement?.querySelectorAll("[data-proposal]") ?? []);
    const following = cards.slice(cards.indexOf(card)+1);
    requestAnimationFrame(() => {
      if (card.isConnected || !heading.current) return;
      const next = following.find(el => el.isConnected)?.querySelector<HTMLButtonElement>("button:not(:disabled)");
      (next ?? heading.current).focus();
    });
  }
  return <section className="mx-auto w-full max-w-[880px] space-y-5 px-6 py-5" onFocusCapture={e => { lastFocusedCard.current = e.target.closest("[data-proposal]"); }}>
    <h1 tabIndex={-1} ref={heading}>{kindLabel[kind]}</h1><span className="sr-only" role="status">{status}</span>
    {sorted.map((conn) => <DeviceContext.Provider key={conn.identityKey} value={conn.key}>
      <section className="settings-form">{(connections.length > 1 || conn.status.phase !== "online") && <SourceBadge conn={conn} />}
        {conn.status.phase !== "online" ? <p>设备未连接</p> : kind === "style" ?
          <StyleGroups focus={conn.key === focus?.device ? focus.personaId : undefined} expandFirst={!focus && conn === first} reportEmpty={reportEmpty} changed={changed} /> :
          <CompanyInbox target={kind === "knowledge" ? "wiki_fact" : "skill_sop"} changed={changed} />}
      </section>
    </DeviceContext.Provider>)}
  </section>;
}
const noChange = () => {};
function CompanyInbox({target,changed}: {target: CompanyTarget;changed:Changed}) {
  const data = useCompanyProposals(target);
  const props = {target,data:{...data,update:(p:Proposal) => {changed(p);data.update(p);}},onApplied:noChange};
  return <><BulkButton {...props} /><CompanyQueueBody {...props} /></>;
}
function StyleGroups({focus,expandFirst,changed,reportEmpty}: {focus?:string;expandFirst:boolean;changed:Changed;reportEmpty:(id:string,empty:boolean)=>void}) {
  const data = useStylePending();
  const device = useDeviceKey();
  const {agents} = useDeviceAgents();
  const [expanded,setExpanded] = useState<Record<string,boolean>>({});
  const identity = useDeviceConn()!.identityKey;
  const empty = !!data.error || (!!data.items && !data.items.some(p => p.status === "open" && proposalKind(p.target) === "style"));
  useEffect(() => reportEmpty(identity,empty),[identity,empty,reportEmpty]);
  if (data.error) return <p role="alert">{data.error} <button className="btn-ghost" onClick={data.load}>重试</button></p>;
  if (!data.items) return <Spinner />;
  const groups = new Map<string,Proposal[]>();
  for (const p of data.items) if (p.status === "open" && proposalKind(p.target) === "style") {
    const group = groups.get(p.persona_id) ?? [];
    group.push(p); groups.set(p.persona_id,group);
  }
  return <>{data.truncated && <p>仅加载最近 500 条</p>}{!groups.size && <p className="text-muted">没有待审阅的提议</p>}
    {[...groups].sort(([a],[b]) => Number(focus===b)-Number(focus===a)).map(([pid,items],i) => {
      const agent = resolveHistoryAgent(agents ?? [],pid), name = agent?.name ?? pid;
      const open = expanded[pid] ?? (focus === pid || (expandFirst && i === 0));
      return <section key={pid} className="settings-form"><header className="flex items-center gap-3">
        <button className="flex min-h-11 items-center gap-2" aria-expanded={open} onClick={() => setExpanded({...expanded,[pid]:!open})}>
          <Avatar name={name} size={24} />{name}<span className="text-muted">{items.length}</span><ChevronDown size={14} /></button>
        {agent && <a className="ml-auto text-primary" href={href("agents",agentPath(agent.id,{tab:"learn"}),device)}>打开员工</a>}</header>
        {open && (["feedback","example"] as const).map(category => {
          const rows = items.filter(p => p.category === category);
          return !!rows.length && <ProposalColumn key={category} category={category} headingLevel={3} pendingOnly loaded
            title={category === "feedback" ? "规则与流程" : "黄金对比例子"} items={rows} activeVersion={agent ? onlineVersion(agent) : ""}
            truncated={!agent || data.truncated} reload={data.load} onUpdate={p => {changed(p);data.update(p);}} onTextChanged={noChange} />;
        })}</section>;
    })}
  </>;
}
