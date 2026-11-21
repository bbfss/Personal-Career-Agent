// 骑手档案与会话操作
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CalendarDays, Check, Copy, GitMerge, Globe2, Info, MapPin, MessageCircle, Pencil, Phone, Plus, Send, Sparkles, Trash2, X } from "lucide-react";
import { api, ApiError, callTool, emit, platform, type AgentSummary, type Contact, type ConvStatus, type FieldSpec } from "../core";
import { Avatar, channelLabel, cx, errText, go, Markdown, Modal, Spinner, TagInput, toast } from "../ui";

const STATUS = { bot: "AI 接待", human: "人工接管", resolved: "已解决" } as const;
const APPOINTMENT_FIELDS = new Set(["interview_at", "interview_location", "next_followup"]);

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
};

export default function Profile({ contact, onChange, onClose, agents = [], onAssign, onStatus, actionBusy, onMessage, onDelete }: ProfileProps) {
  const [pane, setPane] = useState<"profile" | "assistant">("profile");
  const [queriedJobs, setQueriedJobs] = useState(false);
  const [remove, setRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [draft, setDraft] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [draftError, setDraftError] = useState("");
  const [copied, setCopied] = useState(false);
  const fields = useRef<HTMLDetailsElement>(null);
  const interview = useRef<HTMLDetailsElement>(null);
  const info = useRef<HTMLDetailsElement>(null);
  if (!contact) return <div className="flex h-full items-center justify-center text-muted"><Spinner /></div>;

  const { meta, conversation } = contact;
  const name = String(meta.name ?? contact.id);
  const phone = String(meta.phone ?? "");
  const interviewAt = String(meta.interview_at ?? "");
  const interviewLocation = String(meta.interview_location ?? "");
  const place = [meta.city, meta.district].filter(Boolean).join(" ");
  const fieldGroups = contact.schema.filter((spec) => !APPOINTMENT_FIELDS.has(spec.name) && spec.name !== "tags");
  const owner = agents.find((a) => a.id === conversation.agent_id) ?? agents.find((a) => a.default);
  const show = (target: HTMLDetailsElement | null, focus = false) => {
    if (!target) return;
    target.open = true;
    target.scrollIntoView({ block: "nearest" });
    if (focus) target.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
  };
  const save = async (field: string, value: unknown) => {
    onChange(await api.patchContact(contact.id, { [field]: value }));
    emit({ type: "contact", contact_id: contact.id });
  };
  const render = (spec: FieldSpec) => <FieldRow key={spec.name} spec={spec} value={meta[spec.name]} onSave={save} />;
  const copy = async () => {
    try {
      await platform().clipboard.writeText(phone);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      toast("复制失败", "error");
    }
  };
  const generate = async () => {
    setDrafting(true);
    setDraftError("");
    try { setDraft((await api.agentDraft(contact.id)).draft); }
    catch (error) { setDraftError(errText(error)); }
    finally { setDrafting(false); }
  };
  const deleteContact = async () => {
    setRemoving(true);
    setDeleteError("");
    try {
      await api.deleteContact(contact.id);
      emit({ type: "contact", contact_id: contact.id, deleted: true });
      toast("档案已删除", "ok");
      if (onDelete) onDelete();
      else go("contacts");
    } catch (error) { setDeleteError(errText(error)); }
    finally { setRemoving(false); }
  };

  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="flex items-center gap-2 border-b border-line p-3">
      <div className="segment-control flex-1" role="group" aria-label="详情面板">
        <button aria-pressed={pane === "profile"} onClick={() => setPane("profile")}>档案</button>
        <button aria-pressed={pane === "assistant"} onClick={() => setPane("assistant")}>AI 助手</button>
      </div>
      {onClose && <button className="icon-btn" onClick={onClose} aria-label="关闭详情"><X className="h-4 w-4" /></button>}
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto">
      {pane === "assistant" ? <section className="space-y-4 p-4" aria-label="AI 助手">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">回复草稿</h2>
          <button className="btn-outline" disabled={drafting} onClick={generate}>{drafting ? <Spinner /> : <Sparkles className="h-4 w-4" />}{draft ? "重新生成" : "AI 帮写"}</button>
        </div>
        {draftError && <p className="text-danger" role="alert">{draftError}</p>}
        {draft && <textarea aria-label="回复草稿" className="input min-h-36 resize-y py-2" value={draft} onChange={(e) => setDraft(e.target.value)} />}
        {draft && onMessage && <button className="btn-primary" onClick={() => onMessage(draft)}>放入回复框</button>}
      </section> : <>
        <div className="space-y-3 px-5 pb-5 pt-5">
          <Avatar name={name} size={56} />
          <div>
            <div className="flex items-center gap-1">
              <h2 className="min-w-0 break-words text-[16px] font-semibold">{name}</h2>
              <button className="icon-btn h-7 w-7" onClick={() => show(info.current)} title="会话信息" aria-label="查看会话信息"><Info className="h-4 w-4" /></button>
              <button className="icon-btn h-7 w-7" onClick={() => show(fields.current, true)} title="编辑档案" aria-label="编辑骑手信息"><Pencil className="h-3.5 w-3.5" /></button>
            </div>
            <p className="text-[13px] text-muted">{[meta.stage, meta.intended_job].filter(Boolean).join(" · ")}</p>
          </div>
          <dl className="space-y-2 text-[13px] text-muted">
            {phone && <DetailLine icon={<Phone />} label="手机号"><span className="tabular-nums">{phone}</span>
              <button className="icon-btn h-6 w-6" onClick={copy} aria-label={copied ? "已复制手机号" : "复制手机号"}>{copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}</button>
            </DetailLine>}
            {place && <DetailLine icon={<MapPin />} label="城市和区县">{place}</DetailLine>}
            {!!meta.address && <DetailLine icon={<MapPin />} label="常驻位置">{String(meta.address)}</DetailLine>}
            {conversation.channel && <DetailLine icon={<Globe2 />} label="来源渠道">{channelLabel(conversation.channel)}</DetailLine>}
          </dl>
          <div className="flex gap-2">
            <button className="profile-action" title="发消息" aria-label="发消息" onClick={() => onMessage ? onMessage() : go("inbox", contact.id)}><MessageCircle /></button>
            <button className="profile-action" title="编辑档案" aria-label="编辑档案" onClick={() => show(fields.current, true)}><Pencil /></button>
            <button className="profile-action" title="合并档案" aria-label="合并档案" disabled><GitMerge /></button>
            <button className="profile-action profile-action-danger" title="删除档案" aria-label="删除档案" onClick={() => setRemove(true)}><Trash2 /></button>
          </div>
        </div>
        {(interviewAt || interviewLocation) && <div className="mx-3 mb-3 flex items-start gap-2 rounded-lg border border-line bg-primary-soft p-3 text-[13px]">
          <CalendarDays className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          <div className="min-w-0 flex-1">
            <p className="font-medium">面试安排</p>
            <p className="break-words text-muted">{[interviewAt, interviewLocation].filter(Boolean).join(" · ")}</p>
          </div>
          <button className="text-[13px] text-primary hover:underline" onClick={() => show(interview.current, true)}>修改</button>
        </div>}
        <div className="space-y-2 px-3 pb-5">
          <details className="profile-card group" open>
            <GroupTitle>会话操作</GroupTitle>
            <dl className="space-y-2 px-3 pb-3 text-[13px]">
              <Property label="负责员工">
                {onAssign && agents.length ? <select aria-label="负责的 AI 员工" className="input h-8" disabled={actionBusy}
                  value={owner?.id ?? ""} onChange={(event) => onAssign(event.target.value)}>
                  {!owner && <option value="">未分配</option>}
                  {agents.filter((a) => a.enabled || a.id === owner?.id).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select> : owner?.name ?? conversation.agent_id ?? "未分配"}
              </Property>
              <Property label="接待模式">{conversation.status === "resolved" ? "—" : conversation.status === "bot" ? "AI" : "人工"}</Property>
              <Property label="状态">
                {onStatus ? <select aria-label="状态" className="input h-8" value={conversation.status} disabled={actionBusy}
                  onChange={(event) => onStatus(event.target.value as ConvStatus)}>
                  {Object.entries(STATUS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select> : STATUS[conversation.status]}
              </Property>
              {contact.schema.filter((spec) => spec.name === "tags").map(render)}
            </dl>
          </details>
          <details className="profile-card group" ref={interview}>
            <GroupTitle>面试安排</GroupTitle>
            <dl className="space-y-1 px-3 pb-3">{contact.schema.filter((spec) => APPOINTMENT_FIELDS.has(spec.name)).map(render)}</dl>
          </details>
          <details className="profile-card group" ref={fields}>
            <GroupTitle>骑手信息</GroupTitle>
            <dl className="space-y-1 px-3 pb-3">{fieldGroups.map(render)}</dl>
          </details>
          <details className="profile-card group" onToggle={(event) => { if (event.currentTarget.open) setQueriedJobs(true); }}>
            <GroupTitle>推荐岗位</GroupTitle>
            {queriedJobs && <RecommendedJobs contact={contact} />}
          </details>
          <details className="profile-card group" ref={info}>
            <GroupTitle>会话信息</GroupTitle>
            <dl className="space-y-2 px-3 pb-3 text-[13px]">
              <Property label="渠道">{channelLabel(conversation.channel)}</Property>
              {contact.started_at != null && <Property label="开始时间">{new Date(contact.started_at * 1000).toLocaleString("zh-CN", { hour12: false })}</Property>}
              {owner && <Property label="负责员工">{owner.name}</Property>}
              {contact.last_ai?.model && <Property label="实际模型">{contact.last_ai.model}</Property>}
              {contact.last_ai?.lora && <Property label="LoRA">{contact.last_ai.lora}</Property>}
            </dl>
          </details>
          <details className="profile-card group">
            <GroupTitle>历史与变更记录</GroupTitle>
            {contact.body.trim() ? <Markdown text={contact.body} className="px-3 pb-3 text-[13px]" />
              : <p className="px-3 pb-3 text-[13px] text-muted">暂无记录</p>}
          </details>
        </div>
      </>}
    </div>
    <Modal open={remove} onClose={() => !removing && setRemove(false)} title={`删除 ${name} 的档案？`}>
      <p className="text-muted">该骑手的档案、聊天和内部备注将被永久删除。</p>
      {deleteError && <p className="mt-2 text-danger" role="alert">{deleteError}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <button className="btn-ghost" disabled={removing} onClick={() => setRemove(false)}>取消</button>
        <button className="btn-danger" disabled={removing} onClick={deleteContact}>{removing && <Spinner />}确认删除</button>
      </div>
    </Modal>
  </div>;
}

function DetailLine({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return <div className="flex items-start gap-2">
    <dt className="mt-0.5 shrink-0 [&_svg]:h-4 [&_svg]:w-4"><span className="sr-only">{label}</span><span aria-hidden className="contents">{icon}</span></dt>
    <dd className="flex min-w-0 items-center gap-1 break-words">{children}</dd>
  </div>;
}

function GroupTitle({ children }: { children: ReactNode }) {
  return <summary className="profile-summary">
    {children}<Plus className="h-4 w-4 shrink-0 text-primary group-open:rotate-45" aria-hidden />
  </summary>;
}

function Property({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid grid-cols-[78px_1fr] items-center gap-2">
    <dt className="text-muted">{label}</dt><dd className="min-w-0 break-words">{children}</dd>
  </div>;
}

// ---------------------------------------------------------------- 字段

const FieldRow = memo(function FieldRow({
  spec,
  value,
  onSave,
}: {
  spec: FieldSpec;
  value: unknown;
  onSave: (field: string, value: unknown) => Promise<void>;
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
    <div className="grid grid-cols-[78px_1fr] items-start gap-2 py-1">
      <dt className="pt-1.5 text-[12.5px] text-muted">{spec.label}</dt>
      <dd className="min-w-0">
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Editor spec={spec} value={value} commit={commit} invalid={!!err} />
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

function RecommendedJobs({ contact }: { contact: Contact }) {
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
    setState((s) => ({ ...s, loading: true, err: undefined }));
    const args: Record<string, unknown> = { limit: 3 };
    if (address) args.near = address;
    if (city) args.city = city;
    callTool("check_job_available", args, contact.id)
      .then((r) => {
        if (!alive) return;
        if (!r.ok) setState({ loading: false, jobs: [], err: r.error || "查询失败" });
        else setState({ loading: false, ...pickJobs(r.result) });
      })
      .catch((e) => alive && setState({ loading: false, jobs: [], err: errText(e) }));
    return () => {
      alive = false;
    };
  }, [address, city, contact.id]);

  const send = async (j: JobHit, key: string) => {
    setSending(key);
    try {
      const r = await callTool("send_message", { text: summary(j) }, contact.id);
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
                  <button
                    className="btn-ghost ml-auto h-7 px-2 text-2xs text-primary hover:text-primary"
                    onClick={() => send(j, key)}
                    disabled={sending !== null}
                  >
                    {sending === key ? <Spinner className="h-3 w-3" /> : sent.has(key) ? <Check className="h-3 w-3" /> : <Send className="h-3 w-3" />}
                    {sent.has(key) ? "已发送" : "发送给骑手"}
                  </button>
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
