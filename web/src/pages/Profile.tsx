// 骑手档案与会话操作
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CalendarDays, Check, ChevronDown, Copy, ExternalLink, Info, Pencil, Send, Sparkles, Trash2, X } from "lucide-react";
import { ApiError, platform, useClient, useDeviceConn, useDeviceKey, type AgentSummary, type Contact, type ConvStatus, type DeviceConn, type FieldSpec } from "../core";
import { Avatar, channelLabel, cx, errText, go, href, Markdown, Modal, Spinner, TagInput, toast } from "../ui";

const STATUS = { bot: "AI 接待", draft: "人机交互", human: "人工接管", resolved: "已解决" } as const;
const APPOINTMENT_FIELDS = new Set(["interview_at", "interview_location"]);
const PRIMARY_FIELDS = new Set(["stage", "city", "district", "address", "next_followup"]);

type ProfileProps = {
  contact: Contact | null;
  onChange: (c: Contact) => void;
  onClose?: () => void;
  agents?: AgentSummary[];
  onAssign?: (id: string) => void;
  onStatus?: (status: ConvStatus) => void;
  actionBusy?: boolean;
  onMessage?: (draft?: string) => void;
  onDelete?: () => void;
  readOnly?: boolean;
};

const isReadOnly = (conn: DeviceConn | undefined) => !!conn && conn.status.phase === "online" && !conn.scopes.includes("operate");

export function resolveAgent(agents: readonly AgentSummary[] = [], agentId?: string | null) {
  return (agentId ? agents.find((a) => a.id === agentId) : undefined) ?? agents.find((a) => a.default);
}

export function useAssignAgent(id: string | undefined, agents: readonly AgentSummary[], onChange: (c: Contact) => void) {
  const [assigning, setAssigning] = useState(false);
  const conn = useDeviceConn();
  const client = useClient();
  const assign = async (agentId: string) => {
    const agent = agents.find((candidate) => candidate.id === agentId);
    if (!id || !agent || assigning) return;
    setAssigning(true);
    const generation = conn?.generation;
    try {
      const next = await client.assignAgent(id, agent.id);
      if (conn && conn.generation !== generation) return;
      onChange(next);
      conn?.events.emit({ type: "conversation", contact_id: id, agent_id: agent.id });
      toast(`已改派给${agent.name}`, "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setAssigning(false);
    }
  };
  return { assign, assigning };
}

export default function Profile({ contact, onChange, onClose, agents = [], onAssign, onStatus, actionBusy, onMessage, onDelete, readOnly: readOnlyProp }: ProfileProps) {
  const device = useDeviceKey();
  const conn = useDeviceConn();
  const client = useClient();
  const readOnly = readOnlyProp ?? isReadOnly(conn);
  const [pane, setPane] = useState<"profile" | "assistant">("profile");
  const [queriedJobs, setQueriedJobs] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [remove, setRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [draftError, setDraftError] = useState("");
  const [copied, setCopied] = useState(false);
  const { assign: defaultAssign, assigning } = useAssignAgent(contact?.id, agents, onChange);
  const fields = useRef<HTMLDetailsElement>(null);
  const interview = useRef<HTMLDetailsElement>(null);
  const info = useRef<HTMLDetailsElement>(null);
  if (!contact) return <div className="flex h-full items-center justify-center text-muted"><Spinner /></div>;

  const { meta, conversation } = contact;
  const name = String(meta.name ?? contact.id);
  const phone = String(meta.phone ?? "");
  const interviewAt = String(meta.interview_at ?? "");
  const interviewLocation = String(meta.interview_location ?? "");
  const tags = contact.schema.find((spec) => spec.name === "tags");
  const fieldGroups = contact.schema.filter((spec) => !PRIMARY_FIELDS.has(spec.name) && !APPOINTMENT_FIELDS.has(spec.name) && spec.name !== "tags");
  const owner = resolveAgent(agents, conversation.agent_id);
  const assignAgent = onAssign ?? defaultAssign;
  const busy = actionBusy || assigning;
  const show = (target: HTMLDetailsElement | null, focus = false) => {
    if (!target) return;
    target.open = true;
    target.scrollIntoView({ block: "nearest" });
    if (focus) target.querySelector<HTMLElement>("input, select, textarea")?.focus({ preventScroll: true });
  };
  const save = async (field: string, value: unknown) => {
    const generation = conn?.generation;
    const next = await client.patchContact(contact.id, { [field]: value });
    if (conn && conn.generation !== generation) return;
    onChange(next);
    conn?.events.emit({ type: "contact", contact_id: contact.id });
  };
  const render = (spec: FieldSpec) => <FieldRow key={spec.name} spec={spec} value={meta[spec.name]} onSave={save} readOnly={readOnly} />;
  const copy = async () => {
    try {
      await platform().clipboard.writeText(phone);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      toast("复制失败", "error");
    }
  };
  const activeDraft = contact.active_draft ?? null;
  const generate = async () => {
    setDrafting(true);
    setDraftError("");
    const generation = conn?.generation;
    try {
      const res = await client.agentDraft(contact.id);
      if (conn && conn.generation !== generation) return;
      if (res.draft_obj) {
        onChange({ ...contact, active_draft: res.draft_obj });
        conn?.events.emit({ type: "draft", contact_id: contact.id, draft: res.draft_obj });
      } else {
        setDraftError("未生成新的待审批方案");
      }
    }
    catch (error) { setDraftError(errText(error)); }
    finally { setDrafting(false); }
  };
  const deleteContact = async () => {
    setRemoving(true);
    setDeleteError("");
    try {
      await client.deleteContact(contact.id);
      conn?.events.emit({ type: "contact", contact_id: contact.id, deleted: true });
      toast("档案已删除", "ok");
      if (onDelete) onDelete();
      else go("contacts", undefined, device);
    } catch (error) { setDeleteError(errText(error)); }
    finally { setRemoving(false); }
  };

  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="flex items-center gap-2 border-b border-line px-4">
      <div className="flex flex-1 gap-4" role="group" aria-label="详情面板">
        {([["profile", "档案"], ["assistant", "AI 助手"]] as const).map(([id, label]) => (
          <button key={id} className="min-h-12 border-b border-transparent text-[13px] text-muted hover:text-fg aria-pressed:border-primary aria-pressed:font-medium aria-pressed:text-primary"
            aria-pressed={pane === id} onClick={() => setPane(id)}>{label}</button>
        ))}
      </div>
      {onClose && <button className="icon-btn" onClick={onClose} aria-label="关闭详情"><X className="h-4 w-4" /></button>}
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto">
      {pane === "assistant" ? <section className="space-y-4 p-4" aria-label="AI 助手">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">待审批方案</h2>
          {!readOnly && <button className="btn-outline" disabled={drafting} onClick={generate}>{drafting ? <Spinner /> : <Sparkles className="h-4 w-4" />}{activeDraft ? "重新生成" : "生成方案"}</button>}
        </div>
        {draftError && <p className="text-danger" role="alert">{draftError}</p>}
        {activeDraft ? (
          <div className="space-y-3">
            <div className="whitespace-pre-wrap break-words rounded-md border border-line bg-sunken/50 p-3 text-[13px] leading-relaxed">
              {activeDraft.text ? activeDraft.text.replace(/<sep>/g, "\n\n") : "（仅含待审批操作）"}
            </div>
            {(activeDraft.tool_trace.length > 0 || activeDraft.pending_actions.length > 0) && (
              <div className="flex flex-wrap items-center gap-3 text-2xs tabular-nums text-muted">
                {activeDraft.tool_trace.length > 0 && <span>已查工具 {activeDraft.tool_trace.length}</span>}
                {activeDraft.pending_actions.length > 0 && (
                  <span className="font-medium text-primary">待审批写操作 {activeDraft.pending_actions.length}</span>
                )}
              </div>
            )}
            {onMessage && !readOnly && <button className="btn-primary" onClick={() => onMessage()}>去聊天区审批</button>}
          </div>
        ) : (
          <p className="text-[13px] text-muted">暂无待审批方案</p>
        )}
      </section> : <>
        <div className="flex items-start gap-3 px-4 pt-4">
          <Avatar name={name} size={44} device={device} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-0.5">
              <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold" title={name}>{name}</h2>
              <button className="icon-btn h-7 w-7 shrink-0" onClick={() => show(info.current)} title="会话信息" aria-label="查看会话信息"><Info className="h-4 w-4" /></button>
              {onMessage && <a className="icon-btn h-7 w-7 shrink-0" href={href("contacts", contact.id, device)} title="打开骑手档案" aria-label="打开骑手档案"><ExternalLink className="h-3.5 w-3.5" /></a>}
            </div>
            {phone
              ? <button className="group mt-1 flex items-center gap-1 font-mono text-[13px] text-muted hover:text-fg" onClick={copy}
                  aria-label={copied ? "已复制手机号" : `复制手机号 ${phone}`}>
                  {phone}{copied ? <Check className="h-3 w-3 text-ok" /> : <Copy className="h-3 w-3 opacity-50 group-hover:opacity-100" />}
                </button>
              : <p className="mt-1 text-[13px] text-faint">无手机号</p>}
          </div>
        </div>
        {(interviewAt || interviewLocation) && <div className="flex items-start gap-2 border-b border-line bg-primary-soft px-4 py-3 text-[13px]">
          <CalendarDays className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
          <p className="min-w-0 flex-1 break-words"><strong className="font-semibold">面试</strong> · {[interviewAt, interviewLocation].filter(Boolean).join(" · ")}</p>
          {!readOnly && <button className="shrink-0 rounded text-[13px] text-primary hover:underline" onClick={() => show(interview.current, true)}>修改</button>}
        </div>}
        <section className="px-4 py-3" aria-label="档案字段">
          <dl>
            {contact.schema.filter((spec) => PRIMARY_FIELDS.has(spec.name)).map(render)}
            {tags && render(tags)}
          </dl>
          {(!readOnly || !onMessage) && <div className="mt-2 flex flex-wrap items-center gap-1">
            <button className="btn-ghost" onClick={() => onMessage ? onMessage() : go("inbox", contact.id, device)}>{readOnly ? "查看会话" : "发消息"}</button>
            {!readOnly && <>
              <button className="icon-btn" title="编辑档案" aria-label="编辑档案" onClick={() => show(fields.current, true)}><Pencil className="h-4 w-4" /></button>
              <button className="icon-btn ml-auto text-danger" title="删除档案" aria-label="删除档案" onClick={() => setRemove(true)}><Trash2 className="h-4 w-4" /></button>
            </>}
          </div>}
        </section>
        <div className="pb-4">
          <details className="group" open>
            <GroupTitle>会话操作</GroupTitle>
            <dl className="px-4 pb-3 text-[13px]">
              <Property label="负责员工">
                {agents.length && !readOnly ? <select aria-label="负责的 AI 员工" className="input h-7 cursor-pointer border-transparent bg-transparent px-1.5 hover:border-line" disabled={busy}
                  value={owner?.id ?? ""} onChange={(event) => assignAgent(event.target.value)}>
                  {!owner && <option value="">未分配</option>}
                  {agents.filter((a) => a.enabled || a.id === owner?.id).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select> : owner?.name ?? "未分配"}
              </Property>
              <Property label="状态">
                {onStatus && !readOnly ? <select aria-label="状态" className="input h-7 cursor-pointer border-transparent bg-transparent px-1.5 hover:border-line" value={conversation.status} disabled={busy}
                  onChange={(event) => onStatus(event.target.value as ConvStatus)}>
                  {Object.entries(STATUS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select> : STATUS[conversation.status]}
              </Property>
            </dl>
          </details>
          <details className="group" ref={interview}>
            <GroupTitle>面试安排</GroupTitle>
            <dl className="px-4 pb-3">{contact.schema.filter((spec) => APPOINTMENT_FIELDS.has(spec.name)).map(render)}</dl>
          </details>
          <details className="group" ref={fields}>
            <GroupTitle>更多档案字段</GroupTitle>
            <dl className="px-4 pb-3">{fieldGroups.map(render)}</dl>
          </details>
          <details className="group" onToggle={(event) => { if (event.currentTarget.open) setQueriedJobs(true); }}>
            <GroupTitle>推荐岗位</GroupTitle>
            {queriedJobs && <RecommendedJobs contact={contact} readOnly={readOnly} />}
          </details>
          <details className="group" ref={info}>
            <GroupTitle>会话信息</GroupTitle>
            <dl className="px-4 pb-3 text-[13px]">
              <Property label="渠道">{channelLabel(conversation.channel)}</Property>
              {contact.started_at != null && <Property label="开始时间">{new Date(contact.started_at * 1000).toLocaleString("zh-CN", { hour12: false })}</Property>}
              {contact.last_ai?.model && <Property label="实际模型">{contact.last_ai.model}</Property>}
              {contact.last_ai?.lora && <Property label="LoRA">{contact.last_ai.lora}</Property>}
            </dl>
          </details>
          {contact.body.trim() && <details className="group" onToggle={(event) => setShowHistory(event.currentTarget.open)}>
            <GroupTitle>沟通摘要与变更记录</GroupTitle>
            {showHistory && <Markdown text={contact.body} className="px-4 pb-4 text-[13px]" device={device} />}
          </details>}
        </div>
      </>}
    </div>
    <Modal open={remove && !readOnly} onClose={() => !removing && setRemove(false)} title={`删除 ${name} 的档案？`}
      description="该骑手的档案和所有会话记录将被永久删除。">
      {deleteError && <p className="mt-2 text-danger" role="alert">{deleteError}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <button className="btn-ghost" disabled={removing} onClick={() => setRemove(false)}>取消</button>
        <button className="btn-danger" disabled={removing} onClick={deleteContact}>{removing && <Spinner />}确认删除</button>
      </div>
    </Modal>
  </div>;
}

function GroupTitle({ children }: { children: ReactNode }) {
  return <summary className="profile-summary">
    {children}<ChevronDown className="h-4 w-4 shrink-0 text-faint group-open:rotate-180" aria-hidden />
  </summary>;
}

function Property({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid min-h-9 grid-cols-[88px_1fr] items-center gap-2">
    <dt className="text-[13px] text-muted">{label}</dt><dd className="min-w-0 break-words">{children}</dd>
  </div>;
}

// ---------------------------------------------------------------- 字段

const FieldRow = memo(function FieldRow({
  spec,
  value,
  onSave,
  readOnly,
}: {
  spec: FieldSpec;
  value: unknown;
  onSave: (field: string, value: unknown) => Promise<void>;
  readOnly?: boolean;
}) {
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [ok, setOk] = useState(false);

  const commit = useCallback(
    async (v: unknown) => {
      setSaving(true);
      setErr(null);
      try {
        await onSave(spec.name, v);
        setOk(true);
        setTimeout(() => setOk(false), 1000);
        return true;
      } catch (e) {
        setErr(e instanceof ApiError ? e.detail : errText(e));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [onSave, spec.name],
  );

  const tags = spec.name === "tags";
  return (
    <div className={cx("grid", tags ? "gap-1 pt-2" : "grid-cols-[88px_1fr] items-start gap-2 py-1")}>
      <dt className={cx("text-[13px] text-muted", !tags && "pt-1.5")}>{spec.label}</dt>
      <dd className="min-w-0">
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Editor spec={readOnly ? { ...spec, editable: false } : spec} value={value} commit={commit} invalid={!!err} />
          </div>
          {saving ? <Spinner className="h-3 w-3 text-faint" /> : ok ? <Check className="h-3 w-3 text-ok" /> : null}
        </div>
        {err && (
          <p className="mt-0.5 text-2xs text-danger" role="alert">
            {err}
          </p>
        )}
      </dd>
    </div>
  );
});

function display(spec: FieldSpec, v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (spec.type === "bool") return v ? "是" : "否";
  if (spec.type === "list") return Array.isArray(v) && v.length ? v.join("、") : "—";
  if (spec.name === "channel") return channelLabel(String(v));
  return String(v);
}

function Editor({
  spec,
  value,
  commit,
  invalid,
}: {
  spec: FieldSpec;
  value: unknown;
  commit: (v: unknown) => Promise<boolean>;
  invalid: boolean;
}) {
  if (!spec.editable)
    return <div className="truncate py-1.5 text-[13px] text-faint" title={display(spec, value)}>{display(spec, value)}</div>;

  if (spec.type === "bool")
    return (
      <select className="input h-7" aria-label={spec.label} value={value == null ? "" : String(value)}
        onChange={(e) => commit(e.target.value === "" ? null : e.target.value === "true")}>
        <option value="">未知</option><option value="true">是</option><option value="false">否</option>
      </select>
    );

  if (spec.type === "enum")
    return (
      <select
        aria-label={spec.label}
        className={cx("input h-7 cursor-pointer border-transparent bg-transparent px-1.5 hover:border-line", invalid && "border-danger")}
        value={value == null ? "" : String(value)}
        onChange={(e) => commit(e.target.value || null)}
      >
        <option value="">—</option>
        {(spec.options ?? []).map((o) => (
          <option key={o} value={o}>
            {spec.name === "channel" ? channelLabel(o) : o}
          </option>
        ))}
      </select>
    );

  if (spec.type === "list")
    return (
      <TagInput
        label={spec.label}
        value={Array.isArray(value) ? value.map(String) : []}
        onChange={(v) => commit(v)}
        inline={spec.name === "tags"}
      />
    );

  return <TextEditor spec={spec} value={value} commit={commit} invalid={invalid} />;
}

function TextEditor({
  spec,
  value,
  commit,
  invalid,
}: {
  spec: FieldSpec;
  value: unknown;
  commit: (v: unknown) => Promise<boolean>;
  invalid: boolean;
}) {
  const server = value == null ? "" : String(value);
  const [v, setV] = useState(server);
  const focused = useRef(false);
  const cancelled = useRef(false);
  useEffect(() => {
    if (!focused.current) setV(server);
  }, [server]);

  const done = async () => {
    if (cancelled.current || v === server) {
      cancelled.current = false;
      return;
    }
    let out: unknown = v.trim();
    if (spec.type === "int") out = out === "" ? null : Number.isFinite(Number(out)) ? Number(out) : out;
    if (out === "") out = null;
    await commit(out);
  };

  return (
    <input
      aria-label={spec.label}
      aria-invalid={invalid || undefined}
      type={spec.type === "date" ? "date" : "text"}
      inputMode={spec.type === "int" ? "numeric" : undefined}
      className={cx(
        "input h-7 border-transparent bg-transparent px-1.5 hover:border-line focus:bg-panel",
        invalid && "border-danger focus:border-danger",
      )}
      placeholder="—"
      value={v}
      onFocus={() => (focused.current = true)}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        focused.current = false;
        done();
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") {
          e.preventDefault();
          cancelled.current = true;
          setV(server);
          focused.current = false;
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}

// ---------------------------------------------------------------- 推荐岗位

type JobHit = {
  id?: string;
  title?: string;
  company?: string;
  district?: string;
  address?: string;
  salary?: string;
  remaining?: number | null;
  quota?: string | null;
  distance_km?: number | null;
};

function pickJobs(r: unknown): { jobs: JobHit[]; note?: string } {
  if (Array.isArray(r)) return { jobs: r as JobHit[] };
  if (r && typeof r === "object") {
    const o = r as Record<string, unknown>;
    const list = (o.jobs ?? o.results ?? o.items ?? []) as JobHit[];
    const note = [o.note, ...(Array.isArray(o.notes) ? o.notes : [])].filter(Boolean).join("；");
    return { jobs: Array.isArray(list) ? list : [], note: note || undefined };
  }
  return { jobs: [] };
}

function summary(j: JobHit) {
  const lines = [`【岗位推荐】${j.title ?? ""}${j.company ? `｜${j.company}` : ""}`];
  if (j.salary) lines.push(`薪资：${j.salary}`);
  if (j.address) lines.push(`地点：${j.address}${j.distance_km != null ? `（离您约 ${j.distance_km} 公里）` : ""}`);
  lines.push(j.remaining != null ? `剩余名额：${j.remaining} 个` : "名额：待和站点确认");
  lines.push("感兴趣的话回复我，帮您约面试～");
  return lines.join("\n");
}

function RecommendedJobs({ contact, readOnly }: { contact: Contact; readOnly?: boolean }) {
  const conn = useDeviceConn();
  const client = useClient();
  const address = String(contact.meta.address ?? "").trim();
  const city = String(contact.meta.city ?? "").trim();
  const [state, setState] = useState<{ loading: boolean; jobs: JobHit[]; note?: string; err?: string }>({
    loading: true,
    jobs: [],
  });
  const [sending, setSending] = useState<string | null>(null);
  const [sent, setSent] = useState<Set<string>>(new Set());

  useEffect(() => {
    let alive = true;
    const generation = conn?.generation;
    const current = () => alive && (!conn || conn.generation === generation);
    setState((s) => ({ ...s, loading: true, err: undefined }));
    const args: Record<string, unknown> = { limit: 3 };
    if (address) args.near = address;
    if (city) args.city = city;
    client.callTool("check_job_available", args, contact.id)
      .then((r) => {
        if (!current()) return;
        if (!r.ok) setState({ loading: false, jobs: [], err: r.error || "查询失败" });
        else setState({ loading: false, ...pickJobs(r.result) });
      })
      .catch((e) => current() && setState({ loading: false, jobs: [], err: errText(e) }));
    return () => {
      alive = false;
    };
  }, [address, city, contact.id, client, conn, conn?.generation]);

  const send = async (j: JobHit, key: string) => {
    setSending(key);
    try {
      const r = await client.callTool("send_message", { text: summary(j) }, contact.id);
      if (!r.ok) throw new Error(r.error || "发送失败");
      setSent((s) => new Set(s).add(key));
      toast("已发送给骑手", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setSending(null);
    }
  };

  return (
    <section className="px-4 pb-3" aria-label="推荐岗位">
      {state.loading ? (
        <div className="space-y-2">
          {[0, 1].map((i) => (
            <div key={i} className="h-16 animate-pulse rounded-lg bg-hover" />
          ))}
        </div>
      ) : state.err ? (
        <p className="text-2xs text-danger">{state.err}</p>
      ) : state.jobs.length === 0 ? (
        <p className="text-2xs text-faint">没有在招岗位</p>
      ) : (
        <ul className="space-y-2">
          {state.jobs.slice(0, 3).map((j, i) => {
            const key = j.id ?? String(i);
            return (
              <li key={key} className="rounded-lg border border-line p-2.5">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium">{j.title}</div>
                    <div className="truncate text-2xs text-muted">
                      {[j.company, j.salary].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  {j.distance_km != null && <span className="shrink-0 text-2xs font-medium text-muted">{j.distance_km} km</span>}
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <span
                    className={cx(
                      "rounded px-1.5 text-2xs font-medium leading-5",
                      j.remaining == null ? "bg-warn-soft text-warn" : "bg-ok-soft text-ok",
                    )}
                  >
                    {j.remaining == null ? "名额待确认" : `剩 ${j.remaining} 个名额`}
                  </span>
                  {!readOnly && <button
                    className="btn-ghost ml-auto h-7 px-2 text-2xs text-primary hover:text-primary"
                    onClick={() => send(j, key)}
                    disabled={sending !== null}
                  >
                    {sending === key ? <Spinner className="h-3 w-3" /> : sent.has(key) ? <Check className="h-3 w-3" /> : <Send className="h-3 w-3" />}
                    {sent.has(key) ? "已发送" : "发送给骑手"}
                  </button>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {state.note && <p className="mt-2 text-2xs text-faint">{state.note}</p>}
    </section>
  );
}
