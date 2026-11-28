// 骑手档案与会话操作
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Calendar, CalendarDays, Check, ChevronDown, ChevronRight, Copy, Ellipsis, ExternalLink, Info, Pencil, Send, Sparkles, Trash2, X } from "lucide-react";
import { ApiError, platform, useClient, useDeviceConn, useDeviceKey, type AgentSummary, type Contact, type ConvStatus, type DeviceConn, type FieldSpec } from "../core";
import { Avatar, channelLabel, cx, errText, go, href, Markdown, Modal, Popover, Spinner, TagInput, toast } from "../ui";

const STATUS = { bot: "AI 接待", draft: "人机交互", human: "人工接管", resolved: "已解决" } as const;
const STATUS_TONE: Record<ConvStatus, Tone> = { bot: "blue", draft: "blue", human: "warn", resolved: "ok" };
/** 会话状态显示规则：有未处理的转人工请求才是「待人工」（醒目）；已有人接手是「人工接管」（较安静） */
export function convStatus(status: ConvStatus, openHandoff: boolean): { label: string; tone: Tone } {
  return openHandoff ? { label: "待人工", tone: "danger" } : { label: STATUS[status], tone: STATUS_TONE[status] };
}
const APPOINTMENT_FIELDS = new Set(["interview_at", "interview_location"]);
const PRIMARY_FIELDS = new Set(["stage", "city", "district", "address", "next_followup"]);
// 关键信息栏标签列只有 76px，长标签用短名显示（读屏仍用完整标签）
const SHORT_LABEL: Record<string, string> = { address: "常驻位置", interview_at: "时间", interview_location: "地点" };

export type Tone = "blue" | "warn" | "danger" | "ok" | "gray";
const TONE: Record<Tone, string> = {
  blue: "bg-primary-soft text-primary",
  warn: "bg-warn-soft text-warn",
  danger: "bg-danger-soft text-danger",
  ok: "bg-ok-soft text-ok",
  gray: "bg-select text-muted",
};
export const stageTone = (stage: string): Tone => stage === "已入职" ? "ok" : stage === "不合适" || stage === "流失" ? "gray" : "blue";

// 值单元格：28px 行高，悬停浅底，左侧负边距让文字与标签列对齐
const CELL = "group/cell -ml-2 flex min-h-7 w-[calc(100%+0.5rem)] min-w-0 items-center rounded-md px-2 text-[13px] transition-colors [@media(pointer:coarse)]:min-h-11";
const CELL_HOVER = "hover:bg-hover";
const QUICK = "inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[7px] border border-line px-1.5 text-[12px] text-muted transition-colors hover:bg-hover hover:text-fg [@media(pointer:coarse)]:min-h-11";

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
  const [jobCount, setJobCount] = useState<number | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [menu, setMenu] = useState(false);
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
  const contactId = contact?.id;
  useEffect(() => setJobCount(null), [contactId]);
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
  const message = !readOnly || !onMessage;
  const agentOptions = agents.filter((a) => a.enabled || a.id === owner?.id);
  const status = convStatus(conversation.status, (contact.handoffs?.length ?? 0) > 0);

  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="flex h-[52px] shrink-0 items-center gap-1 border-b border-line pl-3 pr-2.5">
      <div className="flex flex-1 items-center gap-1" role="group" aria-label="详情面板">
        {([["profile", "档案"], ["assistant", "AI 助手"]] as const).map(([id, label]) => (
          <button key={id} className="flex h-[26px] items-center rounded-md px-2.5 text-[12px] text-muted transition-colors hover:text-fg aria-pressed:bg-select aria-pressed:font-medium aria-pressed:text-fg [@media(pointer:coarse)]:min-h-11"
            aria-pressed={pane === id} onClick={() => setPane(id)}>{label}</button>
        ))}
      </div>
      {onClose && <button className="icon-btn h-7 w-7" onClick={onClose} aria-label="关闭详情"><X className="h-4 w-4" /></button>}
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
        <div className="flex items-center gap-3 px-4 pb-3.5 pt-[18px]">
          <Avatar name={name} size={40} device={device} />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[15px] font-semibold leading-5" title={name}>{name}</h2>
            <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[12px] leading-4 text-faint">
              {phone
                ? <button className="group flex min-w-0 items-center gap-1 font-mono text-muted hover:text-fg" onClick={copy}
                    aria-label={copied ? "已复制手机号" : `复制手机号 ${phone}`}>
                    <span className="truncate">{phone}</span>{copied ? <Check className="h-3 w-3 shrink-0 text-ok" /> : <Copy className="h-3 w-3 shrink-0 opacity-50 group-hover:opacity-100" />}
                  </button>
                : <span className="shrink-0">无手机号</span>}
              <span aria-hidden>·</span>
              <span className="truncate">{channelLabel(conversation.channel)}</span>
            </div>
          </div>
          <div className="relative shrink-0">
            <button className="icon-btn h-7 w-7" aria-label="更多操作" title="更多操作" aria-haspopup="menu" aria-expanded={menu}
              onClick={() => setMenu((open) => !open)}><Ellipsis className="h-4 w-4" /></button>
            <Popover open={menu} onClose={() => setMenu(false)} className="right-0 top-8 w-40">
              <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setMenu(false); show(info.current); }}>
                <Info className="h-4 w-4 text-muted" />会话信息
              </button>
              {!readOnly && <button className="popover-action text-danger" role="menuitem" tabIndex={-1} onClick={() => { setMenu(false); setRemove(true); }}>
                <Trash2 className="h-4 w-4" />删除档案
              </button>}
            </Popover>
          </div>
        </div>
        <div className="flex gap-1.5 px-4 pb-3.5 [container-type:inline-size]">
          {message && <button className={QUICK} onClick={() => onMessage ? onMessage() : go("inbox", contact.id, device)}>
            <Send className="h-3.5 w-3.5 shrink-0 [@container(max-width:250px)]:hidden" aria-hidden /><span className="truncate">{readOnly ? "查看会话" : "发消息"}</span>
          </button>}
          {!readOnly && <button className={QUICK} onClick={() => show(fields.current, true)}>
            <Pencil className="h-3.5 w-3.5 shrink-0 [@container(max-width:250px)]:hidden" aria-hidden /><span className="truncate">编辑</span>
          </button>}
          {onMessage && <a className={QUICK} href={href("contacts", contact.id, device)}>
            <ExternalLink className="h-3.5 w-3.5 shrink-0 [@container(max-width:250px)]:hidden" aria-hidden /><span className="truncate">完整档案</span>
          </a>}
        </div>
        {(interviewAt || interviewLocation) && <div className="mx-4 mb-3.5 flex items-start gap-2 rounded-lg bg-primary-soft px-3 py-2 text-[12px] leading-5">
          <CalendarDays className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
          <p className="min-w-0 flex-1 break-words"><strong className="font-semibold">面试</strong> · {[interviewAt, interviewLocation].filter(Boolean).join(" · ")}</p>
          {!readOnly && <button className="shrink-0 rounded text-primary hover:underline" onClick={() => show(interview.current, true)}>修改</button>}
        </div>}
        <Section title="关键信息" label="档案字段">
          <dl className="space-y-0.5">
            {contact.schema.filter((spec) => PRIMARY_FIELDS.has(spec.name)).map(render)}
            {tags && render(tags)}
          </dl>
        </Section>
        <Section title="会话" label="会话操作">
          <dl className="space-y-0.5">
            <Property label="负责员工">
              {agents.length && !readOnly
                ? <SelectCell label="负责的 AI 员工" value={owner?.id ?? ""} disabled={busy} onChange={assignAgent} chevron
                    options={[...(owner ? [] : [["", "未分配"] as [string, string]]), ...agentOptions.map((a) => [a.id, a.name] as [string, string])]}>
                    <AgentLabel agent={owner} device={device} />
                  </SelectCell>
                : <div className={CELL}><AgentLabel agent={owner} device={device} /></div>}
            </Property>
            <Property label="状态">
              {onStatus && !readOnly
                ? <SelectCell label="状态" value={conversation.status} disabled={busy} onChange={(value) => onStatus(value as ConvStatus)}
                    options={Object.entries(STATUS)} chevron>
                    <Pill tone={status.tone}>{status.label}</Pill>
                  </SelectCell>
                : <div className={CELL}><Pill tone={status.tone}>{status.label}</Pill></div>}
            </Property>
          </dl>
        </Section>
        <div className="border-t border-line py-1 pb-4">
          <details className="group" ref={interview}>
            <GroupTitle hint={interviewAt || interviewLocation ? interviewAt || interviewLocation : "未安排"}>面试安排</GroupTitle>
            <dl className="space-y-0.5 px-4 pb-3">{contact.schema.filter((spec) => APPOINTMENT_FIELDS.has(spec.name)).map(render)}</dl>
          </details>
          <details className="group" onToggle={(event) => { if (event.currentTarget.open) setQueriedJobs(true); }}>
            <GroupTitle hint={jobCount == null ? undefined : String(jobCount)}>推荐岗位</GroupTitle>
            {queriedJobs && <RecommendedJobs contact={contact} readOnly={readOnly} onCount={setJobCount} />}
          </details>
          <details className="group" ref={fields}>
            <GroupTitle>更多档案字段</GroupTitle>
            <dl className="space-y-0.5 px-4 pb-3">{fieldGroups.map(render)}</dl>
          </details>
          <details className="group" ref={info}>
            <GroupTitle hint={channelLabel(conversation.channel)}>会话信息</GroupTitle>
            <dl className="space-y-0.5 px-4 pb-3">
              <Property label="渠道"><div className={CELL}>{channelLabel(conversation.channel)}</div></Property>
              {contact.started_at != null && <Property label="开始时间"><div className={cx(CELL, "tabular-nums")}>{new Date(contact.started_at * 1000).toLocaleString("zh-CN", { hour12: false })}</div></Property>}
              {contact.last_ai?.model && <Property label="实际模型"><div className={cx(CELL, "break-all")}>{contact.last_ai.model}</div></Property>}
              {contact.last_ai?.lora && <Property label="LoRA"><div className={cx(CELL, "break-all")}>{contact.last_ai.lora}</div></Property>}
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

function Section({ title, label, children }: { title: string; label: string; children: ReactNode }) {
  return <section className="border-t border-line px-4 pb-3 pt-3" aria-label={label}>
    <h3 className="mb-1.5 text-[11px] font-medium leading-4 text-faint">{title}</h3>
    {children}
  </section>;
}

function GroupTitle({ children, hint }: { children: ReactNode; hint?: string }) {
  return <summary className="flex h-[34px] cursor-pointer list-none items-center gap-1.5 px-4 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden [@media(pointer:coarse)]:min-h-11">
    <span className="shrink-0">{children}</span>
    {hint && <span className="min-w-0 truncate text-[12px] text-faint">{hint}</span>}
    <ChevronRight className="ml-auto h-3.5 w-3.5 shrink-0 text-faint transition-transform group-open:rotate-90" aria-hidden />
  </summary>;
}

function Property({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid grid-cols-[76px_minmax(0,1fr)] items-start gap-x-2">
    <dt className="flex min-h-7 items-center text-[12px] text-faint [@media(pointer:coarse)]:min-h-11">{label}</dt>
    <dd className="min-w-0">{children}</dd>
  </div>;
}

export function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={cx("inline-flex h-[18px] max-w-full items-center truncate rounded-full px-1.5 text-[11px] font-medium leading-none", TONE[tone])}>{children}</span>;
}

function AgentLabel({ agent, device }: { agent?: AgentSummary; device: ReturnType<typeof useDeviceKey> }) {
  if (!agent) return <span className="text-faint">未分配</span>;
  return <span className="flex min-w-0 items-center gap-1.5">
    <Avatar name={agent.name} image={agent.avatar} size={18} device={device} />
    <span className="truncate">{agent.name}</span>
  </span>;
}

// 原生 select 透明覆盖在展示内容上：外观是 pill/文字，交互与读屏仍是原生下拉
function SelectCell({ label, value, options, onChange, disabled, invalid, chevron, children }: {
  label: string;
  value: string;
  options: [string, string][];
  onChange: (value: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  /** 常显下拉箭头，让可改的行一眼可点 */
  chevron?: boolean;
  children: ReactNode;
}) {
  return <div className={cx(CELL, "relative gap-1", !disabled && CELL_HOVER, disabled && "opacity-60",
    "has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary/60",
    invalid && "ring-1 ring-danger")}>
    <span className="flex min-w-0 flex-1 items-center">{children}</span>
    <ChevronDown className={cx("h-3.5 w-3.5 shrink-0 text-faint transition-opacity", !chevron && "opacity-0 group-hover/cell:opacity-100")} aria-hidden />
    <select aria-label={label} aria-invalid={invalid || undefined} disabled={disabled} value={value} onChange={(event) => onChange(event.target.value)}
      className="absolute inset-0 h-full w-full cursor-pointer appearance-none text-[16px] opacity-0 disabled:cursor-default">
      {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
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

  return (
    <div className="grid grid-cols-[76px_minmax(0,1fr)] items-start gap-x-2">
      <dt className="flex min-h-7 items-center text-[12px] leading-4 text-faint [@media(pointer:coarse)]:min-h-11" title={spec.label}>
        {SHORT_LABEL[spec.name] ?? spec.label}
      </dt>
      <dd className="min-w-0">
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Editor spec={readOnly ? { ...spec, editable: false } : spec} value={value} commit={commit} invalid={!!err} />
          </div>
          {saving ? <Spinner className="h-3 w-3 shrink-0 text-faint" /> : ok ? <Check className="h-3 w-3 shrink-0 text-ok" /> : null}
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

const EMPTY = "未填写";
const isEmpty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

function display(spec: FieldSpec, v: unknown): string {
  if (isEmpty(v)) return EMPTY;
  if (spec.type === "bool") return v ? "是" : "否";
  if (spec.type === "list") return Array.isArray(v) ? v.join("、") : String(v);
  if (spec.type === "date") return formatDate(String(v));
  if (spec.name === "channel") return channelLabel(String(v));
  return String(v);
}

function formatDate(value: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return value;
  const [, y, mo, d] = m;
  const md = `${Number(mo)}月${Number(d)}日`;
  return Number(y) === new Date().getFullYear() ? md : `${y}年${md}`;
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
  const empty = isEmpty(value);
  if (!spec.editable) {
    if (spec.name === "stage" && !empty) return <div className={CELL}><Pill tone={stageTone(String(value))}>{String(value)}</Pill></div>;
    if (spec.type === "list" && !empty && Array.isArray(value))
      return <div className={cx(CELL, "flex-wrap gap-1 py-1")}>{value.map((t) => <Chip key={String(t)}>{String(t)}</Chip>)}</div>;
    return <div className={cx(CELL, empty && "text-faint")} title={display(spec, value)}><span className="truncate">{display(spec, value)}</span></div>;
  }

  if (spec.type === "bool")
    return (
      <SelectCell label={spec.label} invalid={invalid} value={value == null ? "" : String(value)}
        onChange={(v) => commit(v === "" ? null : v === "true")}
        options={[["", EMPTY], ["true", "是"], ["false", "否"]]}>
        <span className={cx("truncate", empty && "text-faint")}>{display(spec, value)}</span>
      </SelectCell>
    );

  if (spec.type === "enum")
    return (
      <SelectCell label={spec.label} invalid={invalid} value={value == null ? "" : String(value)}
        onChange={(v) => commit(v || null)}
        options={[["", EMPTY], ...(spec.options ?? []).map((o) => [o, spec.name === "channel" ? channelLabel(o) : o] as [string, string])]}>
        {spec.name === "stage" && !empty
          ? <Pill tone={stageTone(String(value))}>{String(value)}</Pill>
          : <span className={cx("truncate", empty && "text-faint")}>{display(spec, value)}</span>}
      </SelectCell>
    );

  if (spec.type === "list")
    return (
      <div className={cx(
        "flex min-h-7 items-center py-[3px] [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-0 [&>div]:min-h-0",
        // 复用 TagInput 的输入/删除行为，只调整外观：已有标签为小 chip，输入框为虚线「+ 添加」
        "[&>div>span]:min-h-[22px] [&>div>span]:rounded-md [&>div>span]:text-[12px]",
        "[&_input]:h-[22px] [&_input]:w-[60px] [&_input]:min-w-0 [&_input]:flex-none [&_input]:rounded-md [&_input]:border [&_input]:border-dashed [&_input]:border-line [&_input]:bg-transparent [&_input]:px-2 [&_input]:text-[12px] [&_input]:transition-[width]",
        "[&_input:hover]:bg-hover [&_input:focus]:w-28 [&_input:focus]:border-solid [&_input:focus]:border-primary/60 [&_input:focus]:bg-panel [&_input:focus]:outline-none",
        // 触屏：44px 触控目标与 16px 字号（防 iOS 缩放）
        "[@media(pointer:coarse)]:[&_input]:h-11 [@media(pointer:coarse)]:[&_input]:w-24 [@media(pointer:coarse)]:[&_input]:text-[16px]",
      )}>
        <TagInput
          label={spec.label}
          placeholder="+ 添加"
          value={Array.isArray(value) ? value.map(String) : []}
          onChange={(v) => commit(v)}
          inline
        />
      </div>
    );

  if (spec.type === "date") return <DateEditor spec={spec} value={value} commit={commit} invalid={invalid} />;

  return <TextEditor spec={spec} value={value} commit={commit} invalid={invalid} />;
}

function Chip({ children }: { children: ReactNode }) {
  return <span className="inline-flex h-[22px] max-w-full items-center truncate rounded-md bg-hover px-2 text-[12px] text-fg">{children}</span>;
}

// 未设置时显示「设置日期」按钮，点开再出现原生日期输入并尝试直接弹出选择器
function DateEditor({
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
  const [editing, setEditing] = useState(false);
  const [v, setV] = useState(server);
  const input = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  useEffect(() => {
    if (!editing) setV(server);
  }, [server, editing]);
  useEffect(() => {
    const el = input.current;
    if (!editing || !el) return;
    el.focus();
    try { el.showPicker?.(); } catch { /* 浏览器不支持或缺少用户手势时，保留可键盘输入的日期框 */ }
  }, [editing]);

  if (!editing)
    return (
      <button type="button" className={cx(CELL, CELL_HOVER, "gap-1.5 text-left", !server && "text-faint", invalid && "ring-1 ring-danger")}
        aria-label={`${spec.label}：${server ? formatDate(server) : "未设置"}`} onClick={() => setEditing(true)}>
        <Calendar className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
        <span className="truncate">{server ? formatDate(server) : "设置日期"}</span>
      </button>
    );

  return (
    <input
      ref={input}
      aria-label={spec.label}
      aria-invalid={invalid || undefined}
      type="date"
      className={cx("input -ml-2 h-7 w-[calc(100%+0.5rem)] px-2", invalid && "border-danger focus:border-danger")}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        setEditing(false);
        if (cancelled.current) {
          cancelled.current = false;
          return;
        }
        if (v !== server) void commit(v || null);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") {
          e.preventDefault();
          cancelled.current = true;
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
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
      type="text"
      inputMode={spec.type === "int" ? "numeric" : undefined}
      className={cx(
        "input -ml-2 h-7 w-[calc(100%+0.5rem)] border-transparent bg-transparent px-2 placeholder:text-faint hover:bg-hover focus:bg-panel",
        invalid && "border-danger focus:border-danger",
      )}
      placeholder={EMPTY}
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

function RecommendedJobs({ contact, readOnly, onCount }: { contact: Contact; readOnly?: boolean; onCount?: (count: number) => void }) {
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
        else {
          const picked = pickJobs(r.result);
          setState({ loading: false, ...picked });
          onCount?.(Math.min(picked.jobs.length, 3));
        }
      })
      .catch((e) => current() && setState({ loading: false, jobs: [], err: errText(e) }));
    return () => {
      alive = false;
    };
  }, [address, city, contact.id, client, conn, conn?.generation]); // eslint-disable-line react-hooks/exhaustive-deps -- onCount 只回报结果，不触发重查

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
