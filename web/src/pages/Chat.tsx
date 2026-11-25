// 聊天区：顶栏、转人工横幅、消息流、输入框；右侧挂骑手档案
import { forwardRef, memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  Bell,
  BellOff,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  MapPin,
  Paperclip,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  PenLine,
  Plus,
  RotateCcw,
  SendHorizontal,
  Smile,
  Sparkles,
  Upload,
  Wrench,
  X,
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
  type ActiveDraft,
  type AgentSummary,
  type Annotation,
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
import {
  AnnotationPopover,
  clearHighlights,
  paintHighlights,
  supportsHighlightApi,
  useAnnotations,
  useBubbleSelection,
  type AnnotationAnchor,
} from "./Annotate";
import Profile, { resolveAgent, useAssignAgent } from "./Profile";

const PAGE = 50;

const STATUS_LABEL = { bot: "AI 接待", draft: "草稿模式", human: "人工接管", resolved: "已解决" } as const;

export default function ContactPane({ id, fallbackName, agents, docked, profileOpen, setProfileOpen, onBack, onShowList }: {
  id: string; fallbackName?: string; agents: AgentSummary[];
  docked: boolean; profileOpen: boolean; setProfileOpen: (open: boolean) => void;
  onBack: () => void; onShowList?: () => void;
}) {
  const { contact, setContact, err, reload, setStatus: applyStatus } = useContact(id);
  const { assign, assigning } = useAssignAgent(id, agents, setContact);
  const profileId = useId();
  const profileDock = useRef<HTMLElement>(null);
  const profileToggle = useRef<HTMLButtonElement>(null);
  const [agentOpen, setAgentOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);
  const [showRecords, setShowRecords] = useState(false);
  const [muted, setMuted] = useState(() => isMuted(id));
  const composer = useRef<ComposerActions>(null);
  const draftCardRef = useRef<HTMLDivElement>(null);

  const status = contact?.conversation.status ?? "bot";
  const setStatus = async (s: ConvStatus) => {
    if (statusBusy) return;
    setStatusBusy(true);
    try { await applyStatus(s); }
    catch (e) { toast(errText(e), "error"); }
    finally { setStatusBusy(false); }
  };
  const name = String(contact?.meta.name ?? fallbackName ?? id);
  const owner = resolveAgent(agents, contact?.conversation.agent_id);
  const channel = contact?.conversation.channel;
  const openHandoffs = contact?.handoffs ?? [];
  const statusLabel = openHandoffs.length ? "待人工" : STATUS_LABEL[status];
  const openProfile = () => {
    if (!profileOpen) setProfileOpen(true);
    if (docked) requestAnimationFrame(() => profileDock.current?.focus());
  };
  const closeDock = () => {
    setProfileOpen(false);
    profileToggle.current?.focus();
  };
  const setActiveDraft = useCallback(
    (d: ActiveDraft | null) => {
      setContact((c) => (c ? { ...c, active_draft: d } : c));
      emit({ type: "draft", contact_id: id, draft: d });
    },
    [id, setContact],
  );
  const profileProps = {
    contact, onChange: setContact, agents, onAssign: assign, onStatus: setStatus,
    actionBusy: assigning || statusBusy, onDelete: onBack,
    onMessage(draft?: string) {
      if (!docked) setProfileOpen(false);
      requestAnimationFrame(() => {
        if (!draft && contact?.active_draft) {
          draftCardRef.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
        } else {
          composer.current?.focusReply(draft);
        }
      });
    },
  };
  const exportUrl = absUrl(`/api/contacts/${encodeURIComponent(id)}/export`);
  const triggerExport = (event: React.MouseEvent) => {
    setStatusOpen(false);
    const download = platform().download;
    if (download) {
      event.preventDefault();
      download(exportUrl, id + ".txt");
    }
  };
  const queueForHuman = async () => {
    if (statusBusy) return;
    setStatusBusy(true);
    try { setContact(await api.setStatus(id, "human", true)); }
    catch (error) { toast(errText(error), "error"); }
    finally { setStatusBusy(false); }
  };

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <section aria-label="聊天" className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
        <header className="chat-header">
          {!docked && <button className="icon-btn shrink-0" onClick={onBack} aria-label="返回会话列表"><ArrowLeft className="h-[18px] w-[18px]" /></button>}
          {onShowList && <button className="icon-btn shrink-0" onClick={onShowList} aria-label="展开会话列表"><PanelLeftOpen className="h-[18px] w-[18px]" /></button>}
          <h2 className="min-w-0 flex-1">
            <button type="button" className="flex w-full items-center gap-2.5 rounded text-left" onClick={openProfile}
              aria-label={`查看 ${name} 的档案${openHandoffs.length > 0 ? "，待人工处理" : ""}`}
              aria-expanded={profileOpen} aria-controls={docked && profileOpen ? profileId : undefined}
              aria-haspopup={docked ? undefined : "dialog"}>
              <span className="hidden sm:inline-flex"><Avatar name={name} size={34} /></span>
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-1.5 text-[15px] font-semibold leading-5">
                  <span className="truncate">{name}</span>
                  {openHandoffs.length > 0 && <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warn" aria-hidden />}
                </span>
                {channel && <span className="mt-0.5 block truncate text-2xs text-muted">{channelLabel(channel)}</span>}
              </span>
            </button>
          </h2>
          <div className="relative flex min-w-0 shrink items-center">
            <button className="btn-ghost min-w-0 max-w-[13rem]" onClick={() => setAgentOpen((v) => !v)}
              disabled={!contact || !agents.length || assigning} aria-expanded={agentOpen} aria-haspopup="menu"
              aria-label={`改派 AI 员工${owner ? `，当前 ${owner.name}` : ""}`} title="改派 AI 员工">
              {assigning ? <Spinner /> : <Bot className="h-4 w-4 shrink-0" />}
              <span className="hidden max-w-[6rem] truncate sm:inline lg:max-w-[10rem]">{owner?.name ?? "负责人"}</span>
              <ChevronDown className="hidden h-3 w-3 shrink-0 sm:block" />
            </button>
            <Popover open={agentOpen} onClose={() => setAgentOpen(false)} className="right-0 top-full max-h-64 w-52 overflow-y-auto">
              {agents.filter((agent) => agent.enabled || agent.id === owner?.id).map((agent) => (
                <button className="popover-action" role="menuitem" tabIndex={-1} key={agent.id} disabled={agent.id === owner?.id}
                  onClick={() => { setAgentOpen(false); void assign(agent.id); }}>
                  <Avatar name={agent.name} image={agent.avatar} size={22} />
                  <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                  {agent.id === owner?.id && <span className="shrink-0 text-2xs text-muted">当前</span>}
                </button>
              ))}
            </Popover>
          </div>
          <div className="relative shrink-0">
            <div className="flex items-center rounded-md border border-line">
              <button type="button" className="icon-btn w-7 rounded-r-none border-r border-line" disabled={!contact || statusBusy}
                aria-label={status === "resolved" ? "重新打开" : "标记已解决"} title={status === "resolved" ? "重新打开" : "标记已解决"}
                onClick={() => void setStatus(status === "resolved" ? "bot" : "resolved")}>
                <Check aria-hidden className="h-3.5 w-3.5" />
              </button>
              <button type="button" className="btn-ghost chat-status rounded-l-none px-2" aria-expanded={statusOpen} aria-haspopup="menu"
                aria-label={`会话状态，当前${statusLabel}`} onClick={() => setStatusOpen((v) => !v)} disabled={!contact || statusBusy}>
                <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", status === "human" ? "bg-warn" : status === "resolved" ? "bg-ok" : "bg-primary")} />
                <span className="chat-status-label">{statusLabel}</span><ChevronDown className="h-3 w-3" />
              </button>
            </div>
            <Popover open={statusOpen} onClose={() => setStatusOpen(false)} className="right-0 top-full w-44">
              {([["bot", "AI 接待"], ["draft", "草稿模式"], ["human", "人工接管"]] as const).map(([key, label]) => (
                <button key={key} className="popover-action" role="menuitemradio" aria-checked={status === key && !openHandoffs.length} tabIndex={-1}
                  onClick={() => { setStatusOpen(false); void setStatus(key); }}>
                  <span className="flex-1">{label}</span>
                  {status === key && !openHandoffs.length && <Check className="h-3.5 w-3.5 text-primary" />}
                </button>
              ))}
              {!openHandoffs.length && <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setStatusOpen(false); void queueForHuman(); }}>待人工</button>}
              <div className="my-1 border-t border-line" />
              <button className="popover-action" role="menuitemcheckbox" tabIndex={-1} aria-checked={showRecords} onClick={() => { setShowRecords(!showRecords); setStatusOpen(false); }}>
                {showRecords ? "隐藏插件记录" : "显示插件记录"}
              </button>
              <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => {
                muteConversation(id, !muted);
                setMuted(!muted);
                setStatusOpen(false);
              }}>{muted ? <BellOff className="h-4 w-4" /> : <Bell className="h-4 w-4" />}{muted ? "取消静音" : "静音会话"}</button>
              <a className="popover-action" role="menuitem" tabIndex={-1} href={exportUrl} download onClick={triggerExport}><Download className="h-4 w-4" />导出会话</a>
            </Popover>
          </div>
          <button ref={profileToggle} className="icon-btn shrink-0" onClick={() => setProfileOpen(!profileOpen)}
            aria-label={profileOpen ? "收起骑手档案" : "展开骑手档案"} aria-expanded={profileOpen} title="骑手档案"
            aria-controls={docked && profileOpen ? profileId : undefined} aria-haspopup={docked ? undefined : "dialog"}>
            {profileOpen ? <PanelRightClose className="h-[18px] w-[18px]" /> : <PanelRightOpen className="h-[18px] w-[18px]" />}
          </button>
        </header>

        {contact && openHandoffs.length > 0 && <HandoffBanner list={openHandoffs} onTake={() => setStatus("human")} busy={statusBusy} />}
        {err && !contact && <div className="bg-danger-soft px-4 py-2 text-2xs text-danger" role="alert">
          档案加载失败：{err} <button className="btn-outline" onClick={reload}>重试</button>
        </div>}

        <Thread id={id} name={name} showRecords={showRecords} aiPending={!!contact?.ai_pending} />
        {contact?.active_draft && (
          <DraftReviewCard
            id={id}
            draft={contact.active_draft}
            ownerName={owner?.name}
            cardRef={draftCardRef}
            onCleared={() => setActiveDraft(null)}
            onRegenerated={setActiveDraft}
          />
        )}
        <Composer
          ref={composer}
          id={id}
          status={status}
          aiPending={!!contact?.ai_pending && !openHandoffs.length && (status === "bot" || status === "draft")}
          onDraftCreated={setActiveDraft}
        />
      </section>

      {profileOpen && (docked
        ? <aside id={profileId} ref={profileDock} tabIndex={-1} aria-label="骑手档案"
            className="flex min-h-0 w-64 shrink-0 flex-col border-l border-line bg-panel xl:w-[320px]">
            <Profile {...profileProps} onClose={closeDock} />
          </aside>
        : <Modal open fullScreen title="骑手档案" onClose={() => setProfileOpen(false)}>
            <Profile {...profileProps} />
          </Modal>)}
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
      <button className={high ? "btn-danger" : "btn-primary"} onClick={onTake} disabled={busy}>
        我来接手
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- 消息流

function Thread({ id, name, showRecords, aiPending }: { id: string; name: string; showRecords: boolean; aiPending: boolean }) {
  const [msgs, setMsgs] = useState<Message[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [unseen, setUnseen] = useState(0);
  const [anchor, setAnchor] = useState<AnnotationAnchor | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const pendingScroll = useRef<"bottom" | { prevHeight: number } | null>("bottom");
  const seen = useRef(new Set<number>());
  // 使用上次 HTTP 同步的游标，避免重连时较新的 SSE 消息掩盖断线期间的记录。
  const syncedThrough = useRef<number | null>(null);
  const mobile = useMedia("(max-width: 639px)");
  const { list: annotations, byMessageId, reload: reloadAnnotations, save: saveAnnotation, patch: patchAnnotation, remove: removeAnnotation } = useAnnotations(id);
  const fallbackHighlight = !supportsHighlightApi();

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

  const items = useMemo(() => buildItems((msgs ?? []).filter((m) =>
    showRecords || m.kind !== "event" || m.meta?.event !== "tool"
  )), [msgs, showRecords]);

  const { mobilePending, clearMobilePending } = useBubbleSelection(box, {
    msgs: msgs ?? [],
    byMessageId,
    open: anchor !== null,
    mobile,
    onAnchor: setAnchor,
  });

  useEffect(() => {
    paintHighlights(
      box.current,
      annotations,
      anchor?.mode === "span" ? { mid: anchor.mid, start: anchor.start, end: anchor.end } : null,
    );
  }, [items, annotations, anchor]);

  useEffect(() => () => clearHighlights(), []);

  const openTurnAnnot = useCallback((mid: number) => {
    setAnchor({ mode: "turn", mid });
  }, []);
  const openDraftAnnot = useCallback((mid: number, annotationId: number) => {
    setAnchor({ mode: "draft_edit", mid, annotationId });
  }, []);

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
        ) : !items.length && !more ? (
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
                <MessageRow
                  key={it.key}
                  m={it.m}
                  first={it.first}
                  last={it.last}
                  name={name}
                  annotation={byMessageId.get(it.m.id)}
                  fallbackHighlight={fallbackHighlight}
                  onAnnotate={openTurnAnnot}
                  onOpenDraftAnnot={openDraftAnnot}
                />
              ),
            )}
          </div>
        )}
      </div>
      {mobile && mobilePending && !anchor && (
        <button
          type="button"
          className="anim-in absolute bottom-3 right-4 flex items-center gap-1 rounded-full bg-primary px-3 py-1.5 text-2xs font-medium text-primary-fg shadow-pop"
          onClick={() => {
            const next = mobilePending;
            clearMobilePending();
            window.getSelection()?.removeAllRanges();
            setAnchor(next);
          }}
        >
          <PenLine className="h-3.5 w-3.5" />
          标注
        </button>
      )}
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
      <AnnotationPopover
        anchor={anchor}
        threadRef={box}
        msgs={msgs ?? []}
        annotation={anchor ? (anchor.mode === "draft_edit" ? annotations.find((a) => a.id === anchor.annotationId) ?? byMessageId.get(anchor.mid) : byMessageId.get(anchor.mid)) : undefined}
        aiPending={aiPending}
        mobile={mobile}
        onSave={saveAnnotation}
        onPatch={patchAnnotation}
        onDelete={removeAnnotation}
        onReload={reloadAnnotations}
        onClose={() => setAnchor(null)}
      />
    </div>
  );
}

const MessageRow = memo(function MessageRow({
  m,
  first,
  last,
  name,
  annotation,
  fallbackHighlight,
  onAnnotate,
  onOpenDraftAnnot,
}: {
  m: Message;
  first: boolean;
  last: boolean;
  name: string;
  annotation?: Annotation;
  fallbackHighlight?: boolean;
  onAnnotate?: (mid: number) => void;
  onOpenDraftAnnot?: (mid: number, annotationId: number) => void;
}) {
  const s = side(m);
  if (s === "c") return <SystemRow m={m} />;
  const left = s === "l";
  const isAiText = m.role === "agent" && m.kind === "text";
  const tone = left ? "bg-bubble" : "bg-primary-soft";
  const radius = left
    ? cx("rounded-xl", !first && "rounded-tl-md", !last && "rounded-bl-md")
    : cx("rounded-xl", !first && "rounded-tr-md", !last && "rounded-br-md");
  return (
    <div className={cx("group flex gap-2", left ? "justify-start" : "justify-end", first ? "mt-3" : "mt-0.5")}>
      {left && <div className="w-7 shrink-0 self-end">{last && <Avatar name={name} size={28} />}</div>}
      <div className={cx("flex max-w-[78%] flex-col sm:max-w-[68%]", left ? "items-start" : "items-end")}>
        {m.kind === "file" ? (
          <FileCard m={m} right={!left} />
        ) : m.kind === "location" ? (
          <LocationCard m={m} />
        ) : (
          <div className="flex max-w-full items-center gap-1">
            {isAiText && onAnnotate && (
              <button
                type="button"
                data-annot-trigger={m.id}
                aria-label="标注这条回复"
                title="标注这条回复"
                onClick={() => onAnnotate(m.id)}
                className={cx(
                  "icon-btn h-6 w-6 shrink-0 text-faint transition-opacity hover:text-primary focus-visible:opacity-100",
                  annotation ? "opacity-75 group-hover:opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                )}
              >
                <PenLine className="h-3.5 w-3.5" />
              </button>
            )}
            <div
              data-mid={m.id}
              data-role={m.role}
              className={cx(
                "whitespace-pre-wrap break-words px-3.5 py-2 text-[14px] leading-relaxed text-fg",
                tone,
                radius,
                isAiText && annotation && fallbackHighlight && "annot-fallback",
              )}
            >
              {m.text}
            </div>
          </div>
        )}
        {last && (
          <div className="mt-1 flex items-center gap-1 px-1 text-[10.5px] text-faint">
            {!left && <span>{m.role === "agent" ? "AI" : "人工"} ·</span>}
            {clock(m.created_at)}
            {isAiText && annotation && onAnnotate && (
              <>
                <span>·</span>
                <button
                  type="button"
                  onClick={() => onAnnotate(m.id)}
                  aria-label={annotation.has_rewrite ? "已改写标注" : "已批注"}
                  title={annotation.has_rewrite ? "已改写标注" : "仅批注"}
                  className={cx(
                    "inline-flex items-center rounded px-0.5 leading-none hover:text-primary",
                    annotation.has_rewrite ? "font-semibold text-primary" : "text-muted opacity-80",
                  )}
                >
                  ✎
                </button>
              </>
            )}
            {m.role === "human" && annotation?.source === "draft_edit" && onOpenDraftAnnot && (
              <>
                <span>·</span>
                <button
                  type="button"
                  data-annot-trigger={m.id}
                  onClick={() => onOpenDraftAnnot(m.id, annotation.id)}
                  aria-label="查看或编辑草稿改写标注"
                  title="查看或编辑草稿改写标注"
                  className="inline-flex items-center gap-0.5 rounded px-0.5 font-medium text-primary hover:underline"
                >
                  草稿改写 ✎
                </button>
              </>
            )}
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
        <div className="flex max-w-[90%] items-center gap-2 rounded-full bg-hover px-3 py-1 text-2xs text-muted">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="shrink-0 whitespace-nowrap font-semibold">已转人工</span>
          {m.meta.reason && <span className="min-w-0 truncate text-fg/80" title={String(m.meta.reason)}>{String(m.meta.reason)}</span>}
          <span className="shrink-0 text-faint">{clock(m.created_at)}</span>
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
    <div className="my-2 flex justify-center px-6" title={m.meta?.error ? String(m.meta.error) : undefined}>
      <span className={cx("rounded-full px-3 py-1 text-center text-2xs", ev === "error" ? "bg-danger-soft text-danger" : "bg-hover text-muted")}>{m.text}</span>
    </div>
  );
}

// ---------------------------------------------------------------- 实时草稿审阅卡

function formatActionArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (!entries.length) return "";
  const text = entries.map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" · ");
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
}

function DraftReviewCard({
  id,
  draft,
  ownerName,
  cardRef,
  onCleared,
  onRegenerated,
}: {
  id: string;
  draft: ActiveDraft;
  ownerName?: string;
  cardRef?: RefObject<HTMLDivElement>;
  onCleared: () => void;
  onRegenerated: (d: ActiveDraft | null) => void;
}) {
  const origBubbles = useMemo(() => {
    if (draft.bubbles.length) return draft.bubbles;
    return draft.text ? draft.text.split("<sep>").map((s) => s.trim()).filter(Boolean) : [];
  }, [draft.bubbles, draft.text]);

  const [bubbles, setBubbles] = useState<string[]>(() => (origBubbles.length ? origBubbles : [""]));
  const [comment, setComment] = useState("");
  const [approvedIds, setApprovedIds] = useState<Set<string>>(() => new Set(draft.pending_actions.map((a) => a.id)));
  const [traceOpen, setTraceOpen] = useState(false);
  const [busy, setBusy] = useState<null | "send" | "regen" | "discard">(null);

  useEffect(() => {
    setBubbles(origBubbles.length ? origBubbles : [""]);
    setComment("");
    setApprovedIds(new Set(draft.pending_actions.map((a) => a.id)));
    setTraceOpen(false);
  }, [draft.id, origBubbles, draft.pending_actions]);

  const cleanedBubbles = useMemo(() => bubbles.map((b) => b.trim()).filter(Boolean), [bubbles]);
  const isTextEdited = useMemo(() => {
    const cur = cleanedBubbles.join("<sep>").replace(/\s+/g, "");
    const orig = origBubbles.join("<sep>").replace(/\s+/g, "");
    return cur !== orig;
  }, [cleanedBubbles, origBubbles]);
  const hasRejectedAction = approvedIds.size < draft.pending_actions.length;
  const isModified = isTextEdited || comment.trim().length > 0 || hasRejectedAction;
  const canSend = !busy && (cleanedBubbles.length > 0 || approvedIds.size > 0);

  const toggleAction = (aid: string) => {
    setApprovedIds((prev) => {
      const next = new Set(prev);
      if (next.has(aid)) next.delete(aid);
      else next.add(aid);
      return next;
    });
  };

  const reset = () => {
    setBubbles(origBubbles.length ? origBubbles : [""]);
    setApprovedIds(new Set(draft.pending_actions.map((a) => a.id)));
    setComment("");
  };

  const send = async () => {
    if (!canSend) return;
    setBusy("send");
    try {
      const res = await api.sendDraft(id, draft.id, {
        bubbles: cleanedBubbles,
        comment: comment.trim(),
        approved_action_ids: [...approvedIds],
      });
      for (const m of res.messages ?? []) emit({ type: "message", message: m });
      if (res.annotation) emit({ type: "annotation", contact_id: id, annotation: res.annotation });
      onCleared();
    } catch (e) {
      toast(`发送失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const regen = async () => {
    if (busy) return;
    setBusy("regen");
    try {
      const res = await api.agentDraft(id);
      onRegenerated(res.draft_obj ?? null);
    } catch (e) {
      toast(`生成失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const discard = async () => {
    if (busy) return;
    setBusy("discard");
    try {
      const res = await api.discardDraft(id, draft.id, comment.trim() || undefined);
      if (res.annotation) emit({ type: "annotation", contact_id: id, annotation: res.annotation });
      onCleared();
    } catch (e) {
      toast(`操作失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div ref={cardRef} onKeyDown={onKeyDown} className="shrink-0 bg-panel px-3 pt-2 sm:px-6" role="region" aria-label="AI 实时草稿">
      <div className="anim-in mx-auto max-w-[760px] overflow-hidden rounded-xl border border-primary/35 bg-panel">
        <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-primary-soft/45 px-3 py-1.5">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
          <span className="text-[12.5px] font-semibold text-fg">AI 草稿</span>
          {ownerName && <span className="text-2xs text-muted">· {ownerName}</span>}
          {draft.stale && <span className="pill pill-warn">有新消息</span>}
          {draft.tool_trace.length > 0 && (
            <button
              type="button"
              aria-expanded={traceOpen}
              onClick={() => setTraceOpen((v) => !v)}
              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-2xs text-muted hover:bg-hover hover:text-fg"
            >
              <Wrench className="h-3 w-3" aria-hidden />
              工具 {draft.tool_trace.length}
              <ChevronDown className={cx("h-3 w-3 transition-transform", traceOpen && "rotate-180")} aria-hidden />
            </button>
          )}
          <div className="ml-auto flex items-center gap-0.5">
            {isModified && (
              <button type="button" className="btn-ghost h-6 px-1.5 text-2xs" disabled={!!busy} onClick={reset}>
                还原
              </button>
            )}
            <button
              type="button"
              className="icon-btn h-6 w-6"
              aria-label="重新生成草稿"
              title="重新生成"
              disabled={!!busy}
              onClick={() => void regen()}
            >
              {busy === "regen" ? <Spinner className="h-3 w-3" /> : <RotateCcw className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              className="icon-btn h-6 w-6"
              aria-label="丢弃草稿"
              title="丢弃"
              disabled={!!busy}
              onClick={() => void discard()}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {traceOpen && draft.tool_trace.length > 0 && (
          <ul className="max-h-40 space-y-1.5 overflow-y-auto border-b border-line bg-sunken px-3 py-2 text-2xs" aria-label="草稿工具调用轨迹">
            {draft.tool_trace.map((ev, idx) => (
              <li key={idx} className="rounded border border-line bg-panel px-2 py-1.5">
                <div className="flex items-center gap-1.5 font-mono">
                  <span className="font-medium text-fg">{ev.name}</span>
                  {ev.staged ? <span className="pill pill-blue">待执行</span> : <span className={cx("pill", ev.ok ? "pill-ok" : "pill-red")}>{ev.ok ? "已查询" : "失败"}</span>}
                </div>
                {Object.keys(ev.arguments ?? {}).length > 0 && (
                  <div className="mt-1 truncate font-mono text-[11px] text-faint">{formatActionArgs(ev.arguments)}</div>
                )}
                {ev.result !== undefined && ev.result !== null && (
                  <div className="mt-0.5 line-clamp-2 break-all text-muted">{typeof ev.result === "string" ? ev.result : JSON.stringify(ev.result)}</div>
                )}
              </li>
            ))}
          </ul>
        )}

        <div className="space-y-2 p-3">
          <div className="space-y-1.5">
            {bubbles.map((text, idx) => (
              <div key={idx} className="flex items-start gap-1">
                <textarea
                  rows={Math.min(5, Math.max(1, text.split("\n").length))}
                  value={text}
                  onChange={(e) => setBubbles((prev) => prev.map((x, i) => (i === idx ? e.target.value : x)))}
                  placeholder="编辑 AI 回复内容…"
                  aria-label={bubbles.length > 1 ? `第 ${idx + 1} 条草稿气泡` : "草稿内容"}
                  className="block w-full resize-y rounded-md border border-line bg-panel px-2.5 py-1.5 text-[14px] leading-relaxed text-fg outline-none placeholder:text-faint focus:border-primary/60 focus:ring-2 focus:ring-primary/15"
                />
                {bubbles.length > 1 && (
                  <button
                    type="button"
                    className="icon-btn mt-0.5 h-7 w-7 shrink-0"
                    aria-label={`删除第 ${idx + 1} 条气泡`}
                    onClick={() => setBubbles((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              className="inline-flex items-center gap-1 text-2xs text-muted hover:text-fg"
              onClick={() => setBubbles((prev) => [...prev, ""])}
            >
              <Plus className="h-3 w-3" />
              加一条气泡
            </button>
          </div>

          {draft.pending_actions.length > 0 && (
            <div className="rounded-md border border-line bg-sunken/70 px-2.5 py-1.5">
              <div className="mb-1 text-2xs font-medium text-muted">待执行操作</div>
              <div className="flex flex-col gap-0.5">
                {draft.pending_actions.map((act) => (
                  <label key={act.id} className="check-row min-h-7 cursor-pointer text-[12.5px]">
                    <input
                      type="checkbox"
                      checked={approvedIds.has(act.id)}
                      onChange={() => toggleAction(act.id)}
                    />
                    <span className="font-mono text-fg">{act.name}</span>
                    {Object.keys(act.arguments ?? {}).length > 0 && (
                      <span className="min-w-0 truncate text-2xs text-muted" title={JSON.stringify(act.arguments)}>
                        {formatActionArgs(act.arguments)}
                      </span>
                    )}
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="批注（选填）"
              aria-label="草稿批注"
              className="input h-8 min-w-[160px] flex-1 text-[13px]"
            />
            <button type="button" className="btn-ghost h-8 px-2.5 text-[12.5px]" disabled={!!busy} onClick={() => void discard()}>
              丢弃
            </button>
            <button
              type="button"
              className="btn-primary h-8 px-3 text-[12.5px]"
              disabled={!canSend}
              title="⌘/Ctrl+Enter 发送"
              onClick={() => void send()}
            >
              {busy === "send" ? <Spinner className="h-3.5 w-3.5" /> : <SendHorizontal className="h-3.5 w-3.5" />}
              {isModified ? "改稿发送" : "发送"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 输入框

type ComposerActions = { focusReply(draft?: string): void };
const Composer = forwardRef<
  ComposerActions,
  { id: string; status: ConvStatus; aiPending: boolean; onDraftCreated: (d: ActiveDraft | null) => void }
>(function Composer({ id, status, aiPending, onDraftCreated }, ref) {
  const [text, setText] = useState("");
  const draftIdRef = useRef<string | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [busy, setBusy] = useState<null | "send" | "draft" | "reply" | "file">(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [files, setFiles] = useState<FileEntry[] | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => ({
    focusReply(draft) {
      if (draft !== undefined) {
        draftIdRef.current = null;
        setText(draft);
      }
      ta.current?.focus();
    },
  }), []);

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
    const activeDraftId = draftIdRef.current;
    try {
      pushMsg(await api.send(id, t, activeDraftId));
      draftIdRef.current = null;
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
      const res = await api.agentDraft(id);
      if (res.draft_obj) {
        onDraftCreated(res.draft_obj);
      } else if (res.draft) {
        draftIdRef.current = res.draft_id ?? null;
        setText(res.draft);
        ta.current?.focus();
      }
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
            onChange={(e) => {
              const v = e.target.value;
              if (!v.trim()) draftIdRef.current = null;
              setText(v);
            }}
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
              <button className="icon-btn" onClick={() => setEmojiOpen(!emojiOpen)} aria-label="表情" title="表情" aria-expanded={emojiOpen} aria-haspopup="menu" disabled={!!busy}><Smile className="h-[18px] w-[18px]" /></button>
              <Popover open={emojiOpen} onClose={() => setEmojiOpen(false)} className="bottom-full left-0 flex gap-1 p-1">
                {["🙂", "👍", "🙏", "✅", "📍", "👋"].map((emoji) => <button key={emoji} role="menuitem" tabIndex={-1} className="icon-btn" onClick={() => {
                  const el = ta.current;
                  const start = el?.selectionStart ?? text.length;
                  setText(text.slice(0, start) + emoji + text.slice(el?.selectionEnd ?? start));
                  setEmojiOpen(false);
                  requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(start + emoji.length, start + emoji.length); });
                }}>{emoji}</button>)}
              </Popover>
            </div>
            <div className="relative">
              <button className="icon-btn" onClick={openAttach} aria-label="附件" title="附件" aria-expanded={attachOpen} aria-haspopup="menu" disabled={!!busy}>
                {busy === "file" ? <Spinner /> : <Paperclip className="h-[18px] w-[18px]" />}
              </button>
              <Popover open={attachOpen} onClose={() => setAttachOpen(false)} className="bottom-10 left-0 w-72">
                <button
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-[13px] hover:bg-hover"
                  role="menuitem" tabIndex={-1}
                  onClick={() => { setAttachOpen(false); fileInput.current?.click(); }}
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
                        role="menuitem" tabIndex={-1}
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
              <button className="btn-ghost" onClick={() => setAiOpen((v) => !v)} disabled={!!busy} aria-expanded={aiOpen} aria-haspopup="menu" aria-label="AI 回复操作">
                {busy === "draft" || busy === "reply" ? <Spinner /> : <Sparkles className="h-4 w-4" />}
                AI <ChevronDown className="h-3 w-3" />
              </button>
              <Popover open={aiOpen} onClose={() => setAiOpen(false)} className="bottom-full left-0 w-40">
                <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setAiOpen(false); void draft(); }}>生成草稿</button>
                <button className="popover-action" role="menuitem" tabIndex={-1} disabled={aiPending} onClick={() => { setAiOpen(false); void reply(); }}>直接回复</button>
              </Popover>
            </div>
            <div className="flex flex-1 items-center gap-1.5 px-2 text-2xs text-muted" role="status">
              {aiPending && <><Spinner className="h-3 w-3" />{status === "draft" ? "AI 正在起草" : "AI 正在回复"}</>}
            </div>
            <button
              className="btn-primary"
              title="Enter 发送 · Shift+Enter 换行"
              onClick={send}
              disabled={!text.trim() || !!busy}
              aria-label="发送"
            >
              {busy === "send" ? <Spinner className="h-3.5 w-3.5" /> : <SendHorizontal className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">发送 (↵)</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});
