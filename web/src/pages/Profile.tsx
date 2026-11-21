// 骑手档案：按 schema 渲染字段、就地编辑、推荐岗位、正文 Markdown
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { CalendarDays, Check, ChevronDown, Copy, Send, X } from "lucide-react";
import { api, ApiError, callTool, emit, platform, type Contact, type FieldSpec } from "../core";
import { Avatar, channelLabel, cx, errText, Markdown, Spinner, Switch, TagInput, toast } from "../ui";

export default function Profile({
  contact,
  onChange,
  onClose,
}: {
  contact: Contact | null;
  onChange: (c: Contact) => void;
  onClose?: () => void;
}) {
  const [queriedJobs, setQueriedJobs] = useState(false);
  const [copied, setCopied] = useState(false);
  if (!contact)
    return (
      <div className="flex h-full items-center justify-center text-muted">
        <Spinner />
      </div>
    );
  const meta = contact.meta;
  const name = String(meta.name ?? contact.id);
  const phone = meta.phone ? String(meta.phone) : "";
  const interviewAt = typeof meta.interview_at === "string" ? meta.interview_at.replace(/^\d{4}-(\d{2})-(\d{2})/, "$1/$2") : "";
  const interviewLocation = typeof meta.interview_location === "string" ? meta.interview_location : "";
  const primaryFields = new Set(["stage", "city", "district", "address", "next_followup"]);
  const renderField = (spec: FieldSpec) => <FieldRow key={spec.name} spec={spec} value={meta[spec.name]} onSave={save} />;

  const save = async (field: string, value: unknown) => {
    const c = await api.patchContact(contact.id, { [field]: value });
    onChange(c);
    emit({ type: "contact", contact_id: contact.id });
  };

  const copy = async () => {
    try {
      await platform().clipboard.writeText(phone);
    } catch {
      return toast("复制失败", "error");
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-start gap-3 border-b border-line px-4 pb-4 pt-4">
        <Avatar name={name} size={44} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-[15px] font-semibold">{name}</h2>
          </div>
          {phone ? (
            <button
              onClick={copy}
              className="group mt-1 flex items-center gap-1 font-mono text-[12.5px] text-muted hover:text-fg"
              aria-label={`复制手机号 ${phone}`}
            >
              {phone}
              {copied ? <Check className="h-3 w-3 text-ok" /> : <Copy className="h-3 w-3 opacity-50 group-hover:opacity-100" />}
            </button>
          ) : (
            <div className="mt-1 text-[12.5px] text-faint">无手机号</div>
          )}
        </div>
        {onClose && (
          <button className="icon-btn -mr-1 -mt-1" onClick={onClose} aria-label="收起骑手档案">
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {(interviewAt || interviewLocation) && <div className="flex items-start gap-2 border-b border-line bg-primary-soft px-4 py-3 text-[13px] text-fg">
          <CalendarDays className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
          <span className="min-w-0 break-words"><strong className="font-semibold">面试</strong> · {[interviewAt, interviewLocation].filter(Boolean).join(" · ")}</span>
        </div>}
        <section className="px-4 py-3" aria-label="档案字段">
          <dl className="space-y-1">{contact.schema.filter((spec) => primaryFields.has(spec.name)).map(renderField)}</dl>
        </section>

        {contact.schema.some((spec) => !primaryFields.has(spec.name)) && <details className="group border-t border-line">
          <summary className="profile-summary">更多档案字段<ChevronDown className="h-4 w-4 text-faint group-open:rotate-180" /></summary>
          <dl className="space-y-1 px-4 pb-3">{contact.schema.filter((spec) => !primaryFields.has(spec.name)).map(renderField)}</dl>
        </details>}
        <details className="group border-t border-line" onToggle={(event) => { if (event.currentTarget.open) setQueriedJobs(true); }}>
          <summary className="profile-summary">推荐岗位<ChevronDown className="h-4 w-4 text-faint group-open:rotate-180" /></summary>
          {queriedJobs && <RecommendedJobs contact={contact} />}
        </details>

        {contact.body.trim() && (
          <details className="group border-t border-line">
            <summary className="profile-summary">
              沟通摘要与变更记录
              <ChevronDown className="h-4 w-4 text-faint group-open:rotate-180" />
            </summary>
            <Markdown text={contact.body} className="px-4 pb-4 text-[13px]" />
          </details>
        )}
      </div>
    </div>
  );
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
    <div className="grid grid-cols-[88px_1fr] items-start gap-2 py-1">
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
      <div className="py-1">
        <Switch checked={!!value} onChange={(v) => commit(v)} label={spec.label} />
      </div>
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
  useEffect(() => {
    if (!focused.current) setV(server);
  }, [server]);

  const done = async () => {
    if (v === server) return;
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
