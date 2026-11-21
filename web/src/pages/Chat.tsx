// 聊天区：顶栏、转人工横幅、消息流、输入框；右侧挂骑手档案
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  Bell,
  BellOff,
  Briefcase,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  Globe2,
  Lock,
  MapPin,
  MessageCircle,
  MessagesSquare,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Paperclip,
  Send,
  Share,
  Smile,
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
  isMuted,
  mergeMessage,
  muteConversation,
  onEvent,
  onReconnect,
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
  Spinner,
  Tip,
  toast,
  useMedia,
} from "../ui";
import Profile from "./Profile";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

const PAGE = 50;
const STATUS_LABEL = { bot: "AI 接待", human: "人工接管", resolved: "已解决" } as const;
const CHANNEL_ICONS = { web: Globe2, wechat: MessagesSquare, feishu: Send, qq: MessageCircle, wecom: Briefcase };

export default function ContactPane({
  id,
  fallbackName,
  agents,
  onBack,
  onShowList,
}: {
  id: string;
  fallbackName?: string;
  agents: AgentSummary[];
  onBack: () => void;
  onShowList?: () => void;
}) {
  const { contact, setContact, err, reload, setStatus: applyStatus } = useContact(id);
  const wide = useMedia("(min-width: 1200px)");
  const md = useMedia("(min-width: 768px)");
  const [profileOpen, setProfileOpen] = useState(wide);
  const [assigning, setAssigning] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);
  const [showRecords, setShowRecords] = useState(false);
  const [muted, setMuted] = useState(() => isMuted(id));
  const composer = useRef<ComposerActions>(null);

  useEffect(
    () =>
      onEvent((event) => {
        if (event.type === "agent" && event.deleted) void reload();
      }),
    [reload],
  );

  const status = contact?.conversation.status ?? "bot";
  const setStatus = async (s: ConvStatus) => {
    if (statusBusy) return;
    setStatusBusy(true);
    try {
      await applyStatus(s);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setStatusBusy(false);
    }
  };
  const name = String(contact?.meta.name ?? fallbackName ?? id);
  const channel = contact?.conversation.channel;
  const ChannelIcon = CHANNEL_ICONS[channel as keyof typeof CHANNEL_ICONS] ?? Globe2;
  const openHandoffs = contact?.handoffs ?? [];
  const statusLabel = openHandoffs.length ? "待人工" : STATUS_LABEL[status];

  const assign = async (agentId: string) => {
    const agent = agents.find((candidate) => candidate.id === agentId);
    if (!agent || assigning) return;
    setAssigning(true);
    try {
      setContact(await api.assignAgent(id, agent.id));
      emit({ type: "conversation", contact_id: id, agent_id: agent.id });
      toast(`已改派给${agent.name}`, "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setAssigning(false);
    }
  };

  const profileProps = {
    contact,
    onChange: setContact,
    agents,
    onAssign: assign,
    onStatus: setStatus,
    actionBusy: assigning || statusBusy,
    onDelete: onBack,
    onMessage(draft?: string) {
      if (!wide) setProfileOpen(false);
      requestAnimationFrame(() => composer.current?.focusReply(draft));
    },
  };

  const exportUrl = absUrl(`/api/contacts/${encodeURIComponent(id)}/export`);
  const triggerExport = (event: React.MouseEvent) => {
    const download = platform().download;
    if (download) {
      event.preventDefault();
      download(exportUrl, id + ".txt");
    }
  };

  const queueForHuman = async () => {
    if (statusBusy) return;
    setStatusBusy(true);
    try {
      setContact(await api.setStatus(id, "human", true));
    } catch (error) {
      toast(errText(error), "error");
    } finally {
      setStatusBusy(false);
    }
  };

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <section aria-label="聊天" className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* Chatwoot 顶栏：头像 + 姓名/渠道/关闭详情 + 静音/导出/Resolve 下拉 */}
        <header className="chat-header">
          {!md && (
            <Button variant="ghost" size="icon-sm" onClick={onBack} aria-label="返回会话列表">
              <ArrowLeft strokeWidth={1.75} />
            </Button>
          )}
          {onShowList && (
            <Tip label="展开会话列表" side="bottom">
              <Button variant="ghost" size="icon-sm" onClick={onShowList} aria-label="展开会话列表">
                <PanelLeftOpen strokeWidth={1.75} />
              </Button>
            </Tip>
          )}
          <span className="hidden shrink-0 sm:inline-flex">
            <Avatar name={name} size={40} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <h2 className="truncate text-[16px] font-semibold leading-snug text-foreground">{name}</h2>
              {openHandoffs.length > 0 && (
                <AlertTriangle className="size-4 shrink-0 text-warning" aria-label="待人工处理" />
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-2 text-[13px] text-muted-foreground">
              {channel && (
                <span className="inline-flex min-w-0 items-center gap-1 truncate">
                  <ChannelIcon className="size-3.5 shrink-0 text-faint" strokeWidth={1.75} aria-hidden />
                  <span className="truncate">{channelLabel(channel)}</span>
                </span>
              )}
              {status !== "bot" && <span className="hidden truncate sm:inline">· {statusLabel}</span>}
              <button
                type="button"
                onClick={() => setProfileOpen((v) => !v)}
                aria-expanded={profileOpen}
                className="hidden shrink-0 whitespace-nowrap font-medium text-primary-text hover:underline md:inline"
              >
                {profileOpen ? "关闭详情" : "显示详情"}
              </button>
            </div>
          </div>

          <Button
            variant="ghost"
            size="icon-sm"
            className="md:hidden"
            onClick={() => setProfileOpen((v) => !v)}
            aria-label={profileOpen ? "关闭详情" : "显示详情"}
            aria-expanded={profileOpen}
          >
            {profileOpen ? <PanelRightClose strokeWidth={1.75} /> : <PanelRightOpen strokeWidth={1.75} />}
          </Button>

          <Tip label={muted ? "取消静音" : "静音会话"} side="bottom">
            <Button
              variant="ghost"
              size="icon"
              aria-label={muted ? "取消静音" : "静音会话"}
              aria-pressed={muted}
              onClick={() => {
                setMuted(!muted);
                muteConversation(id, !muted);
              }}
            >
              {muted ? <BellOff strokeWidth={1.75} /> : <Bell strokeWidth={1.75} />}
            </Button>
          </Tip>

          <Tip label="导出会话" side="bottom">
            <Button variant="ghost" size="icon" asChild className="hidden sm:inline-flex">
              <a href={exportUrl} download aria-label="导出会话" onClick={triggerExport}>
                <Share strokeWidth={1.75} />
              </a>
            </Button>
          </Tip>

          {/* Chatwoot Resolve 下拉组合按钮 */}
          <div className="inline-flex shrink-0 items-center overflow-hidden rounded-lg border border-border bg-background shadow-2xs">
            <button
              type="button"
              disabled={!contact || statusBusy}
              aria-label={status === "resolved" ? "重新打开" : "标记已解决"}
              onClick={() => void setStatus(status === "resolved" ? "bot" : "resolved")}
              className="inline-flex h-9 items-center gap-1.5 px-3.5 text-[14px] font-medium text-foreground transition-colors hover:bg-muted/70 disabled:pointer-events-none disabled:opacity-45"
            >
              <span>{status === "resolved" ? "已解决" : "解决"}</span>
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  disabled={!contact || statusBusy}
                  aria-label={`会话状态，当前${statusLabel}`}
                  className="inline-flex h-9 w-8 items-center justify-center border-l border-border text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
                >
                  <ChevronDown className="size-4" strokeWidth={1.75} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuGroup>
                  {!openHandoffs.length && (
                    <DropdownMenuItem onSelect={() => void queueForHuman()}>转待人工</DropdownMenuItem>
                  )}
                  {status === "human" && (
                    <DropdownMenuItem onSelect={() => void setStatus("bot")}>交回 AI 接待</DropdownMenuItem>
                  )}
                  <DropdownMenuItem onSelect={() => void setStatus(status === "resolved" ? "bot" : "resolved")}>
                    {status === "resolved" ? "重新打开会话" : "标记为已解决"}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuItem onSelect={() => setShowRecords((v) => !v)}>
                    {showRecords ? "隐藏插件记录" : "显示插件记录"}
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild className="sm:hidden">
                    <a href={exportUrl} download onClick={triggerExport}>
                      导出会话
                    </a>
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        {contact && openHandoffs.length > 0 && (
          <HandoffBanner list={openHandoffs} onTake={() => setStatus("human")} busy={statusBusy} />
        )}
        {err && !contact && (
          <div className="flex items-center gap-3 bg-destructive-soft px-5 py-2.5 text-[13px] text-destructive-text" role="alert">
            <span>档案加载失败：{err}</span>
            <Button variant="outline" size="sm" onClick={reload}>
              重试
            </Button>
          </div>
        )}

        <Thread id={id} name={name} showRecords={showRecords} />
        <Composer ref={composer} id={id} aiPending={!!contact?.ai_pending && !openHandoffs.length && status === "bot"} />
      </section>

      {profileOpen &&
        (!wide ? (
          <Modal open title="骑手档案" onClose={() => setProfileOpen(false)} width={440}>
            <div className="-m-5 flex h-[72dvh] min-h-0 flex-col">
              <Profile {...profileProps} />
            </div>
          </Modal>
        ) : (
          <aside
            aria-label="骑手档案"
            className="flex w-[336px] shrink-0 flex-col border-l border-border bg-background 2xl:w-[360px]"
          >
            <Profile {...profileProps} />
          </aside>
        ))}
    </div>
  );
}

function HandoffBanner({ list: raw, onTake, busy }: { list: Handoff[]; onTake: () => void; busy: boolean }) {
  const list = [...raw].sort((a, b) => b.created_at - a.created_at);
  const h = list[0];
  const high = list.some((x) => x.urgency === "high");
  return (
    <div
      role="alert"
      className={cx(
        "flex shrink-0 items-center gap-3 border-b px-5 py-3",
        high ? "border-destructive/20 bg-destructive-soft" : "border-warning/25 bg-warning-soft",
      )}
    >
      <AlertTriangle className={cx("size-4 shrink-0", high ? "text-destructive-text" : "text-warning-text")} />
      <div className="min-w-0 flex-1 text-[14px]">
        <span className={cx("font-semibold", high ? "text-destructive-text" : "text-warning-text")}>
          待人工{high ? " · 紧急" : ""}
        </span>
        <span className="mx-1.5 text-faint">·</span>
        <span className="text-foreground">{h.reason}</span>
        {list.length > 1 && <span className="ml-2 text-[12px] text-muted-foreground">另有 {list.length - 1} 条</span>}
      </div>
      <Button variant={high ? "destructive-solid" : "default"} size="sm" onClick={onTake} disabled={busy}>
        我来接手
      </Button>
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
  const seen = useRef(new Set<number>());
  // 使用上次 HTTP 同步的游标，避免重连时较新的 SSE 消息掩盖断线期间的记录。
  const syncedThrough = useRef<number | null>(null);

  const load = useCallback(async () => {
    const initial = syncedThrough.current === null;
    try {
      let cursor = syncedThrough.current;
      for (;;) {
        const list = await api.messages(id, cursor === null ? { limit: PAGE } : { limit: PAGE, after_id: cursor });
        for (const message of list) seen.current.add(message.id);
        if (atBottom.current) pendingScroll.current = "bottom";
        setMsgs((prev) => list.reduce(mergeMessage, prev ?? []));
        if (cursor === null) setMore(list.length >= PAGE);
        cursor = list[list.length - 1]?.id ?? cursor ?? 0;
        syncedThrough.current = Math.max(syncedThrough.current ?? 0, cursor);
        if (initial || list.length < PAGE) break;
      }
      setErr(null);
    } catch (e) {
      setErr(errText(e));
      setMsgs((m) => m ?? []);
    }
  }, [id]);

  useEffect(() => {
    void load();
    return onReconnect(load);
  }, [load]);

  useEffect(
    () =>
      onEvent((e) => {
        if (e.type !== "message" || e.message.contact_id !== id) return;
        const m = e.message;
        if (seen.current.has(m.id)) return;
        seen.current.add(m.id);
        setMsgs((prev) => mergeMessage(prev ?? [], m));
        if (m.kind !== "event" || m.meta?.event !== "tool" || showRecords) {
          if (atBottom.current || m.role === "human") pendingScroll.current = "bottom";
          else setUnseen((n) => n + 1);
        }
        if (m.role === "customer" && !document.hidden) void api.markRead(id, m.id).catch(() => {});
      }),
    [id, showRecords],
  );

  const loadEarlier = useCallback(async () => {
    if (!msgs?.length || loadingMore) return;
    setLoadingMore(true);
    try {
      const older = await api.messages(id, { limit: PAGE, before_id: msgs[0].id });
      for (const message of older) seen.current.add(message.id);
      setMore(older.length >= PAGE);
      if (older.length) {
        pendingScroll.current = { prevHeight: box.current?.scrollHeight ?? 0 };
        setMsgs((prev) => {
          const existing = new Set(prev?.map((x) => x.id));
          return [...older.filter((x) => !existing.has(x.id)), ...(prev ?? [])];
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

  const items = useMemo(
    () => buildItems((msgs ?? []).filter((m) => showRecords || m.kind !== "event" || m.meta?.event !== "tool")),
    [msgs, showRecords],
  );

  return (
    <div className="relative min-h-0 flex-1 bg-background">
      <div
        ref={box}
        onScroll={onScroll}
        className="h-full overflow-y-auto px-4 py-5 sm:px-8"
        role="log"
        aria-live="polite"
        aria-label="消息"
      >
        {msgs === null ? (
          <div className="flex h-full items-center justify-center text-muted-foreground">
            <Spinner />
          </div>
        ) : err && !msgs.length ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-[14px] text-muted-foreground">
            <span>消息加载失败：{err}</span>
            <Button variant="outline" size="sm" onClick={load}>
              重试
            </Button>
          </div>
        ) : !msgs.length ? (
          <div className="flex h-full items-center justify-center text-[14px] text-faint">还没有消息</div>
        ) : (
          <div className="mx-auto flex max-w-[780px] flex-col">
            {more && (
              <div className="flex justify-center pb-4">
                <Button variant="ghost" size="sm" onClick={loadEarlier} disabled={loadingMore}>
                  {loadingMore && <Spinner className="size-3.5" />}
                  加载更早的消息
                </Button>
              </div>
            )}
            {items.map((it) =>
              it.t === "day" ? (
                <div key={it.key} className="my-5 flex items-center gap-3 text-[12px] text-faint">
                  <div className="h-px flex-1 bg-border" />
                  <span>{it.label}</span>
                  <div className="h-px flex-1 bg-border" />
                </div>
              ) : (
                <MessageRow key={it.key} m={it.m} first={it.first} last={it.last} name={name} />
              ),
            )}
          </div>
        )}
      </div>
      {unseen > 0 && (
        <Button
          size="sm"
          className="anim-in absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full shadow-pop"
          onClick={() => {
            const el = box.current!;
            el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
            setUnseen(0);
          }}
        >
          <ArrowDown className="size-3.5" />
          {unseen} 条新消息
        </Button>
      )}
    </div>
  );
}

const MessageRow = memo(function MessageRow({
  m,
  first,
  last,
  name,
}: {
  m: Message;
  first: boolean;
  last: boolean;
  name: string;
}) {
  const s = side(m);
  if (s === "c") return <SystemRow m={m} />;
  const left = s === "l";
  const note = m.kind === "note";
  const tone = note
    ? "bg-bubble-note text-bubble-note-fg"
    : left
      ? "bg-bubble-incoming text-foreground"
      : "bg-bubble-outgoing text-foreground";
  const radius = left
    ? cx("rounded-2xl", !first && "rounded-tl-md", last ? "rounded-bl-sm" : "rounded-bl-md")
    : cx("rounded-2xl", !first && "rounded-tr-md", last ? "rounded-br-sm" : "rounded-br-md");

  return (
    <div className={cx("flex gap-2.5", left ? "justify-start" : "justify-end", first ? "mt-4" : "mt-1")}>
      {left && <div className="w-7 shrink-0 self-end">{last && <Avatar name={name} size={28} />}</div>}
      <div className={cx("flex max-w-[82%] flex-col sm:max-w-[70%]", left ? "items-start" : "items-end")}>
        {m.kind === "file" ? (
          <>
            <FileCard m={m} right={!left} />
            {last && <ExternalMeta m={m} left={left} />}
          </>
        ) : m.kind === "location" ? (
          <>
            <LocationCard m={m} />
            {last && <ExternalMeta m={m} left={left} />}
          </>
        ) : (
          <div className={cx("px-4 py-3 text-[14.5px] leading-[1.6] whitespace-pre-wrap break-words", tone, radius)}>
            <div>{m.text}</div>
            {last && (
              <div
                className={cx(
                  "mt-1.5 flex items-center gap-1.5 text-[12px] tabular-nums",
                  left ? "justify-start text-muted-foreground" : "justify-end",
                  note ? "text-bubble-note-fg/65" : !left && "text-muted-foreground",
                )}
              >
                {note ? (
                  <>
                    <span>内部备注 · {clock(m.created_at)}</span>
                    <Lock aria-hidden className="size-3.5 shrink-0" strokeWidth={1.75} />
                  </>
                ) : !left ? (
                  <>
                    <span>{m.role === "agent" ? "AI" : "人工"} · {clock(m.created_at)}</span>
                    <CheckCheck aria-hidden className="size-3.5 shrink-0 text-primary-text" strokeWidth={2} />
                  </>
                ) : (
                  <span>{clock(m.created_at)}</span>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

function ExternalMeta({ m, left }: { m: Message; left: boolean }) {
  return (
    <div className="mt-1 flex items-center gap-1.5 px-1 text-[12px] tabular-nums text-faint">
      {!left && <span>{m.role === "agent" ? "AI" : "人工"} ·</span>}
      <span>{clock(m.created_at)}</span>
    </div>
  );
}

function LocationCard({ m }: { m: Message }) {
  const title = typeof m.meta.title === "string" ? m.meta.title : m.text.split("\n")[0] || "地点";
  const address = typeof m.meta.address === "string" ? m.meta.address : "";
  const url = typeof m.meta.map_url === "string" && /^https?:\/\//i.test(m.meta.map_url) ? m.meta.map_url : undefined;
  return (
    <div className="flex w-80 max-w-full gap-3 rounded-xl border border-border bg-card p-3.5 shadow-card">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
        <MapPin className="size-4" strokeWidth={1.75} aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="break-words text-[14.5px] font-medium text-foreground">{title}</p>
        {address && <p className="mt-0.5 break-words text-[13px] text-muted-foreground">{address}</p>}
        {url && (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-2 inline-flex text-[13.5px] font-medium text-primary-text hover:underline"
            aria-label={`在地图中打开 ${title}（新窗口）`}
          >
            在地图中打开
          </a>
        )}
      </div>
    </div>
  );
}

function FileCard({ m, right }: { m: Message; right: boolean }) {
  const meta = m.meta as { path?: string; name?: string; size?: number; url?: string };
  const fileHref = meta.url ? absUrl(meta.url) : meta.path ? fileUrl(meta.path) : "#";
  const fname = meta.name || m.text || "文件";
  const save = platform().download;
  return (
    <a
      href={fileHref}
      download={fname}
      rel="noreferrer"
      onClick={
        save && fileHref !== "#"
          ? (e) => {
              e.preventDefault();
              save(fileHref, fname);
            }
          : undefined
      }
      className="group flex w-72 max-w-full items-center gap-3 rounded-xl border border-border bg-card p-3 shadow-card transition-colors hover:bg-muted/50"
    >
      <span
        className={cx(
          "flex size-10 shrink-0 items-center justify-center rounded-lg",
          right ? "bg-primary-soft text-primary-text" : "bg-secondary text-muted-foreground",
        )}
      >
        <FileText className="size-[18px]" strokeWidth={1.75} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] font-medium text-foreground">{fname}</span>
        <span className="block text-[12px] text-faint">{fmtSize(meta.size ?? 0)}</span>
      </span>
      <Download className="size-4 shrink-0 text-faint group-hover:text-foreground" aria-label="下载" />
    </a>
  );
}

function SystemRow({ m }: { m: Message }) {
  const [open, setOpen] = useState(false);
  const ev = m.meta?.event;
  if (m.kind === "event" && ev === "handoff") {
    return (
      <div className="my-2.5 flex justify-center">
        <div className="flex max-w-[92%] items-center gap-2 rounded-full bg-muted px-3.5 py-1.5 text-[12.5px] text-muted-foreground">
          <AlertTriangle className="size-3.5 shrink-0 text-warning-text" />
          <span className="shrink-0 whitespace-nowrap font-medium text-foreground">已转人工</span>
          {m.meta.reason && (
            <span className="min-w-0 truncate" title={String(m.meta.reason)}>
              {String(m.meta.reason)}
            </span>
          )}
          <span className="shrink-0 tabular-nums text-faint">{clock(m.created_at)}</span>
        </div>
      </div>
    );
  }
  if (m.kind === "event" && ev === "tool") {
    const ok = m.meta.ok !== false;
    return (
      <div className="my-1.5 flex flex-col items-center">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="inline-flex items-center gap-1.5 rounded-full bg-muted/80 px-2.5 py-1 font-mono text-[12px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <ChevronRight className={cx("size-3.5 transition-transform", open && "rotate-90")} />
          <Wrench className="size-3" />
          <span>{String(m.meta.name ?? "tool")}</span>
          {!ok && <span className="text-destructive-text">失败</span>}
        </button>
        {open && (
          <div className="anim-in mt-1.5 w-full max-w-lg rounded-xl border border-border bg-card p-3.5 text-[12px] shadow-card">
            <div className="mb-1.5 flex items-center gap-2">
              <span className="font-medium text-muted-foreground">参数</span>
              <Badge variant={ok ? "success" : "destructive"} className="ml-auto">
                {ok ? "成功" : "失败"}
              </Badge>
            </div>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[12px] text-muted-foreground">
              {JSON.stringify(m.meta.arguments ?? {}, null, 2)}
            </pre>
            {(m.meta.result !== undefined || m.meta.error !== undefined) && (
              <>
                <div className="mb-1 mt-2.5 font-medium text-muted-foreground">
                  {m.meta.error !== undefined ? "错误" : "结果"}
                </div>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[12px] text-muted-foreground">
                  {typeof (m.meta.error ?? m.meta.result) === "string"
                    ? String(m.meta.error ?? m.meta.result)
                    : JSON.stringify(m.meta.error ?? m.meta.result, null, 2)}
                </pre>
              </>
            )}
          </div>
        )}
      </div>
    );
  }
  if (!m.text || ev === "note") return null;
  return (
    <div className="my-2 flex justify-center px-6" title={m.meta?.error ? String(m.meta.error) : undefined}>
      <span
        className={cx(
          "rounded-full px-3.5 py-1.5 text-center text-[12.5px]",
          ev === "error" ? "bg-destructive-soft text-destructive-text" : "bg-muted text-muted-foreground",
        )}
      >
        {m.text}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- 输入框

type ComposerActions = { focusReply(draft?: string): void };
const Composer = forwardRef<ComposerActions, { id: string; aiPending: boolean }>(function Composer({ id, aiPending }, ref) {
  const [mode, setMode] = useState<"reply" | "note">("reply");
  const [drafts, setDrafts] = useState({ reply: "", note: "" });
  const text = drafts[mode];
  const setText = (value: string) => setDrafts((previous) => ({ ...previous, [mode]: value }));
  const [busy, setBusy] = useState<null | "send" | "draft" | "reply" | "file">(null);
  const [files, setFiles] = useState<FileEntry[] | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useImperativeHandle(
    ref,
    () => ({
      focusReply(draft) {
        setMode("reply");
        if (draft !== undefined) setDrafts((previous) => ({ ...previous, reply: draft }));
        ta.current?.focus();
      },
    }),
    [],
  );

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 64), 200)}px`;
  }, [text]);

  const pushMsg = (m: unknown) => {
    for (const x of Array.isArray(m) ? m : [m])
      if (x && typeof x === "object" && "id" in x && "contact_id" in x) emit({ type: "message", message: x as Message });
  };

  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy("send");
    try {
      pushMsg(await api.send(id, t, mode === "note"));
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
    setBusy("file");
    try {
      pushMsg(await api.sendExistingFile(id, path));
    } catch (e) {
      toast(`发送失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };
  const ensureFiles = () => {
    if (!files) api.files().then(setFiles).catch(() => setFiles([]));
  };

  return (
    <div className="chat-composer shrink-0 bg-background px-4 pt-2 sm:px-6">
      <div className="mx-auto max-w-[780px]">
        <div
          className={cx(
            "rounded-2xl border shadow-card transition-colors focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-ring/15",
            mode === "note" ? "border-warning/35 bg-composer-note" : "border-border bg-card",
          )}
        >
          {/* Reply / Private Note 胶囊切换 */}
          <div className="flex items-center justify-between px-3.5 pt-3">
            <Tabs value={mode} onValueChange={(v) => setMode(v as "reply" | "note")}>
              <TabsList variant="pill" aria-label="消息类型">
                <TabsTrigger value="reply" disabled={!!busy}>
                  回复
                </TabsTrigger>
                <TabsTrigger value="note" disabled={!!busy}>
                  <Lock className="size-3.5" strokeWidth={1.75} />
                  内部备注
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          <Textarea
            ref={ta}
            rows={2}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder={mode === "note" ? "输入内部备注，仅团队可见…" : "Shift + Enter 换行，输入内容回复骑手…"}
            aria-label={mode === "note" ? "内部备注内容" : "消息内容"}
            className="min-h-[64px] max-h-[200px] resize-none border-0 bg-transparent px-4 py-2.5 text-[14.5px] leading-relaxed shadow-none focus-visible:ring-0"
          />

          {/* 底部工具栏：浅灰圆角方块图标按钮 + 右下角 Chatwoot 蓝 发送 (↵) */}
          <div className="flex items-center gap-1.5 px-3.5 pb-3 pt-1">
            <DropdownMenu>
              <Tip label="插入表情">
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="icon-sm" aria-label="表情" disabled={!!busy}>
                    <Smile strokeWidth={1.75} />
                  </Button>
                </DropdownMenuTrigger>
              </Tip>
              <DropdownMenuContent side="top" align="start" className="min-w-0 p-1.5">
                <div className="flex items-center gap-1">
                  {["🙂", "👍", "🙏", "✅", "📍", "👋"].map((emoji) => (
                    <Button
                      key={emoji}
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => {
                        const el = ta.current;
                        const start = el?.selectionStart ?? text.length;
                        setText(text.slice(0, start) + emoji + text.slice(el?.selectionEnd ?? start));
                        requestAnimationFrame(() => {
                          el?.focus();
                          el?.setSelectionRange(start + emoji.length, start + emoji.length);
                        });
                      }}
                    >
                      {emoji}
                    </Button>
                  ))}
                </div>
              </DropdownMenuContent>
            </DropdownMenu>

            <DropdownMenu onOpenChange={(open) => { if (open) ensureFiles(); }}>
              <Tip label="发送附件">
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="icon-sm" aria-label="附件" disabled={!!busy || mode === "note"}>
                    {busy === "file" ? <Spinner className="size-4" /> : <Paperclip strokeWidth={1.75} />}
                  </Button>
                </DropdownMenuTrigger>
              </Tip>
              <DropdownMenuContent side="top" align="start" className="w-72">
                <DropdownMenuGroup>
                  <DropdownMenuItem onSelect={() => fileInput.current?.click()}>
                    <Upload />
                    上传本地文件
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>资料库</DropdownMenuLabel>
                {files === null ? (
                  <div className="flex justify-center py-3 text-muted-foreground">
                    <Spinner />
                  </div>
                ) : files.length === 0 ? (
                  <div className="px-2.5 py-2 text-[12px] text-faint">没有文件</div>
                ) : (
                  <DropdownMenuGroup>
                    {files.map((f) => (
                      <DropdownMenuItem key={f.path} onSelect={() => void sendExisting(f.path)} title={f.path}>
                        <FileText />
                        <span className="min-w-0 flex-1 truncate">{f.name}</span>
                        <span className="text-[12px] text-faint">{fmtSize(f.size)}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            <input
              ref={fileInput}
              type="file"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void upload(f);
              }}
            />

            <DropdownMenu>
              <Tip label="AI 帮写或自动回复">
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!!busy || mode === "note"}
                    aria-label="AI 回复操作"
                    className="gap-1 px-2.5"
                  >
                    {busy === "draft" || busy === "reply" ? <Spinner className="size-3.5" /> : <Sparkles strokeWidth={1.75} />}
                    <span>AI</span>
                    <ChevronDown className="size-3.5 text-muted-foreground" />
                  </Button>
                </DropdownMenuTrigger>
              </Tip>
              <DropdownMenuContent side="top" align="start" className="w-40">
                <DropdownMenuGroup>
                  <DropdownMenuItem onSelect={() => void draft()}>AI 帮写草稿</DropdownMenuItem>
                  <DropdownMenuItem disabled={aiPending} onSelect={() => void reply()}>
                    让 AI 直接回复
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>

            <div className="flex flex-1 items-center gap-1.5 px-2 text-[12.5px] text-muted-foreground" role="status">
              {aiPending && (
                <>
                  <Spinner className="size-3.5" />
                  <span>AI 正在回复…</span>
                </>
              )}
            </div>

            <Button
              variant="default"
              title="Enter 发送 · Shift+Enter 换行"
              onClick={() => void send()}
              disabled={!text.trim() || !!busy}
              aria-label={mode === "note" ? "添加备注" : "发送"}
              className="px-4"
            >
              {busy === "send" && <Spinner className="size-3.5" />}
              <span>{mode === "note" ? "添加备注 (↵)" : "发送 (↵)"}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
});
