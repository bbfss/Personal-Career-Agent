// 聊天区：顶栏、转人工横幅、消息流、输入框；右侧挂骑手档案
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  Bot,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  MapPin,
  Paperclip,
  PanelRightClose,
  PanelRightOpen,
  SendHorizontal,
  Sparkles,
  Upload,
  Wrench,
} from "lucide-react";
import {
  absUrl,
  api,
  buildItems,
  emit,
  fileUrl,
  mergeMessage,
  onEvent,
  platform,
  side,
  useContact,
  type AgentSummary,
  type ConvStatus,
  type FileEntry,
  type Handoff,
  type Message,
} from "../core";
import {
  Avatar,
  channelLabel,
  clock,
  cx,
  errText,
  fmtSize,
  Modal,
  Popover,
  Spinner,
  toast,
  useMedia,
} from "../ui";
import Profile from "./Profile";

const PAGE = 50;

const STATUS_LABEL = { bot: "AI 接待", human: "人工接管", resolved: "已解决" } as const;

export default function ContactPane({ id, fallbackName, agents, onBack }: {
  id: string; fallbackName?: string; agents: AgentSummary[]; onBack: () => void;
}) {
  const { contact, setContact, err, reload, setStatus: applyStatus } = useContact(id);
  const wide = useMedia("(min-width: 1200px)");
  const md = useMedia("(min-width: 768px)");
  const [profileOpen, setProfileOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [showRecords, setShowRecords] = useState(false);
  useEffect(() => onEvent((event) => {
    if (event.type === "agent" && event.deleted) void reload();
  }), [reload]);

  const status = contact?.conversation.status ?? "bot";
  const setStatus = useCallback((s: ConvStatus) => applyStatus(s).catch((e) => toast(errText(e), "error")), [applyStatus]);
  const name = String(contact?.meta.name ?? fallbackName ?? id);
  const assignedId = contact?.conversation.agent_id;
  const owner = assignedId ? agents.find((a) => a.id === assignedId) : agents.find((a) => a.default);
  const channel = contact?.conversation.channel;
  const openHandoffs = contact?.handoffs ?? [];
  const assign = async (agent: AgentSummary) => {
    if (assigning) return;
    setAssigning(true);
    try {
      setContact(await api.assignAgent(id, agent.id));
      emit({ type: "conversation", contact_id: id, agent_id: agent.id });
      setAgentOpen(false);
      toast(`已改派给${agent.name}`, "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setAssigning(false);
    }
  };

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <section aria-label="聊天" className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
        <header className="chat-header">
          {!md && <button className="icon-btn shrink-0" onClick={onBack} aria-label="返回会话列表"><ArrowLeft className="h-[18px] w-[18px]" /></button>}
          <span className="hidden sm:inline-flex"><Avatar name={name} size={34} /></span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[15px] font-semibold leading-5">{name}</h2>
            {channel && <div className="mt-0.5 truncate text-2xs text-muted">{channelLabel(channel)}</div>}
          </div>
          <div className="relative flex min-w-0 shrink items-center">
            <button className="btn-ghost min-w-0 max-w-[13rem]" onClick={() => setAgentOpen((v) => !v)}
              disabled={!contact || !agents.length || assigning} aria-expanded={agentOpen} aria-label={`改派 AI 员工${owner ? `，当前 ${owner.name}` : ""}`} title="改派 AI 员工">
              {assigning ? <Spinner /> : <Bot className="h-4 w-4 shrink-0" />}
              <span className="max-w-[6rem] truncate sm:max-w-[10rem]">{owner?.name ?? (assignedId || "负责人")}</span>
              <ChevronDown className="hidden h-3 w-3 shrink-0 sm:block" />
            </button>
            <Popover open={agentOpen} onClose={() => setAgentOpen(false)} className="right-0 top-full w-52">
              <div className="max-h-64 overflow-y-auto">
                {agents.filter((a) => a.enabled || a.id === owner?.id).map((agent) => (
                  <button className="popover-action" key={agent.id} onClick={() => assign(agent)} disabled={assigning || agent.id === owner?.id}>
                    <Avatar name={agent.name} image={agent.avatar} size={22} />
                    <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                    {agent.id === owner?.id && <span className="shrink-0 text-2xs text-muted">当前</span>}
                  </button>
                ))}
              </div>
            </Popover>
          </div>
          <div className="relative shrink-0">
            <button className="btn-outline chat-status" aria-expanded={statusOpen} aria-label={`会话状态，当前${STATUS_LABEL[status]}`}
              onClick={() => setStatusOpen((v) => !v)} disabled={!contact}>
              <span className={cx("h-1.5 w-1.5 rounded-full", status === "human" ? "bg-warn" : status === "resolved" ? "bg-ok" : "bg-primary")} />
              <span className="chat-status-label">{STATUS_LABEL[status]}</span><ChevronDown className="h-3 w-3" />
            </button>
            <Popover open={statusOpen} onClose={() => setStatusOpen(false)} className="right-0 top-full w-40">
              {(["bot", "human", "resolved"] as const).filter((next) => next !== status).map((next) =>
                <button className="popover-action" key={next} onClick={() => { setStatusOpen(false); void setStatus(next); }}>
                  {next === "bot" ? status === "resolved" ? "重新打开" : "交回 AI" : next === "human" ? "人工接管" : "标记已解决"}
                </button>)}
              <button className="popover-action border-t border-line" aria-pressed={showRecords} onClick={() => { setShowRecords(!showRecords); setStatusOpen(false); }}>
                {showRecords ? "隐藏插件记录" : "显示插件记录"}
              </button>
            </Popover>
          </div>
          <button className="icon-btn shrink-0" onClick={() => setProfileOpen((v) => !v)}
            aria-label={profileOpen ? "收起骑手档案" : "展开骑手档案"} aria-pressed={profileOpen} title="骑手档案">
            {profileOpen ? <PanelRightClose className="h-[18px] w-[18px]" /> : <PanelRightOpen className="h-[18px] w-[18px]" />}
          </button>
        </header>

        {contact && openHandoffs.length > 0 && <HandoffBanner list={openHandoffs} onTake={() => setStatus("human")} />}
        {err && !contact && <div className="bg-danger-soft px-4 py-2 text-2xs text-danger" role="alert">
          档案加载失败：{err} <button className="btn-outline" onClick={reload}>重试</button>
        </div>}

        <Thread id={id} name={name} showRecords={showRecords} />
        <Composer id={id} />
      </section>

      {profileOpen && (!wide
        ? <Modal open title="骑手档案" onClose={() => setProfileOpen(false)} width={420}>
          <div className="flex h-[65dvh] min-h-0 flex-col"><Profile contact={contact} onChange={setContact} /></div>
        </Modal>
        : <aside aria-label="骑手档案" className="flex w-[320px] shrink-0 flex-col border-l border-line bg-panel">
            <Profile contact={contact} onChange={setContact} onClose={() => setProfileOpen(false)} />
          </aside>)}
    </div>
  );
}

function HandoffBanner({ list: raw, onTake }: { list: Handoff[]; onTake: () => void }) {
  const list = [...raw].sort((a, b) => b.created_at - a.created_at);
  const h = list[0];
  const high = list.some((x) => x.urgency === "high");
  return (
    <div
      role="alert"
      className={cx(
        "flex shrink-0 items-center gap-3 border-b px-4 py-2.5",
        high ? "border-danger/20 bg-danger-soft" : "border-warn/20 bg-warn-soft",
      )}
    >
      <AlertTriangle className={cx("h-4 w-4 shrink-0", high ? "text-danger" : "text-warn")} />
      <div className="min-w-0 flex-1 text-[13px]">
        <span className={cx("font-semibold", high ? "text-danger" : "text-warn")}>
          待人工{high ? " · 紧急" : ""}
        </span>
        <span className="mx-1.5 text-faint">·</span>
        <span className="text-fg">{h.reason}</span>
        {list.length > 1 && <span className="ml-1.5 text-2xs text-muted">另有 {list.length - 1} 条</span>}
      </div>
      <button className={high ? "btn-danger" : "btn-primary"} onClick={onTake}>
        我来接手
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- 消息流

function Thread({ id, name, showRecords }: { id: string; name: string; showRecords: boolean }) {
  const [msgs, setMsgs] = useState<Message[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [unseen, setUnseen] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const pendingScroll = useRef<"bottom" | { prevHeight: number } | null>("bottom");

  const load = useCallback(async () => {
    try {
      const list = await api.messages(id, { limit: PAGE });
      setMsgs(list);
      setMore(list.length >= PAGE);
      setErr(null);
      pendingScroll.current = "bottom";
    } catch (e) {
      setErr(errText(e));
      setMsgs((m) => m ?? []);
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  useEffect(
    () =>
      onEvent((e) => {
        if (e.type !== "message" || e.message.contact_id !== id) return;
        const m = e.message;
        setMsgs((prev) => (prev ? mergeMessage(prev, m) : prev));
        if (atBottom.current || m.role === "human") pendingScroll.current = "bottom";
        else setUnseen((n) => n + 1);
      }),
    [id],
  );

  const loadEarlier = useCallback(async () => {
    if (!msgs?.length || loadingMore) return;
    setLoadingMore(true);
    try {
      const older = await api.messages(id, { limit: PAGE, before_id: msgs[0].id });
      setMore(older.length >= PAGE);
      if (older.length) {
        pendingScroll.current = { prevHeight: box.current?.scrollHeight ?? 0 };
        setMsgs((prev) => {
          const seen = new Set(prev?.map((x) => x.id));
          return [...older.filter((x) => !seen.has(x.id)), ...(prev ?? [])];
        });
      }
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setLoadingMore(false);
    }
  }, [id, msgs, loadingMore]);

  useLayoutEffect(() => {
    const el = box.current;
    const p = pendingScroll.current;
    if (!el || !p) return;
    pendingScroll.current = null;
    if (p === "bottom") {
      el.scrollTop = el.scrollHeight;
      atBottom.current = true;
      setUnseen(0);
    } else el.scrollTop += el.scrollHeight - p.prevHeight;
  }, [msgs]);

  // 容器尺寸变化（软键盘弹出、输入框变高）时保持贴底
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onScroll = () => {
    const el = box.current!;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (atBottom.current && unseen) setUnseen(0);
    if (el.scrollTop < 60 && more && !loadingMore) loadEarlier();
  };

  const items = useMemo(() => buildItems((msgs ?? []).filter((m) => showRecords || m.kind !== "event" || m.meta?.event !== "tool")), [msgs, showRecords]);

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={box} onScroll={onScroll} className="h-full overflow-y-auto px-4 py-5 sm:px-10" role="log" aria-live="polite" aria-label="消息">
        {msgs === null ? (
          <div className="flex h-full items-center justify-center text-muted">
            <Spinner />
          </div>
        ) : err && !msgs.length ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-muted">
            消息加载失败：{err}
            <button className="btn-outline" onClick={load}>
              重试
            </button>
          </div>
        ) : !msgs.length ? (
          <div className="flex h-full items-center justify-center text-[13px] text-faint">还没有消息</div>
        ) : (
          <div className="mx-auto max-w-[760px]">
            {more && (
              <div className="flex justify-center pb-3">
                <button className="btn-ghost h-7 text-2xs" onClick={loadEarlier} disabled={loadingMore}>
                  {loadingMore ? <Spinner className="h-3 w-3" /> : null}
                  加载更早的消息
                </button>
              </div>
            )}
            {items.map((it) =>
              it.t === "day" ? (
                <div key={it.key} className="my-4 flex items-center gap-3 text-2xs text-faint">
                  <div className="h-px flex-1 bg-line" />
                  {it.label}
                  <div className="h-px flex-1 bg-line" />
                </div>
              ) : (
                <MessageRow key={it.key} m={it.m} first={it.first} last={it.last} name={name} />
              ),
            )}
          </div>
        )}
      </div>
      {unseen > 0 && (
        <button
          className="anim-in absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-primary px-3 py-1.5 text-2xs font-medium text-primary-fg shadow-pop"
          onClick={() => {
            const el = box.current!;
            el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
            setUnseen(0);
          }}
        >
          <ArrowDown className="h-3.5 w-3.5" />
          {unseen} 条新消息
        </button>
      )}
    </div>
  );
}

const MessageRow = memo(function MessageRow({ m, first, last, name }: { m: Message; first: boolean; last: boolean; name: string }) {
  const s = side(m);
  if (s === "c") return <SystemRow m={m} />;
  const left = s === "l";
  const tone = left ? "bg-bubble text-fg" : "bg-primary-soft text-fg";
  const radius = left
    ? cx("rounded-xl", !first && "rounded-tl-md", !last && "rounded-bl-md")
    : cx("rounded-xl", !first && "rounded-tr-md", !last && "rounded-br-md");
  return (
    <div className={cx("flex gap-2", left ? "justify-start" : "justify-end", first ? "mt-3" : "mt-0.5")}>
      {left && <div className="w-7 shrink-0 self-end">{last && <Avatar name={name} size={28} />}</div>}
      <div className={cx("flex max-w-[78%] flex-col sm:max-w-[68%]", left ? "items-start" : "items-end")}>
        {m.kind === "file" ? (
          <FileCard m={m} right={!left} />
        ) : m.kind === "location" ? (
          <LocationCard m={m} />
        ) : (
          <div className={cx("whitespace-pre-wrap break-words px-3.5 py-2 text-[14px] leading-relaxed", tone, radius)}>{m.text}</div>
        )}
        {last && (
          <div className="mt-1 flex items-center gap-1 px-1 text-[10.5px] text-faint">
            {!left && <span>{m.role === "agent" ? "AI" : "人工"} ·</span>}
            {clock(m.created_at)}
          </div>
        )}
      </div>
    </div>
  );
});

function LocationCard({ m }: { m: Message }) {
  const title = typeof m.meta.title === "string" ? m.meta.title : m.text.split("\n")[0] || "地点";
  const address = typeof m.meta.address === "string" ? m.meta.address : "";
  const url = typeof m.meta.map_url === "string" && /^https?:\/\//i.test(m.meta.map_url) ? m.meta.map_url : undefined;
  return <div className="flex w-72 max-w-full gap-3 rounded-xl border border-line bg-panel p-3">
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-hover text-muted"><MapPin className="h-4 w-4" aria-hidden /></span>
    <div className="min-w-0 flex-1">
      <p className="break-words font-medium">{title}</p>
      {address && <p className="mt-0.5 break-words text-[13px] text-muted">{address}</p>}
      {url && <a href={url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex text-[13px] font-medium text-primary hover:underline" aria-label={`在地图中打开 ${title}（新窗口）`}>在地图中打开</a>}
    </div>
  </div>;
}

function FileCard({ m, right }: { m: Message; right: boolean }) {
  const meta = m.meta as { path?: string; name?: string; size?: number; url?: string };
  const href = meta.url ? absUrl(meta.url) : meta.path ? fileUrl(meta.path) : "#";
  const fname = meta.name || m.text || "文件";
  const save = platform().download;
  return (
    <a
      href={href}
      download={fname}
      rel="noreferrer"
      onClick={
        save && href !== "#"
          ? (e) => {
              e.preventDefault();
              save(href, fname);
            }
          : undefined
      }
      className={cx(
        "group flex w-64 max-w-full items-center gap-3 rounded-xl border bg-panel p-2.5 transition-colors hover:bg-hover",
        right ? (m.role === "agent" ? "border-primary/30" : "border-human/30") : "border-line",
      )}
    >
      <span className={cx("flex h-9 w-9 shrink-0 items-center justify-center rounded-lg", m.role === "human" ? "bg-human-soft text-human" : "bg-primary-soft text-primary")}>
        <FileText className="h-[18px] w-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-fg">{fname}</span>
        <span className="block text-2xs text-faint">{fmtSize(meta.size ?? 0)}</span>
      </span>
      <Download className="h-4 w-4 shrink-0 text-faint group-hover:text-fg" aria-label="下载" />
    </a>
  );
}

function SystemRow({ m }: { m: Message }) {
  const [open, setOpen] = useState(false);
  const ev = m.meta?.event;
  if (m.kind === "event" && ev === "handoff") {
    return (
      <div className="my-3 flex justify-center">
        <div className="flex max-w-[90%] items-center gap-2 rounded-full border border-danger/25 bg-danger-soft px-3 py-1 text-2xs text-danger">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="font-semibold">已转人工</span>
          {m.meta.reason && <span className="truncate text-fg/80">{String(m.meta.reason)}</span>}
          <span className="text-danger/60">{clock(m.created_at)}</span>
        </div>
      </div>
    );
  }
  if (m.kind === "event" && ev === "tool") {
    const ok = m.meta.ok !== false;
    return (
      <div className="my-1 flex flex-col items-center">
        <button
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] text-faint hover:bg-hover hover:text-muted"
        >
          <ChevronRight className={cx("h-3 w-3 transition-transform", open && "rotate-90")} />
          <Wrench className="h-3 w-3" />
          {String(m.meta.name ?? "tool")}
          {!ok && <span className="text-danger">失败</span>}
        </button>
        {open && (
          <div className="anim-in mt-1 w-full max-w-lg rounded-lg border border-line bg-panel p-2.5 text-2xs">
            <div className="mb-1 flex items-center gap-2">
              <span className="label">参数</span>
              <span className={cx("ml-auto rounded px-1.5 font-medium", ok ? "bg-ok-soft text-ok" : "bg-danger-soft text-danger")}>
                {ok ? "成功" : "失败"}
              </span>
            </div>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-muted">
              {JSON.stringify(m.meta.arguments ?? {}, null, 2)}
            </pre>
            {(m.meta.result !== undefined || m.meta.error !== undefined) && (
              <>
                <div className="label mb-1 mt-2">{m.meta.error !== undefined ? "错误" : "结果"}</div>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-muted">
                  {typeof (m.meta.error ?? m.meta.result) === "string" ? String(m.meta.error ?? m.meta.result) : JSON.stringify(m.meta.error ?? m.meta.result, null, 2)}
                </pre>
              </>
            )}
          </div>
        )}
      </div>
    );
  }
  if (!m.text) return null;
  return (
    <div className={cx("my-2 px-6 text-center text-2xs", ev === "error" ? "text-danger/80" : "text-faint")} title={m.meta?.error ? String(m.meta.error) : undefined}>
      {m.text}
    </div>
  );
}

// ---------------------------------------------------------------- 输入框

function Composer({ id }: { id: string }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<null | "send" | "draft" | "reply" | "file">(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [files, setFiles] = useState<FileEntry[] | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  // 后端返回单条或多条气泡；本地广播一次，SSE 到达时按 id 去重
  const pushMsg = (m: unknown) => {
    for (const x of Array.isArray(m) ? m : [m])
      if (x && typeof x === "object" && "id" in x && "contact_id" in x) emit({ type: "message", message: x as Message });
  };

  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy("send");
    try {
      pushMsg(await api.send(id, t));
      setText("");
    } catch (e) {
      toast(`发送失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
      ta.current?.focus();
    }
  };
  const draft = async () => {
    setBusy("draft");
    try {
      const { draft } = await api.agentDraft(id);
      setText(draft || "");
      ta.current?.focus();
    } catch (e) {
      toast(`生成失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };
  const reply = async () => {
    setBusy("reply");
    try {
      await api.agentReply(id);
    } catch (e) {
      toast(`AI 回复失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };
  const upload = async (f: File) => {
    setAttachOpen(false);
    setBusy("file");
    try {
      pushMsg(await api.uploadFile(id, f));
    } catch (e) {
      toast(`上传失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };
  const sendExisting = async (path: string) => {
    setAttachOpen(false);
    setBusy("file");
    try {
      pushMsg(await api.sendExistingFile(id, path));
    } catch (e) {
      toast(`发送失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };
  const openAttach = () => {
    setAttachOpen((v) => !v);
    if (!files) api.files().then(setFiles).catch(() => setFiles([]));
  };

  return (
    <div className="chat-composer shrink-0 bg-panel px-3 pt-2 sm:px-6">
      <div className="mx-auto max-w-[760px]">
        <div className="rounded-xl border border-line bg-panel transition-shadow focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/10">
          <textarea
            ref={ta}
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                send();
              }
            }}
            placeholder="回复骑手…"
            aria-label="消息内容"
            className="block max-h-[200px] w-full resize-none bg-transparent px-3 pb-1 pt-2.5 text-[14px] leading-relaxed outline-none placeholder:text-faint"
          />
          <div className="flex items-center gap-0.5 px-1.5 pb-1.5">
            <div className="relative">
              <button className="icon-btn" onClick={openAttach} aria-label="附件" title="附件" aria-expanded={attachOpen} disabled={!!busy}>
                {busy === "file" ? <Spinner /> : <Paperclip className="h-[18px] w-[18px]" />}
              </button>
              <Popover open={attachOpen} onClose={() => setAttachOpen(false)} className="bottom-10 left-0 w-72">
                <button
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-[13px] hover:bg-hover"
                  onClick={() => fileInput.current?.click()}
                >
                  <Upload className="h-4 w-4 text-muted" />
                  上传本地文件
                </button>
                <div className="label px-2.5 pb-1 pt-2">资料库</div>
                <div className="max-h-56 overflow-y-auto">
                  {files === null ? (
                    <div className="flex justify-center p-3 text-muted">
                      <Spinner />
                    </div>
                  ) : files.length === 0 ? (
                    <div className="px-2.5 py-2 text-2xs text-faint">没有文件</div>
                  ) : (
                    files.map((f) => (
                      <button
                        key={f.path}
                        className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] hover:bg-hover"
                        onClick={() => sendExisting(f.path)}
                        title={f.path}
                      >
                        <FileText className="h-4 w-4 shrink-0 text-faint" />
                        <span className="min-w-0 flex-1 truncate">{f.name}</span>
                        <span className="text-2xs text-faint">{fmtSize(f.size)}</span>
                      </button>
                    ))
                  )}
                </div>
              </Popover>
              <input
                ref={fileInput}
                type="file"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) upload(f);
                }}
              />
            </div>
            <div className="relative">
              <button className="btn-ghost" onClick={() => setAiOpen((v) => !v)} disabled={!!busy} aria-expanded={aiOpen} aria-label="AI 回复操作">
                {busy === "draft" || busy === "reply" ? <Spinner /> : <Sparkles className="h-4 w-4" />}
                AI <ChevronDown className="h-3 w-3" />
              </button>
              <Popover open={aiOpen} onClose={() => setAiOpen(false)} className="bottom-full left-0 w-40">
                <button className="popover-action" onClick={() => { setAiOpen(false); void draft(); }}>AI 帮写</button>
                <button className="popover-action" onClick={() => { setAiOpen(false); void reply(); }}>让 AI 回复</button>
              </Popover>
            </div>
            <div className="flex-1" />
            <button
              className="btn-primary"
              title="Enter 发送 · Shift+Enter 换行"
              onClick={send}
              disabled={!text.trim() || !!busy}
              aria-label="发送"
            >
              {busy === "send" ? <Spinner className="h-3.5 w-3.5" /> : <SendHorizontal className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">发送</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
