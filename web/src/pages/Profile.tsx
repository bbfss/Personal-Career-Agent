// 骑手档案与会话操作（Chatwoot Contact 面板风格）
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Building2,
  CalendarDays,
  Check,
  Copy,
  ExternalLink,
  GitMerge,
  Globe2,
  Info,
  MapPin,
  MessageCircle,
  Pencil,
  Phone,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  ApiError,
  callTool,
  emit,
  platform,
  type AgentSummary,
  type Contact,
  type ConvStatus,
  type FieldSpec,
} from "../core";
import { Avatar, channelLabel, cx, errText, go, href, Markdown, Modal, Spinner, TagInput, Tip, toast } from "../ui";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

const STATUS = { bot: "AI 接待", human: "人工接管", resolved: "已解决" } as const;
const APPOINTMENT_FIELDS = new Set(["interview_at", "interview_location", "next_followup"]);
const EMPTY_SENTINEL = "__empty__";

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

export default function Profile({
  contact,
  onChange,
  onClose,
  agents = [],
  onAssign,
  onStatus,
  actionBusy,
  onMessage,
  onDelete,
}: ProfileProps) {
  const [pane, setPane] = useState<"profile" | "assistant">("profile");
  const [openGroups, setOpenGroups] = useState<string[]>(["actions"]);
  const [queriedJobs, setQueriedJobs] = useState(false);
  const [remove, setRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [draft, setDraft] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [draftError, setDraftError] = useState("");
  const [copied, setCopied] = useState(false);
  const groupRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (openGroups.includes("jobs")) setQueriedJobs(true);
  }, [openGroups]);

  if (!contact) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <Spinner />
      </div>
    );
  }

  const { meta, conversation } = contact;
  const name = String(meta.name ?? contact.id);
  const phone = String(meta.phone ?? "");
  const interviewAt = String(meta.interview_at ?? "");
  const interviewLocation = String(meta.interview_location ?? "");
  const place = [meta.city, meta.district].filter(Boolean).join(" ");
  const subtitle = [meta.stage, meta.intended_job].filter(Boolean).join(" · ");
  const fieldGroups = contact.schema.filter((spec) => !APPOINTMENT_FIELDS.has(spec.name) && spec.name !== "tags");
  const owner = agents.find((a) => a.id === conversation.agent_id) ?? agents.find((a) => a.default);

  const openSection = (key: string, focus = false) => {
    setPane("profile");
    setOpenGroups((prev) => (prev.includes(key) ? prev : [...prev, key]));
    requestAnimationFrame(() => {
      const el = groupRefs.current[key];
      el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      if (focus) el?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
    });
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
    try {
      setDraft((await api.agentDraft(contact.id)).draft);
    } catch (error) {
      setDraftError(errText(error));
    } finally {
      setDrafting(false);
    }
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
    } catch (error) {
      setDeleteError(errText(error));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {/* 顶部 Contact | Copilot 风格分段切换（无多余分隔线，对齐 Chatwoot） */}
      <div className="flex shrink-0 items-center gap-2 px-4 pb-1 pt-3.5">
        <Tabs value={pane} onValueChange={(v) => setPane(v as "profile" | "assistant")} className="min-w-0 flex-1">
          <TabsList aria-label="详情面板">
            <TabsTrigger value="profile">档案</TabsTrigger>
            <TabsTrigger value="assistant">AI 助手</TabsTrigger>
          </TabsList>
        </Tabs>
        {onClose && (
          <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="关闭详情">
            <X strokeWidth={1.75} />
          </Button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {pane === "assistant" ? (
          <section className="flex flex-col gap-4 p-5" aria-label="AI 助手">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[15px] font-semibold text-foreground">回复草稿</h2>
              <Button variant="secondary" size="sm" disabled={drafting} onClick={generate}>
                {drafting ? <Spinner className="size-3.5" /> : <Sparkles strokeWidth={1.75} />}
                {draft ? "重新生成" : "AI 帮写"}
              </Button>
            </div>
            {draftError && (
              <p className="text-[13px] text-destructive-text" role="alert">
                {draftError}
              </p>
            )}
            {draft ? (
              <>
                <Textarea
                  aria-label="回复草稿"
                  className="min-h-40 resize-y"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
                {onMessage && (
                  <Button variant="default" className="self-start" onClick={() => onMessage(draft)}>
                    放入回复框
                  </Button>
                )}
              </>
            ) : (
              <div className="rounded-xl border border-border bg-muted/35 p-4 text-[13.5px] leading-relaxed text-muted-foreground">
                点击「AI 帮写」，根据当前对话与骑手档案生成可直接修改的回复草稿。
              </div>
            )}
          </section>
        ) : (
          <>
            {/* 头部个人资料区：大头像 + 姓名/ⓘ/外链 + 副标题 + 信息行 + 圆角方形图标操作 */}
            <div className="flex flex-col gap-3.5 px-5 pb-5 pt-5">
              <Avatar name={name} size={60} />

              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-1">
                  <h2 className="min-w-0 break-words text-[18px] font-semibold leading-snug tracking-tight text-foreground">
                    {name}
                  </h2>
                  <Tip label="查看会话信息">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => openSection("info")}
                      aria-label="查看会话信息"
                    >
                      <Info strokeWidth={1.75} />
                    </Button>
                  </Tip>
                  <Tip label="打开骑手档案">
                    <Button variant="ghost" size="icon-xs" asChild aria-label="打开骑手档案">
                      <a href={href("contacts", contact.id)}>
                        <ExternalLink strokeWidth={1.75} />
                      </a>
                    </Button>
                  </Tip>
                </div>
                {subtitle && <p className="text-[14px] text-muted-foreground">{subtitle}</p>}
              </div>

              <dl className="flex flex-col gap-2.5 text-[14px] text-muted-foreground">
                {phone && (
                  <DetailLine icon={<Phone strokeWidth={1.75} />} label="手机号">
                    <span className="tabular-nums text-foreground/90">{phone}</span>
                    <Tip label={copied ? "已复制" : "复制手机号"}>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => void copy()}
                        aria-label={copied ? "已复制手机号" : "复制手机号"}
                      >
                        {copied ? <Check className="text-success-text" /> : <Copy strokeWidth={1.75} />}
                      </Button>
                    </Tip>
                  </DetailLine>
                )}
                {place && (
                  <DetailLine icon={<MapPin strokeWidth={1.75} />} label="城市和区县">
                    {place}
                  </DetailLine>
                )}
                {!!meta.address && (
                  <DetailLine icon={<Building2 strokeWidth={1.75} />} label="常驻位置">
                    {String(meta.address)}
                  </DetailLine>
                )}
                {conversation.channel && (
                  <DetailLine icon={<Globe2 strokeWidth={1.75} />} label="来源渠道">
                    {channelLabel(conversation.channel)}
                  </DetailLine>
                )}
              </dl>

              {/* Chatwoot 风格圆角方形图标操作行 */}
              <div className="flex items-center gap-2.5 pt-1">
                <Tip label="发消息">
                  <Button
                    variant="secondary"
                    size="icon"
                    aria-label="发消息"
                    onClick={() => (onMessage ? onMessage() : go("inbox", contact.id))}
                  >
                    <MessageCircle strokeWidth={1.75} />
                  </Button>
                </Tip>
                <Tip label="编辑档案">
                  <Button
                    variant="secondary"
                    size="icon"
                    aria-label="编辑档案"
                    onClick={() => openSection("fields", true)}
                  >
                    <Pencil strokeWidth={1.75} />
                  </Button>
                </Tip>
                <Tip label="合并档案">
                  <Button variant="secondary" size="icon" aria-label="合并档案" disabled>
                    <GitMerge strokeWidth={1.75} />
                  </Button>
                </Tip>
                <Tip label="删除档案">
                  <Button
                    variant="destructive"
                    size="icon"
                    aria-label="删除档案"
                    onClick={() => setRemove(true)}
                  >
                    <Trash2 strokeWidth={1.75} />
                  </Button>
                </Tip>
              </div>
            </div>

            {/* 已确认面试摘要卡 */}
            {(interviewAt || interviewLocation) && (
              <div className="mx-4 mb-3 flex items-start gap-2.5 rounded-xl border border-primary/15 bg-primary-soft/55 px-3.5 py-2.5 text-[14px]">
                <CalendarDays className="mt-0.5 size-4 shrink-0 text-primary-text" strokeWidth={1.75} />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-foreground">面试安排</p>
                  <p className="mt-0.5 break-words text-[13.5px] text-muted-foreground">
                    {[interviewAt, interviewLocation].filter(Boolean).join(" · ")}
                  </p>
                </div>
                <Button
                  variant="link"
                  size="sm"
                  className="h-auto px-0 py-0 text-[13.5px]"
                  onClick={() => openSection("interview", true)}
                >
                  修改
                </Button>
              </div>
            )}

            {/* Chatwoot 独立圆角折叠卡片组（shadcn Accordion） */}
            <div className="px-4 pb-6">
              <Accordion type="multiple" value={openGroups} onValueChange={setOpenGroups}>
                <AccordionItem value="actions" ref={(el) => { groupRefs.current.actions = el; }}>
                  <AccordionTrigger>会话操作</AccordionTrigger>
                  <AccordionContent>
                    <dl className="flex flex-col gap-3 text-[14px]">
                      <Property label="负责员工">
                        {onAssign && agents.length ? (
                          <Select
                            value={owner?.id ?? EMPTY_SENTINEL}
                            disabled={actionBusy}
                            onValueChange={(v) => { if (v !== EMPTY_SENTINEL) onAssign(v); }}
                          >
                            <SelectTrigger size="sm" aria-label="负责的 AI 员工">
                              <SelectValue placeholder="未分配" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {!owner && <SelectItem value={EMPTY_SENTINEL}>未分配</SelectItem>}
                                {agents
                                  .filter((a) => a.enabled || a.id === owner?.id)
                                  .map((a) => (
                                    <SelectItem key={a.id} value={a.id}>
                                      {a.name}
                                    </SelectItem>
                                  ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        ) : (
                          <span>{owner?.name ?? conversation.agent_id ?? "未分配"}</span>
                        )}
                      </Property>
                      <Property label="接待模式">
                        <span className="text-foreground">
                          {conversation.status === "resolved" ? "—" : conversation.status === "bot" ? "AI" : "人工"}
                        </span>
                      </Property>
                      <Property label="状态">
                        {onStatus ? (
                          <Select
                            value={conversation.status}
                            disabled={actionBusy}
                            onValueChange={(v) => onStatus(v as ConvStatus)}
                          >
                            <SelectTrigger size="sm" aria-label="状态">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {Object.entries(STATUS).map(([value, label]) => (
                                  <SelectItem key={value} value={value}>
                                    {label}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        ) : (
                          <span>{STATUS[conversation.status]}</span>
                        )}
                      </Property>
                      {contact.schema.filter((spec) => spec.name === "tags").map(render)}
                    </dl>
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem value="interview" ref={(el) => { groupRefs.current.interview = el; }}>
                  <AccordionTrigger>面试安排</AccordionTrigger>
                  <AccordionContent>
                    <dl className="flex flex-col gap-1.5">
                      {contact.schema.filter((spec) => APPOINTMENT_FIELDS.has(spec.name)).map(render)}
                    </dl>
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem value="fields" ref={(el) => { groupRefs.current.fields = el; }}>
                  <AccordionTrigger>骑手信息</AccordionTrigger>
                  <AccordionContent>
                    <dl className="flex flex-col gap-1.5">{fieldGroups.map(render)}</dl>
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem value="jobs" ref={(el) => { groupRefs.current.jobs = el; }}>
                  <AccordionTrigger>推荐岗位</AccordionTrigger>
                  <AccordionContent>
                    {queriedJobs && <RecommendedJobs contact={contact} />}
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem value="info" ref={(el) => { groupRefs.current.info = el; }}>
                  <AccordionTrigger>会话信息</AccordionTrigger>
                  <AccordionContent>
                    <dl className="flex flex-col gap-2.5 text-[14px]">
                      <Property label="渠道">{channelLabel(conversation.channel)}</Property>
                      {contact.started_at != null && (
                        <Property label="开始时间">
                          <span className="tabular-nums">
                            {new Date(contact.started_at * 1000).toLocaleString("zh-CN", { hour12: false })}
                          </span>
                        </Property>
                      )}
                      {owner && <Property label="负责员工">{owner.name}</Property>}
                      {contact.last_ai?.model && <Property label="实际模型">{contact.last_ai.model}</Property>}
                      {contact.last_ai?.lora && <Property label="LoRA">{contact.last_ai.lora}</Property>}
                    </dl>
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem value="history" ref={(el) => { groupRefs.current.history = el; }}>
                  <AccordionTrigger>历史与变更记录</AccordionTrigger>
                  <AccordionContent>
                    {contact.body.trim() ? (
                      <Markdown text={contact.body} className="text-[13.5px]" />
                    ) : (
                      <p className="text-[13.5px] text-muted-foreground">暂无记录</p>
                    )}
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </div>
          </>
        )}
      </div>

      <Modal open={remove} onClose={() => !removing && setRemove(false)} title={`删除 ${name} 的档案？`}>
        <p className="text-[14px] text-muted-foreground">该骑手的档案、聊天和内部备注将被永久删除。</p>
        {deleteError && (
          <p className="mt-2 text-[13px] text-destructive-text" role="alert">
            {deleteError}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" disabled={removing} onClick={() => setRemove(false)}>
            取消
          </Button>
          <Button variant="destructive-solid" disabled={removing} onClick={deleteContact}>
            {removing && <Spinner className="size-3.5" />}
            确认删除
          </Button>
        </div>
      </Modal>
    </div>
  );
}

function DetailLine({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2.5">
      <dt className="shrink-0 text-faint [&_svg]:size-4">
        <span className="sr-only">{label}</span>
        <span aria-hidden className="contents">
          {icon}
        </span>
      </dt>
      <dd className="flex min-w-0 items-center gap-1 break-words">{children}</dd>
    </div>
  );
}

function Property({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[66px_1fr] items-center gap-2">
      <dt className="text-[13.5px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-[14px] text-foreground">{children}</dd>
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
    <div className="grid grid-cols-[66px_1fr] items-start gap-2 py-0.5">
      <dt className="pt-1.5 text-[13.5px] text-muted-foreground">{spec.label}</dt>
      <dd className="min-w-0">
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Editor spec={spec} value={value} commit={commit} invalid={!!err} />
          </div>
          {saving ? <Spinner className="size-3.5 text-faint" /> : ok ? <Check className="size-3.5 text-success-text" /> : null}
        </div>
        {err && (
          <p className="mt-1 text-[12px] text-destructive-text" role="alert">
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
  if (!spec.editable) {
    return (
      <div className="truncate py-1.5 text-[14px] text-faint" title={display(spec, value)}>
        {display(spec, value)}
      </div>
    );
  }

  if (spec.type === "bool") {
    const val = value == null ? EMPTY_SENTINEL : String(value);
    return (
      <Select
        value={val}
        onValueChange={(v) => void commit(v === EMPTY_SENTINEL ? null : v === "true")}
      >
        <SelectTrigger size="sm" aria-label={spec.label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectItem value={EMPTY_SENTINEL}>未知</SelectItem>
            <SelectItem value="true">是</SelectItem>
            <SelectItem value="false">否</SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>
    );
  }

  if (spec.type === "enum") {
    const val = value == null || value === "" ? EMPTY_SENTINEL : String(value);
    return (
      <Select
        value={val}
        onValueChange={(v) => void commit(v === EMPTY_SENTINEL ? null : v)}
      >
        <SelectTrigger
          size="sm"
          aria-label={spec.label}
          className={cx(invalid && "border-destructive")}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectItem value={EMPTY_SENTINEL}>—</SelectItem>
            {(spec.options ?? []).map((o) => (
              <SelectItem key={o} value={o}>
                {spec.name === "channel" ? channelLabel(o) : o}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    );
  }

  if (spec.type === "list") {
    return (
      <TagInput
        label={spec.label}
        value={Array.isArray(value) ? value.map(String) : []}
        onChange={(v) => void commit(v)}
      />
    );
  }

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
    <Input
      aria-label={spec.label}
      aria-invalid={invalid}
      type={spec.type === "date" ? "date" : "text"}
      inputMode={spec.type === "int" ? "numeric" : undefined}
      className={cx(
        "h-8 border-transparent bg-transparent px-2 text-[14px] hover:border-input focus-visible:border-primary focus-visible:bg-background",
        invalid && "border-destructive",
      )}
      placeholder="—"
      value={v}
      onFocus={() => (focused.current = true)}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        focused.current = false;
        void done();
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
    <section aria-label="推荐岗位">
      {state.loading ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : state.err ? (
        <p className="text-[13px] text-destructive-text">{state.err}</p>
      ) : state.jobs.length === 0 ? (
        <p className="text-[13px] text-faint">没有在招岗位</p>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {state.jobs.slice(0, 3).map((j, i) => {
            const key = j.id ?? String(i);
            return (
              <li key={key} className="rounded-lg border border-border bg-background p-3">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[14px] font-medium text-foreground">{j.title}</div>
                    <div className="mt-0.5 truncate text-[12.5px] text-muted-foreground">
                      {[j.company, j.salary].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  {j.distance_km != null && (
                    <span className="shrink-0 text-[12px] font-medium tabular-nums text-muted-foreground">
                      {j.distance_km} km
                    </span>
                  )}
                </div>
                <div className="mt-2.5 flex items-center gap-2">
                  <Badge variant={j.remaining == null ? "warning" : "success"}>
                    {j.remaining == null ? "名额待确认" : `剩 ${j.remaining} 个名额`}
                  </Badge>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="ml-auto h-7 px-2 text-[12.5px] text-primary-text hover:text-primary-text"
                    onClick={() => void send(j, key)}
                    disabled={sending !== null}
                  >
                    {sending === key ? (
                      <Spinner className="size-3" />
                    ) : sent.has(key) ? (
                      <Check className="size-3.5" />
                    ) : (
                      <Send className="size-3.5" />
                    )}
                    {sent.has(key) ? "已发送" : "发送给骑手"}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {state.note && <p className="mt-2 text-[12px] text-faint">{state.note}</p>}
    </section>
  );
}
