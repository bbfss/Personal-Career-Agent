// 人格页「标注整理」：触发 Dreaming、逐条归因明细，以及「反馈机制」「示范样本」两个审阅栏目。
// 提案接受即刻生效；已接受的留在列表里，可单条撤回。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import {
  ApiError, useClient, useDeviceConn,
  type DreamCategory, type DreamProposal, type DreamProposalStatus, type DreamRun, type DreamRunDetail, type DreamRunItem, type DreamRunStatus, type DreamTarget,
} from "../core";
import { cx, errText, relTime, Select, Spinner, toast } from "../ui";

// ---------------------------------------------------------------- 文案映射

const ACTIVE = new Set<DreamRunStatus>(["queued", "attributing", "merging"]);
const RUN_STATUS: Record<DreamRunStatus, { label: string; pill: string }> = {
  queued: { label: "排队中", pill: "pill-gray" },
  attributing: { label: "归因中", pill: "pill-blue" },
  merging: { label: "合并中", pill: "pill-blue" },
  done: { label: "已完成", pill: "pill-ok" },
  no_change: { label: "无新标注", pill: "pill-gray" },
  failed: { label: "失败", pill: "pill-red" },
};
const TARGET_LABEL: Record<DreamTarget, string> = {
  persona_style: "言语风格", playbook_rule: "接待规则", skill_sop: "业务技能", wiki_fact: "知识核对", example: "示范样本",
};
const PROPOSAL_STATUS: Record<DreamProposalStatus, { label: string; pill: string }> = {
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
};
/** 接受或撤回后会改动人设 / 接待规则正文的目标 */
const TEXT_TARGETS = new Set<DreamTarget>(["persona_style", "playbook_rule"]);

const showText = (t: string) => t.replace(/<sep>/g, "\n");
const isDataIssue = (target: DreamTarget, payload: Record<string, unknown> | undefined, flag?: boolean) =>
  target === "wiki_fact" && !!(flag ?? payload?.data_source_issue);
const targetPill = (target: DreamTarget, dataIssue: boolean) =>
  dataIssue ? <span className="pill pill-warn">数据源异常</span> : <span className="pill pill-gray">{TARGET_LABEL[target] ?? target}</span>;

// ---------------------------------------------------------------- 数据

function useReadOnly() {
  const conn = useDeviceConn();
  return !!conn && conn.status.phase === "online" && !conn.scopes.includes("operate");
}

function useDreaming(personaId: string) {
  const conn = useDeviceConn();
  const client = useClient();
  const [runs, setRuns] = useState<DreamRun[]>();
  const [proposals, setProposals] = useState<DreamProposal[]>();
  const [error, setError] = useState("");
  const load = useCallback(() => {
    const gen = conn?.generation;
    return Promise.all([client.dreamRuns({ persona_id: personaId, limit: 50 }), client.dreamProposals({ persona_id: personaId, limit: 200 })])
      .then(([r, p]) => { if (gen !== conn?.generation) return; setRuns(r); setProposals(p); setError(""); })
      .catch((e) => { if (gen === conn?.generation) setError(errText(e)); });
  }, [conn, client, personaId]);
  useEffect(() => { setRuns(undefined); setProposals(undefined); setError(""); }, [client, personaId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!conn) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => void load(), 150); };
    const offEvent = conn.events.onEvent((e) => { if (e.type === "dream" && e.persona_id === personaId) schedule(); });
    const offReconnect = conn.events.onReconnect(schedule);
    return () => { clearTimeout(timer); offEvent(); offReconnect(); };
  }, [conn, personaId, load]);
  const upsertRun = (r: DreamRun) => setRuns((rs) => [r, ...(rs ?? []).filter((x) => x.id !== r.id)].sort((a, b) => b.id - a.id));
  const updateProposal = (p: DreamProposal) => setProposals((ps) => ps?.map((x) => (x.id === p.id ? p : x)));
  return { runs, proposals, error, load, upsertRun, updateProposal };
}

// ---------------------------------------------------------------- 主体

export function DreamingSections({ personaId, version, onTextChanged }: { personaId: string; version: string; onTextChanged: () => void }) {
  const client = useClient();
  const readOnly = useReadOnly();
  const { runs, proposals, error, load, upsertRun, updateProposal } = useDreaming(personaId);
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
      const r = await client.triggerDream(personaId, { version });
      upsertRun(r);
      setRunId(r.id);
    } catch (e) {
      toast(errText(e), "error");
      void load();
    } finally {
      setStarting(false);
    }
  };
  const common = { personaId, reload: load, onUpdate: updateProposal, onTextChanged };

  return <>
    <section aria-labelledby="dream-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="dream-heading">标注整理</h2>
        <div className="flex items-center gap-2">
          {active && <span role="status" className="flex items-center gap-1.5 text-[13px] text-muted"><Spinner />{RUN_STATUS[active.status].label}…</span>}
          <button type="button" className="btn-outline" disabled={readOnly || starting || !!active || !runs} onClick={start}>{starting && <Spinner />}整理标注</button>
        </div>
      </div>
      {error && !runs ? <p role="alert" className="flex flex-wrap items-center gap-3 text-[13px] text-danger">{error}<button type="button" className="btn-outline" onClick={() => void load()}>重试</button></p>
        : !runs ? <Spinner />
        : !run ? <p className="text-[13px] text-muted">还没有整理过。在会话里标注 AI 回复后，点「整理标注」生成提案。</p>
        : <>
          <RunSummary runs={runs} run={run} onPick={(id) => setRunId(id)} open={detail} onToggle={() => setDetail((v) => !v)} />
          {run.status === "failed" && run.error && <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger">{run.error}</p>}
          {detail && <RunDetail run={run} />}
        </>}
    </section>
    <ProposalColumn title="Dreaming 反馈机制" category="feedback" items={feedback} loaded={!!proposals} {...common} />
    <ProposalColumn title="示范样本（Examples）" category="example" items={examples} loaded={!!proposals} {...common} />
  </>;
}

function RunSummary({ runs, run, onPick, open, onToggle }: { runs: DreamRun[]; run: DreamRun; onPick: (id: number) => void; open: boolean; onToggle: () => void }) {
  const st = RUN_STATUS[run.status] ?? { label: run.status, pill: "pill-gray" };
  const c = run.counts;
  const full = `标注 ${c.total} · 归因 ${c.attributed} · 无法归因 ${c.unattributable} · 已覆盖 ${c.covered} · 线索 ${c.clues} · 已忽略 ${c.expired} · 提案 ${c.proposals} · 数据告警 ${c.boss_alerts}`;
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]">
    {runs.length > 1
      ? <Select
          variant="compact"
          aria-label="整理记录"
          menuClassName="min-w-64"
          value={String(run.id)}
          onChange={(v) => onPick(Number(v))}
          options={runs.map((r) => ({
            value: String(r.id),
            label: `#${r.id} · ${r.base_version} · ${relTime(r.started_at)} · ${RUN_STATUS[r.status]?.label ?? r.status}`,
          }))}
        />
      : <span className="text-muted"><span className="font-mono">#{run.id}</span> · {run.base_version} · {relTime(run.started_at)}</span>}
    <span className={cx("pill", st.pill)}>{st.label}</span>
    {!ACTIVE.has(run.status) && <span className="tabular-nums text-muted" title={full}>
      {c.total} 条标注 · 归因 {c.attributed} · 反馈 {c.feedback_proposals} · 示范 {c.example_proposals}
    </span>}
    {run.annotation_ids.length > 0 && <button type="button" className="btn-ghost ml-auto" aria-expanded={open} onClick={onToggle}>
      归因明细<ChevronDown aria-hidden className={cx("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
    </button>}
  </div>;
}

// ---------------------------------------------------------------- 归因明细

function RunDetail({ run }: { run: DreamRun }) {
  const client = useClient();
  const [data, setData] = useState<DreamRunDetail>();
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);
  const load = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    let alive = true;
    setError("");
    client.dreamRun(run.id).then((d) => alive && setData(d)).catch((e) => alive && setError(errText(e)));
    return () => { alive = false; };
  }, [client, run.id, run.status, nonce]);
  if (error) return <p role="alert" className="flex flex-wrap items-center gap-3 text-[13px] text-danger">{error}<button type="button" className="btn-outline" onClick={load}>重试</button></p>;
  if (!data || data.id !== run.id) return <Spinner />;
  if (!data.items.length) return <p className="text-[13px] text-muted">本次没有处理标注。</p>;
  return <ul className="flex flex-col gap-2" aria-label={`第 ${run.id} 次整理的归因明细`}>
    {data.items.map((item) => <AttributionItem key={item.annotation_id} item={item} />)}
  </ul>;
}

function AttributionItem({ item }: { item: DreamRunItem }) {
  const a = item.attribution;
  const attributed = a?.verdict === "attributed" && !!a.target;
  const statusLabel = item.dream_status === "proposed" ? null : ITEM_STATUS[item.dream_status] ?? item.dream_status;
  const srcBadge = SOURCE_BADGE[item.source];
  return <li className="flex flex-col gap-2 rounded-lg border border-line p-3">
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
      <span className="ml-auto font-mono text-2xs text-faint">#{item.annotation_id}</span>
    </div>
    <dl className="grid grid-cols-[3rem_1fr] gap-x-2 gap-y-1 text-[13px]">
      <dt className="text-2xs leading-5 text-faint">原回复</dt><dd className="whitespace-pre-wrap break-words text-muted">{showText(item.rejected)}</dd>
      {item.chosen && <><dt className="text-2xs leading-5 text-faint">改写</dt><dd className="whitespace-pre-wrap break-words">{showText(item.chosen)}</dd></>}
      {item.comment && <><dt className="text-2xs leading-5 text-faint">批注</dt><dd className="break-words">{item.comment}</dd></>}
    </dl>
    {a?.observed_error && <p className="text-[13px]">{a.observed_error}</p>}
    {!!a?.evidence.length && <ul className="flex flex-wrap gap-1.5" aria-label="证据">
      {a.evidence.map((ev, i) => <li key={i} className="inline-flex max-w-full items-center gap-1 rounded bg-hover px-1.5 py-0.5 text-2xs">
        <span className="shrink-0 text-faint">{EVIDENCE_FROM[ev.from] ?? ev.from}</span><q className="truncate text-fg">{ev.quote}</q>
      </li>)}
    </ul>}
    {a?.gate_note && !a.gate_failed && <p className="text-2xs text-faint">{a.gate_note}</p>}
  </li>;
}

// ---------------------------------------------------------------- 审阅栏目

type Filter = "active" | "open" | "accepted" | "reverted" | "rejected" | "all";
const FILTERS: { key: Filter; label: string; match: (s: DreamProposalStatus) => boolean }[] = [
  { key: "active", label: "待审阅与已接受", match: (s) => s === "open" || s === "accepted" },
  { key: "open", label: "待审阅", match: (s) => s === "open" },
  { key: "accepted", label: "已接受", match: (s) => s === "accepted" },
  { key: "reverted", label: "已撤回", match: (s) => s === "reverted" },
  { key: "rejected", label: "已忽略", match: (s) => s === "rejected" },
  { key: "all", label: "全部", match: () => true },
];
const ORDER: Record<DreamProposalStatus, number> = { open: 0, accepted: 1, stale: 2, reverted: 3, rejected: 4 };

type ColumnProps = {
  title: string; category: DreamCategory; items: DreamProposal[]; loaded: boolean; personaId: string;
  reload: () => Promise<unknown>; onUpdate: (p: DreamProposal) => void; onTextChanged: () => void;
};

function ProposalColumn({ title, category, items, loaded, personaId, reload, onUpdate, onTextChanged }: ColumnProps) {
  const client = useClient();
  const readOnly = useReadOnly();
  const [filter, setFilter] = useState<Filter>("active");
  const [bulk, setBulk] = useState(false);
  const id = `dream-${category}`;
  const open = items.filter((p) => p.status === "open").length;
  const match = FILTERS.find((f) => f.key === filter)!.match;
  const shown = items.filter((p) => match(p.status)).sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.id - a.id);

  const acceptAll = async () => {
    setBulk(true);
    try {
      const r = await client.acceptAllDreamProposals({ persona_id: personaId, category });
      const sensitive = r.skipped.filter((s) => s.reason === "sensitive").length;
      const manual = r.skipped.filter((s) => s.reason === "manual_required").length;
      const parts = [
        r.accepted.length && `已接受 ${r.accepted.length} 条`,
        sensitive && `跳过 ${sensitive} 条涉钱项`,
        manual && `${manual} 条需人工确认`,
        r.failed.length && `${r.failed.length} 条失败：${r.failed[0].error}`,
      ].filter(Boolean);
      toast(parts.join("；") || "没有可接受的提案", r.failed.length ? "error" : r.accepted.length ? "ok" : "info");
      r.accepted.forEach(onUpdate);
      if (r.accepted.some((p) => TEXT_TARGETS.has(p.target))) onTextChanged();
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBulk(false);
      void reload();
    }
  };

  return <section aria-labelledby={id}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 id={id}>{title}</h2>
      <button type="button" className="btn-outline" disabled={readOnly || !open || bulk} onClick={acceptAll}>
        {bulk && <Spinner />}一键全部接受{open > 0 && <span className="tabular-nums text-faint">{open}</span>}
      </button>
    </div>
    <div role="group" aria-label={`${title}筛选`} className="-mx-2.5 flex flex-wrap gap-0.5">
      {FILTERS.map((f) => {
        const n = items.filter((p) => f.match(p.status)).length;
        return <button key={f.key} type="button" aria-pressed={filter === f.key} onClick={() => setFilter(f.key)} className={cx("filter-button", filter === f.key && "filter-active")}>
          {f.label}{n > 0 && <span className="ml-1 tabular-nums text-faint">{n}</span>}
        </button>;
      })}
    </div>
    {!loaded ? <Spinner />
      : !shown.length ? <p className="text-[13px] text-muted">{items.length ? "没有符合筛选的提案" : "暂无提案，整理标注后出现在这里"}</p>
      : <ul className="flex flex-col gap-3">
        {shown.map((p) => <ProposalCard key={p.id} p={p} reload={reload} onUpdate={onUpdate} onTextChanged={onTextChanged} />)}
      </ul>}
  </section>;
}

type Action = "accept" | "reject" | "revert";
const DONE: Record<Action, string> = { accept: "已接受", reject: "已忽略", revert: "已撤回" };

function ProposalCard({ p, reload, onUpdate, onTextChanged }: { p: DreamProposal; reload: () => Promise<unknown>; onUpdate: (p: DreamProposal) => void; onTextChanged: () => void }) {
  const client = useClient();
  const readOnly = useReadOnly();
  const [busy, setBusy] = useState<Action | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const st = PROPOSAL_STATUS[p.status] ?? { label: p.status, pill: "pill-gray" };
  const dataIssue = isDataIssue(p.target, p.payload);
  const faded = p.status === "reverted" || p.status === "rejected" || p.status === "stale";

  const act = async (kind: Action) => {
    setBusy(kind);
    try {
      const next = kind === "accept" ? await client.acceptDreamProposal(p.id) : kind === "reject" ? await client.rejectDreamProposal(p.id) : await client.revertDreamProposal(p.id);
      onUpdate(next);
      if (kind !== "reject" && TEXT_TARGETS.has(p.target)) onTextChanged();
      toast(kind === "accept" && next.applied_ref ? `已接受，写入 ${next.applied_ref}` : DONE[kind], "ok");
    } catch (e) {
      toast(errText(e), "error");
      if (e instanceof ApiError && (e.status === 409 || e.status === 404)) void reload();
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  return <li className={cx("flex flex-col gap-2.5 rounded-lg border border-line p-3.5", faded && "opacity-60")}>
    <div className="flex flex-wrap items-center gap-1.5">
      {targetPill(p.target, dataIssue)}
      {p.sensitive && <span className="pill pill-red" title="涉及金额，需逐条确认">敏感</span>}
      <span className={cx("pill", st.pill)}>{st.label}</span>
      {p.target_ref && <span className="min-w-0 truncate font-mono text-2xs text-faint" title={p.target_ref}>{p.target_ref}</span>}
      <span className="ml-auto shrink-0 text-2xs text-faint">{relTime(p.created_at)}</span>
    </div>
    <div>
      <p className="font-medium">{p.title}</p>
      {p.rationale && <p className="mt-0.5 text-[13px] text-muted">{p.rationale}</p>}
    </div>
    {p.category === "example" ? <ExampleView p={p} /> : <Diff before={p.before_text} after={p.after_text} />}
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
      {p.status === "stale" && <span className="text-2xs text-warn">目标内容已变化，提案过期</span>}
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

function ExampleView({ p }: { p: DreamProposal }) {
  const situation = typeof p.payload.situation === "string" ? p.payload.situation : "";
  const messages = (p.payload.example as { messages?: { role: string; content: string }[] } | undefined)?.messages ?? [];
  const question = [...messages].reverse().find((m) => m.role === "user")?.content;
  return <>
    {(situation || question) && <div className="flex flex-wrap items-center gap-2 text-[13px]">
      {situation && <span className="pill pill-gray">情境 · {situation}</span>}
      {question && <span className="min-w-0 truncate text-muted" title={showText(question)}>客户：{showText(question)}</span>}
    </div>}
    <Diff before={p.before_text} after={p.after_text} labels={["原回复", "优质改写"]} />
  </>;
}
