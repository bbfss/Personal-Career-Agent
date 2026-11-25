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
  type ToolFeedbackItem,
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

const STATUS_LABEL = { bot: "AI 接待", draft: "人机交互", human: "人工接管", resolved: "已解决" } as const;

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
  // 底部只保留一个工作区：有待审批草稿时显示草稿，客服可临时切到手写回复（两者保持挂载以保留输入）
  const [manualReply, setManualReply] = useState(false);
  const activeDraftId = contact?.active_draft?.id ?? null;
  useEffect(() => {
    if (!activeDraftId) setManualReply(false);
  }, [activeDraftId]);
  const hasDraft = !!contact?.active_draft;
  const showDraftDock = hasDraft && !manualReply;

  const status = contact?.conversation.status ?? "bot";
  const collabMode = status === "draft";
  const setStatus = async (s: ConvStatus) => {
    if (statusBusy) return;
    setStatusBusy(true);
    try {
      await applyStatus(s);
    }
    catch (e) { toast(errText(e), "error"); }
    finally { setStatusBusy(false); }
  };
  const name = String(contact?.meta.name ?? fallbackName ?? id);
  const owner = resolveAgent(agents, contact?.conversation.agent_id);
  const channel = contact?.conversation.channel;
  const openHandoffs = contact?.handoffs ?? [];
  const isCollab = collabMode && !openHandoffs.length;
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
  const clearActiveDraft = useCallback(
    (clearedId: string) => {
      setContact((c) => {
        if (!c) return c;
        if (c.active_draft && c.active_draft.id !== clearedId) return c;
        return { ...c, active_draft: null };
      });
      emit({ type: "draft", contact_id: id, draft: null, cleared_id: clearedId });
    },
    [id, setContact],
  );
  const profileProps = {
    contact, onChange: setContact, agents, onAssign: assign, onStatus: setStatus,
    actionBusy: assigning || statusBusy, onDelete: onBack,
    onMessage(draft?: string) {
      if (!docked) setProfileOpen(false);
      const toDraft = !draft && showDraftDock;
      if (!toDraft && hasDraft) setManualReply(true);
      requestAnimationFrame(() => {
        if (toDraft) {
          draftCardRef.current?.querySelector<HTMLElement>("textarea, button")?.focus();
        } else {
          composer.current?.focusReply(draft);
        }
      });
    },
  };
  const startManualReply = () => {
    setManualReply(true);
    requestAnimationFrame(() => composer.current?.focusReply());
  };
  const returnToDraft = () => {
    setManualReply(false);
    requestAnimationFrame(() => draftCardRef.current?.querySelector<HTMLElement>("textarea, button")?.focus());
  };
  const statusDot = openHandoffs.length || status === "human"
    ? "bg-warn"
    : status === "resolved" ? "bg-ok" : isCollab ? "bg-primary" : "bg-faint";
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
          <button type="button" className={cx("icon-btn shrink-0", status === "resolved" && "text-ok hover:text-ok")} disabled={!contact || statusBusy}
            aria-label={status === "resolved" ? "重新打开" : "标记已解决"} title={status === "resolved" ? "重新打开" : "标记已解决"}
            aria-pressed={status === "resolved"}
            onClick={() => void setStatus(status === "resolved" ? "bot" : "resolved")}>
            <Check aria-hidden className="h-4 w-4" />
          </button>
          <div className="relative shrink-0">
            <button
              type="button"
              className="btn-ghost chat-status px-2"
              aria-expanded={statusOpen}
              aria-haspopup="menu"
              aria-label={`会话状态，当前${statusLabel}`}
              onClick={() => setStatusOpen((v) => !v)}
              disabled={!contact || statusBusy}
            >
              <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", statusDot)} aria-hidden />
              <span className="chat-status-label">{statusLabel}</span>
              <ChevronDown className="hidden h-3 w-3 shrink-0 sm:block" aria-hidden />
            </button>
            <Popover open={statusOpen} onClose={() => setStatusOpen(false)} className="right-0 top-full w-44">
              {([["bot", "AI 接待"], ["draft", "人机交互"], ["human", "人工接管"]] as const).map(([key, label]) => (
                <button key={key} className="popover-action" role="menuitemradio" aria-checked={status === key && !openHandoffs.length} tabIndex={-1}
                  onClick={() => { setStatusOpen(false); void setStatus(key); }}>
                  <span className="flex-1">{label}</span>
                  {status === key && !openHandoffs.length && <Check className="h-3.5 w-3.5 text-primary" aria-hidden />}
                </button>
              ))}
              {!openHandoffs.length && <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setStatusOpen(false); void queueForHuman(); }}>待人工</button>}
              <div className="my-1 border-t border-line" />
              <button
                className="popover-action"
                role="menuitemcheckbox"
                tabIndex={-1}
                aria-checked={showRecords || collabMode}
                disabled={collabMode}
                onClick={() => { setShowRecords((v) => !v); setStatusOpen(false); }}
              >
                <span className="flex-1">显示插件记录</span>
                {(showRecords || collabMode) && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />}
              </button>
              <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => {
                muteConversation(id, !muted);
                setMuted(!muted);
                setStatusOpen(false);
              }}>{muted ? <BellOff className="h-4 w-4" aria-hidden /> : <Bell className="h-4 w-4" aria-hidden />}{muted ? "取消静音" : "静音会话"}</button>
              <a className="popover-action" role="menuitem" tabIndex={-1} href={exportUrl} download onClick={triggerExport}><Download className="h-4 w-4" aria-hidden />导出会话</a>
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

        <Thread id={id} name={name} showRecords={showRecords} collabMode={collabMode} aiPending={!!contact?.ai_pending} />
        {contact?.active_draft && (
          <CollabApprovalCard
            id={id}
            draft={contact.active_draft}
            ownerName={owner?.name}
            cardRef={draftCardRef}
            hidden={!showDraftDock}
            onManualReply={startManualReply}
            onCleared={clearActiveDraft}
            onRegenerated={setActiveDraft}
          />
        )}
        <Composer
          ref={composer}
          id={id}
          status={status}
          aiPending={!!contact?.ai_pending && !openHandoffs.length && (status === "bot" || status === "draft")}
          hidden={showDraftDock}
          onReturnToDraft={hasDraft && manualReply ? returnToDraft : undefined}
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

function Thread({
  id,
  name,
  showRecords,
  collabMode,
  aiPending,
}: {
  id: string;
  name: string;
  showRecords: boolean;
  collabMode: boolean;
  aiPending: boolean;
}) {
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
  const displayTools = showRecords || collabMode;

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
        if (m.kind !== "event" || m.meta?.event !== "tool" || displayTools) {
          if (atBottom.current || m.role === "human") pendingScroll.current = "bottom";
          else setUnseen((n) => n + 1);
        }
        if (m.role === "customer" && !document.hidden) void api.markRead(id, m.id).catch(() => {});
      }),
    [id, displayTools],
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
    displayTools || m.kind !== "event" || m.meta?.event !== "tool"
  )), [msgs, displayTools]);

  // 将历史工具事件映射到对应 AI 轮次及步骤序号：带 turn_id 时仅精确匹配，无 turn_id 的历史事件按后端边界绑定
  const toolTurnMap = useMemo(() => {
    const map = new Map<number, { anchorMid: number; stepIndex: number; toolName: string }>();
    const all = msgs ?? [];
    const anchorByTurn = new Map<string, number>();
    for (const m of all) {
      if (m.kind !== "text") continue;
      const tid = typeof m.meta?.turn_id === "string" ? m.meta.turn_id.trim() : "";
      if (tid && m.role === "agent" && !anchorByTurn.has(tid)) {
        anchorByTurn.set(tid, m.id);
      }
      if (m.role === "human" && m.meta?.draft_id) {
        const ann = byMessageId.get(m.id);
        if (ann?.source === "draft_edit") {
          if (tid && !anchorByTurn.has(tid)) anchorByTurn.set(tid, m.id);
          const did = typeof m.meta.draft_id === "string" ? m.meta.draft_id.trim() : "";
          if (did && !anchorByTurn.has(`draft:${did}`)) anchorByTurn.set(`draft:${did}`, m.id);
        }
      }
    }
    const isLegacyBoundary = (x: Message) => {
      if (x.role === "customer" || x.role === "human") return true;
      if (x.role === "system" && x.kind === "event" && x.meta?.event === "handoff") return true;
      if (x.role === "agent" && typeof x.meta?.turn_id === "string" && x.meta.turn_id.trim()) return true;
      return false;
    };
    const firstLegacyAnchorFrom = (idx: number) => {
      let anchor = all[idx].id;
      for (let k = idx - 1; k >= 0; k--) {
        if (isLegacyBoundary(all[k])) break;
        if (all[k].kind === "text" && all[k].role === "agent") anchor = all[k].id;
      }
      return anchor;
    };
    const stepByTurn = new Map<string, number>();
    for (let i = 0; i < all.length; i++) {
      const m = all[i];
      if (m.kind !== "event" || m.meta?.event !== "tool") continue;
      const toolName = String(m.meta?.name || "").trim();
      if (!toolName) continue;
      const tid = typeof m.meta?.turn_id === "string" ? m.meta.turn_id.trim() : "";
      let anchorMid: number | undefined;
      if (tid) {
        anchorMid = anchorByTurn.get(tid);
      } else {
        for (let j = i + 1; j < all.length; j++) {
          if (isLegacyBoundary(all[j])) break;
          if (all[j].kind === "text" && all[j].role === "agent") {
            anchorMid = firstLegacyAnchorFrom(j);
            break;
          }
        }
        if (anchorMid === undefined) {
          for (let j = i - 1; j >= 0; j--) {
            if (isLegacyBoundary(all[j])) break;
            if (all[j].kind === "text" && all[j].role === "agent") {
              anchorMid = firstLegacyAnchorFrom(j);
              break;
            }
          }
        }
      }
      if (anchorMid === undefined) continue;
      const key = tid || `mid:${anchorMid}`;
      const stepIndex = stepByTurn.get(key) ?? 0;
      stepByTurn.set(key, stepIndex + 1);
      map.set(m.id, { anchorMid, stepIndex, toolName });
    }
    return map;
  }, [msgs, byMessageId]);

  const handleToolFeedback = useCallback(
    async (anchorMid: number, stepIndex: number, toolName: string, reason: string | null) => {
      const existing = byMessageId.get(anchorMid);
      const prevList: ToolFeedbackItem[] = existing?.tool_feedback ?? [];
      const filtered = prevList.filter((it) => !(it.step_index === stepIndex && it.tool_name === toolName));
      const trimmed = (reason ?? "").trim();
      const nextList: ToolFeedbackItem[] = trimmed
        ? [...filtered, { step_index: stepIndex, tool_name: toolName, verdict: "issue", reason: trimmed }]
        : filtered;

      try {
        if (existing?.source === "draft_edit") {
          if (!nextList.length && !existing.has_rewrite && !existing.comment.trim()) {
            await removeAnnotation(existing.id);
          } else {
            await patchAnnotation(existing.id, {
              tool_feedback: nextList,
              revision: existing.revision,
            });
          }
        } else if (!nextList.length) {
          if (!existing) return;
          if (existing.edits.length > 0 || existing.comment.trim()) {
            await saveAnnotation(anchorMid, {
              edits: existing.edits,
              comment: existing.comment,
              tool_feedback: [],
              revision: existing.revision,
            });
          } else {
            await removeAnnotation(existing.id);
          }
        } else {
          await saveAnnotation(anchorMid, {
            edits: existing?.edits ?? [],
            comment: existing?.comment ?? "",
            tool_feedback: nextList,
            revision: existing ? existing.revision : 0,
          });
        }
      } catch (e) {
        toast(`保存工具标错失败：${errText(e)}`, "error");
        void reloadAnnotations();
        throw e;
      }
    },
    [byMessageId, patchAnnotation, reloadAnnotations, removeAnnotation, saveAnnotation],
  );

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
                  collabMode={collabMode}
                  annotation={byMessageId.get(it.m.id)}
                  toolBind={toolTurnMap.get(it.m.id)}
                  toolAnnotation={toolTurnMap.has(it.m.id) ? byMessageId.get(toolTurnMap.get(it.m.id)!.anchorMid) : undefined}
                  fallbackHighlight={fallbackHighlight}
                  onAnnotate={openTurnAnnot}
                  onOpenDraftAnnot={openDraftAnnot}
                  onToolFeedback={handleToolFeedback}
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
  collabMode,
  annotation,
  toolBind,
  toolAnnotation,
  fallbackHighlight,
  onAnnotate,
  onOpenDraftAnnot,
  onToolFeedback,
}: {
  m: Message;
  first: boolean;
  last: boolean;
  name: string;
  collabMode?: boolean;
  annotation?: Annotation;
  toolBind?: { anchorMid: number; stepIndex: number; toolName: string };
  toolAnnotation?: Annotation;
  fallbackHighlight?: boolean;
  onAnnotate?: (mid: number) => void;
  onOpenDraftAnnot?: (mid: number, annotationId: number) => void;
  onToolFeedback?: (anchorMid: number, stepIndex: number, toolName: string, reason: string | null) => Promise<void>;
}) {
  const s = side(m);
  if (s === "c") {
    const existingToolFb = toolBind
      ? (toolAnnotation?.tool_feedback ?? []).find(
          (tf) => tf.step_index === toolBind.stepIndex && tf.tool_name === toolBind.toolName,
        )
      : undefined;
    return (
      <SystemRow
        m={m}
        toolBind={toolBind}
        toolFeedback={existingToolFb}
        onToolFeedback={onToolFeedback}
      />
    );
  }
  const left = s === "l";
  const isAiText = m.role === "agent" && m.kind === "text";
  const isDraftAnnot = annotation?.source === "draft_edit";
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
                onClick={() => (isDraftAnnot && annotation && onOpenDraftAnnot ? onOpenDraftAnnot(m.id, annotation.id) : onAnnotate(m.id))}
                className={cx(
                  "icon-btn h-6 w-6 shrink-0 text-faint transition-opacity hover:text-primary focus-visible:opacity-100",
                  annotation
                    ? "opacity-60 group-hover:opacity-100"
                    : collabMode
                      ? "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-40"
                      : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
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
            {isAiText && annotation && !isDraftAnnot && onAnnotate && (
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
            {isDraftAnnot && annotation && onOpenDraftAnnot && (
              <>
                <span>·</span>
                <button
                  type="button"
                  data-annot-trigger={m.id}
                  onClick={() => onOpenDraftAnnot(m.id, annotation.id)}
                  aria-label="查看或编辑人机交互审批记录"
                  title="查看或编辑人机交互审批记录"
                  className="inline-flex items-center rounded px-0.5 text-muted transition-colors hover:text-fg"
                >
                  人机交互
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

function SystemRow({
  m,
  toolBind,
  toolFeedback,
  onToolFeedback,
}: {
  m: Message;
  toolBind?: { anchorMid: number; stepIndex: number; toolName: string };
  toolFeedback?: ToolFeedbackItem;
  onToolFeedback?: (anchorMid: number, stepIndex: number, toolName: string, reason: string | null) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [flagOpen, setFlagOpen] = useState(false);
  const [flagReason, setFlagReason] = useState(toolFeedback?.reason ?? "");
  const [savingFlag, setSavingFlag] = useState(false);

  useEffect(() => {
    setFlagReason(toolFeedback?.reason ?? "");
  }, [toolFeedback?.reason]);

  const ev = m.meta?.event;
  if (m.kind === "event" && ev === "handoff") {
    return (
      <div className="my-3 flex justify-center">
        <div className="flex max-w-[90%] items-center gap-2 rounded-full bg-hover px-3 py-1 text-2xs text-muted">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="shrink-0 whitespace-nowrap font-semibold">已转人工</span>
          {m.meta.reason && <span className="min-w-0 truncate text-fg/80" title={String(m.meta.reason)}>{String(m.meta.reason)}</span>}
          <span className="shrink-0 text-faint">{clock(m.created_at)}</span>
        </div>
      </div>
    );
  }
  if (m.kind === "event" && ev === "tool") {
    const ok = m.meta.ok !== false;
    const toolName = String(m.meta.name ?? "tool");
    const argsObj = (m.meta.arguments && typeof m.meta.arguments === "object" ? m.meta.arguments : {}) as Record<string, unknown>;
    const argsBrief = formatActionArgs(argsObj);
    const canFlag = Boolean(toolBind && onToolFeedback);

    const submitFlag = async () => {
      if (!toolBind || !onToolFeedback || !flagReason.trim() || savingFlag) return;
      setSavingFlag(true);
      try {
        await onToolFeedback(toolBind.anchorMid, toolBind.stepIndex, toolBind.toolName, flagReason.trim());
        setFlagOpen(false);
      } finally {
        setSavingFlag(false);
      }
    };

    const removeFlag = async () => {
      if (!toolBind || !onToolFeedback || savingFlag) return;
      setSavingFlag(true);
      try {
        await onToolFeedback(toolBind.anchorMid, toolBind.stepIndex, toolBind.toolName, null);
        setFlagOpen(false);
      } finally {
        setSavingFlag(false);
      }
    };

    return (
      <div className="group/tool my-1 flex justify-end">
        <div className="w-full max-w-[78%] text-2xs sm:max-w-[68%]">
          <div className="flex min-h-6 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              aria-label={`${toolName} 调用详情`}
              className="flex min-w-0 flex-1 items-center gap-1 rounded text-left text-faint transition-colors hover:text-fg"
            >
              <ChevronRight className={cx("h-3 w-3 shrink-0 transition-transform", open && "rotate-90")} aria-hidden />
              <span className="max-w-[60%] shrink-0 truncate font-mono text-muted">{toolName}</span>
              {argsBrief && <span className="min-w-0 truncate font-mono">{argsBrief}</span>}
            </button>
            {!ok && <span className="shrink-0 text-danger">失败</span>}
            {canFlag && (
              <button
                type="button"
                onClick={() => setFlagOpen((v) => !v)}
                aria-expanded={flagOpen}
                aria-label={toolFeedback ? `编辑 ${toolName} 的标错` : `标记 ${toolName} 有误`}
                className={cx(
                  "text-action h-5 px-1",
                  toolFeedback
                    ? "text-warn hover:text-warn"
                    : "text-faint opacity-0 focus-visible:opacity-100 group-hover/tool:opacity-100 group-focus-within/tool:opacity-100 [@media(hover:none)]:opacity-100",
                  flagOpen && "opacity-100",
                )}
              >
                {toolFeedback ? "已标错" : "标错"}
              </button>
            )}
          </div>

          {toolFeedback && !flagOpen && (
            <p className="ml-4 break-words text-warn">{toolFeedback.reason}</p>
          )}

          {open && (
            <div className="anim-in mb-1.5 ml-1.5 mt-0.5 space-y-1.5 border-l border-line pl-3">
              <div>
                <div className="text-faint">参数</div>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-2xs text-muted">
                  {JSON.stringify(argsObj, null, 2)}
                </pre>
              </div>
              {(m.meta.result !== undefined || m.meta.error !== undefined) && (
                <div>
                  <div className="text-faint">{m.meta.error !== undefined ? "错误" : "结果"}</div>
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-2xs text-muted">
                    {typeof (m.meta.error ?? m.meta.result) === "string"
                      ? String(m.meta.error ?? m.meta.result)
                      : JSON.stringify(m.meta.error ?? m.meta.result, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          )}

          {flagOpen && canFlag && (
            <div className="anim-in ml-4 flex items-center gap-0.5 border-b border-line transition-colors focus-within:border-primary/50">
              <input
                type="text"
                autoFocus
                value={flagReason}
                onChange={(e) => setFlagReason(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void submitFlag();
                  } else if (e.key === "Escape") {
                    setFlagOpen(false);
                  }
                }}
                placeholder={`${toolName} 哪里有误…`}
                aria-label={`${toolName} 标错原因`}
                className="dock-input h-7 flex-1 text-2xs"
              />
              {toolFeedback && (
                <button type="button" disabled={savingFlag} onClick={() => void removeFlag()} className="text-action hover:text-danger">
                  移除
                </button>
              )}
              <button type="button" disabled={savingFlag} onClick={() => setFlagOpen(false)} className="text-action">
                取消
              </button>
              <button
                type="button"
                disabled={savingFlag || !flagReason.trim()}
                onClick={() => void submitFlag()}
                className="text-action font-medium text-primary hover:text-primary"
              >
                {savingFlag && <Spinner className="h-3 w-3" />}
                保存
              </button>
            </div>
          )}
        </div>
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

// ---------------------------------------------------------------- 人机交互实时审批卡

function formatActionArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (!entries.length) return "";
  const text = entries.map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" · ");
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
}

function parseDraftBubbles(d: ActiveDraft): string[] {
  if (d.bubbles.length) return d.bubbles;
  return d.text ? d.text.split("<sep>").map((s) => s.trim()).filter(Boolean) : [];
}

function CollabApprovalCard({
  id,
  draft,
  ownerName,
  cardRef,
  hidden,
  onManualReply,
  onCleared,
  onRegenerated,
}: {
  id: string;
  draft: ActiveDraft;
  ownerName?: string;
  cardRef?: RefObject<HTMLDivElement>;
  hidden?: boolean;
  onManualReply: () => void;
  onCleared: (clearedId: string) => void;
  onRegenerated: (d: ActiveDraft | null) => void;
}) {
  const origBubbles = useMemo(() => parseDraftBubbles(draft), [draft.bubbles, draft.text]);
  const readonlyTrace = useMemo(
    () => (draft.tool_trace ?? []).filter((ev) => !ev.staged),
    [draft.tool_trace],
  );

  const [actionDecisions, setActionDecisions] = useState<Record<string, "approved" | "rejected">>(() =>
    Object.fromEntries(draft.pending_actions.map((a) => [a.id, "approved" as const])),
  );
  const [actionReasons, setActionReasons] = useState<Record<string, string>>({});
  const [replyRejected, setReplyRejected] = useState(false);
  const [bubbles, setBubbles] = useState<string[]>(() => (origBubbles.length ? origBubbles : [""]));
  const [replyReason, setReplyReason] = useState("");
  const [traceOpen, setTraceOpen] = useState(false);
  const [busy, setBusy] = useState<null | "send" | "retry" | "regen" | "discard">(null);

  const latestDraftRef = useRef(draft);
  latestDraftRef.current = draft;

  useEffect(() => {
    const d = latestDraftRef.current;
    const nextOrig = parseDraftBubbles(d);
    setActionDecisions(Object.fromEntries(d.pending_actions.map((a) => [a.id, "approved" as const])));
    setActionReasons({});
    setReplyRejected(false);
    setBubbles(nextOrig.length ? nextOrig : [""]);
    setReplyReason("");
    setTraceOpen(false);
  }, [draft.id]);

  const approvedIds = useMemo(
    () => draft.pending_actions.filter((a) => actionDecisions[a.id] !== "rejected").map((a) => a.id),
    [draft.pending_actions, actionDecisions],
  );
  const rejectedActionIds = useMemo(
    () => draft.pending_actions.filter((a) => actionDecisions[a.id] === "rejected").map((a) => a.id),
    [draft.pending_actions, actionDecisions],
  );

  const activeBubbles = useMemo(
    () => (replyRejected ? bubbles.map((b) => b.trim()).filter(Boolean) : origBubbles),
    [replyRejected, bubbles, origBubbles],
  );
  const isTextEdited = useMemo(() => {
    if (!replyRejected) return false;
    const cur = activeBubbles.join("<sep>").replace(/\s+/g, "");
    const orig = origBubbles.join("<sep>").replace(/\s+/g, "");
    return cur !== orig;
  }, [replyRejected, activeBubbles, origBubbles]);
  const hasReply = origBubbles.length > 0;
  const hasAnyRejection = replyRejected || rejectedActionIds.length > 0;
  const canSend = !busy
    && (activeBubbles.length > 0 || approvedIds.length > 0)
    && (!replyRejected || isTextEdited);

  const combinedRetryReason = useMemo(() => {
    const parts: string[] = [];
    for (const act of draft.pending_actions) {
      if (actionDecisions[act.id] === "rejected") {
        const r = (actionReasons[act.id] ?? "").trim();
        if (r) parts.push(`[${act.name}] ${r}`);
      }
    }
    if (replyRejected && replyReason.trim()) parts.push(replyReason.trim());
    return parts.join("；");
  }, [draft.pending_actions, actionDecisions, actionReasons, replyRejected, replyReason]);

  const send = async () => {
    if (!canSend) return;
    setBusy("send");
    const rejReasonMap: Record<string, string> = {};
    for (const aid of rejectedActionIds) {
      const r = (actionReasons[aid] ?? "").trim();
      if (r) rejReasonMap[aid] = r;
    }
    try {
      const res = await api.sendDraft(id, draft.id, {
        bubbles: activeBubbles,
        comment: replyRejected ? replyReason.trim() : "",
        approved_action_ids: approvedIds,
        ...(Object.keys(rejReasonMap).length ? { rejected_action_reasons: rejReasonMap } : {}),
      });
      for (const m of res.messages ?? []) emit({ type: "message", message: m });
      if (res.annotation) emit({ type: "annotation", contact_id: id, annotation: res.annotation });
      const failedActions = (res.action_results ?? []).filter((r) => r && r.ok === false);
      if (failedActions.length > 0) {
        const detail = failedActions
          .map((r) => {
            const tool = typeof r.name === "string" && r.name ? r.name : "工具";
            const msg = typeof r.error === "string" && r.error.trim() ? `（${r.error.trim()}）` : "";
            return `${tool}${msg}`;
          })
          .join("、");
        toast(`部分操作执行失败：${detail}`, "error");
      }
      if (res.draft) {
        onRegenerated(res.draft);
      } else {
        onCleared(draft.id);
      }
    } catch (e) {
      toast(`发送失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const retryWithFeedback = async () => {
    const reason = combinedRetryReason.trim();
    if (!reason || busy) return;
    setBusy("retry");
    try {
      const res = await api.retryDraft(id, draft.id, {
        reason,
        rejected_action_ids: rejectedActionIds,
      });
      if (res.draft) {
        onRegenerated(res.draft);
      } else {
        toast("重试未生成新方案", "error");
      }
    } catch (e) {
      toast(`重试失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const regen = async () => {
    if (busy) return;
    setBusy("regen");
    try {
      const res = await api.agentDraft(id);
      if (res.draft_obj) {
        onRegenerated(res.draft_obj);
      } else {
        toast("未生成新的待审批方案", "error");
      }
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
      const res = await api.discardDraft(id, draft.id, combinedRetryReason || undefined);
      if (res.annotation) emit({ type: "annotation", contact_id: id, annotation: res.annotation });
      onCleared(draft.id);
    } catch (e) {
      toast(`操作失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const onReasonKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (combinedRetryReason && !busy) void retryWithFeedback();
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("[data-reason-input]")) return;
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
      if (!canSend) return;
      e.preventDefault();
      void send();
    }
  };

  const lastPriorReason = draft.lineage_reasons?.length
    ? draft.lineage_reasons[draft.lineage_reasons.length - 1]
    : null;

  return (
    <div
      ref={cardRef}
      onKeyDown={onKeyDown}
      className={cx("chat-composer shrink-0 bg-panel px-3 pt-2 sm:px-6", hidden && "hidden")}
      role="region"
      aria-label="人机交互审批"
    >
      <div className="dock anim-in mx-auto max-w-[760px]">
        <div className="flex min-h-9 items-center gap-1.5 pl-3 pr-1.5 pt-0.5 text-2xs">
          <span className="font-medium text-fg">待审批</span>
          {ownerName && <span className="min-w-0 truncate text-faint">{ownerName}</span>}
          {(draft.attempt ?? 1) > 1 && <span className="shrink-0 tabular-nums text-faint">· 第 {draft.attempt} 版</span>}
          {draft.stale && <span className="shrink-0 text-warn">· 有新消息</span>}
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {readonlyTrace.length > 0 && (
              <button
                type="button"
                aria-expanded={traceOpen}
                onClick={() => setTraceOpen((v) => !v)}
                className="text-action text-faint"
              >
                已查 <span className="tabular-nums">{readonlyTrace.length}</span> 项工具
                <ChevronDown className={cx("h-3 w-3 transition-transform", traceOpen && "rotate-180")} aria-hidden />
              </button>
            )}
            <button
              type="button"
              className="icon-btn h-7 w-7"
              aria-label="重新生成"
              title="重新生成"
              disabled={!!busy}
              onClick={() => void regen()}
            >
              {busy === "regen" ? <Spinner className="h-3 w-3" /> : <RotateCcw className="h-3.5 w-3.5" aria-hidden />}
            </button>
            <button
              type="button"
              className="icon-btn h-7 w-7"
              aria-label="放弃草稿"
              title="放弃草稿"
              disabled={!!busy}
              onClick={() => void discard()}
            >
              {busy === "discard" ? <Spinner className="h-3 w-3" /> : <X className="h-3.5 w-3.5" aria-hidden />}
            </button>
          </div>
        </div>

        {lastPriorReason && (
          <p className="truncate px-3 pb-1.5 text-2xs text-faint" title={lastPriorReason.reason}>
            上次驳回：{lastPriorReason.reason}
          </p>
        )}

        {traceOpen && readonlyTrace.length > 0 && (
          <ul className="anim-in mx-3 mb-2 max-h-36 space-y-1.5 overflow-y-auto border-l border-line pl-3 text-2xs" aria-label="只读工具记录">
            {readonlyTrace.map((ev, idx) => (
              <li key={idx} className="min-w-0">
                <div className="flex items-baseline gap-2">
                  <span className="shrink-0 font-mono text-muted">{ev.name}</span>
                  {Object.keys(ev.arguments ?? {}).length > 0 && (
                    <span className="min-w-0 flex-1 truncate font-mono text-faint">{formatActionArgs(ev.arguments)}</span>
                  )}
                  {!ev.ok && <span className="ml-auto shrink-0 text-danger">失败</span>}
                </div>
                {ev.result !== undefined && ev.result !== null && (
                  <div className="mt-0.5 line-clamp-2 break-all text-faint">
                    {typeof ev.result === "string" ? ev.result : JSON.stringify(ev.result)}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        {draft.pending_actions.length > 0 && (
          <ul className="border-t border-line py-1" aria-label="待审批写操作">
            {draft.pending_actions.map((act) => {
              const rejected = actionDecisions[act.id] === "rejected";
              const reasonVal = actionReasons[act.id] ?? "";
              return (
                <li key={act.id} className="px-3">
                  <div className="flex min-h-8 items-center gap-2">
                    <span
                      className={cx(
                        "min-w-0 max-w-[55%] shrink-0 truncate font-mono text-[12.5px]",
                        rejected ? "text-faint line-through" : "text-fg",
                      )}
                    >
                      {act.name}
                    </span>
                    {Object.keys(act.arguments ?? {}).length > 0 && (
                      <span className="min-w-0 flex-1 truncate font-mono text-2xs text-faint" title={JSON.stringify(act.arguments)}>
                        {formatActionArgs(act.arguments)}
                      </span>
                    )}
                    <div className="seg ml-auto" role="group" aria-label={`${act.name} 是否执行`}>
                      <button
                        type="button"
                        disabled={!!busy}
                        aria-pressed={!rejected}
                        onClick={() => setActionDecisions((prev) => ({ ...prev, [act.id]: "approved" }))}
                        className={cx("seg-item", !rejected && "seg-on")}
                      >
                        同意
                      </button>
                      <button
                        type="button"
                        disabled={!!busy}
                        aria-pressed={rejected}
                        onClick={() => setActionDecisions((prev) => ({ ...prev, [act.id]: "rejected" }))}
                        className={cx("seg-item", rejected && "seg-on text-danger hover:text-danger")}
                      >
                        拒绝
                      </button>
                    </div>
                  </div>
                  {rejected && (
                    <input
                      type="text"
                      autoFocus
                      data-reason-input="true"
                      value={reasonVal}
                      onChange={(e) => setActionReasons((prev) => ({ ...prev, [act.id]: e.target.value }))}
                      onKeyDown={onReasonKeyDown}
                      placeholder={`拒绝原因（选填，重试时会告诉 AI）`}
                      aria-label={`拒绝 ${act.name} 的原因`}
                      className="dock-input anim-in mb-1 border-b border-line transition-colors focus:border-primary/50"
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {(hasReply || replyRejected) && (
          <div className="border-t border-line px-3 py-2.5">
            {!replyRejected ? (
              <div className="space-y-1.5">
                {origBubbles.map((b, idx) => (
                  <p key={idx} className="whitespace-pre-wrap break-words text-[14px] leading-[22px] text-fg">
                    {b}
                  </p>
                ))}
              </div>
            ) : (
              <div className="anim-in space-y-1">
                {bubbles.map((text, idx) => (
                  <div key={idx} className="group/bubble relative">
                    <DraftBubbleInput
                      autoFocus={idx === 0}
                      value={text}
                      onChange={(v) => setBubbles((prev) => prev.map((x, i) => (i === idx ? v : x)))}
                      label={bubbles.length > 1 ? `第 ${idx + 1} 条回复气泡` : "改写回复内容"}
                    />
                    {bubbles.length > 1 && (
                      <button
                        type="button"
                        className="icon-btn absolute -right-1 top-0 h-6 w-6 opacity-0 focus-visible:opacity-100 group-hover/bubble:opacity-100 group-focus-within/bubble:opacity-100 [@media(hover:none)]:opacity-100"
                        aria-label={`删除第 ${idx + 1} 条气泡`}
                        onClick={() => setBubbles((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <X className="h-3 w-3" aria-hidden />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {replyRejected && (
          <div className="border-t border-line px-3 transition-colors focus-within:bg-sunken/60">
            <input
              type="text"
              data-reason-input="true"
              value={replyReason}
              onChange={(e) => setReplyReason(e.target.value)}
              onKeyDown={onReasonKeyDown}
              placeholder="拒绝原因：按原因重试时必填，改稿发送时选填"
              aria-label="拒绝原因或批注"
              className="dock-input h-9"
            />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1 px-1.5 pb-1.5 pt-1">
          {!hasAnyRejection ? (
            <>
              <button type="button" className="btn-ghost px-2" disabled={!!busy} onClick={onManualReply}>
                <PenLine className="h-3.5 w-3.5" aria-hidden />
                手写回复
              </button>
              <div className="ml-auto flex items-center gap-1.5">
                {hasReply && (
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={!!busy}
                    onClick={() => setReplyRejected(true)}
                  >
                    拒绝
                  </button>
                )}
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!canSend}
                  title="⌘/Ctrl+Enter 发送"
                  onClick={() => void send()}
                >
                  {busy === "send" ? <Spinner className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" aria-hidden />}
                  {hasReply ? "同意发送" : "确认执行"}
                </button>
              </div>
            </>
          ) : (
            <>
              {replyRejected ? (
                <>
                  <button type="button" className="btn-ghost px-2" disabled={!!busy} onClick={() => setReplyRejected(false)}>
                    取消
                  </button>
                  <button type="button" className="text-action" onClick={() => setBubbles((prev) => [...prev, ""])}>
                    <Plus className="h-3 w-3" aria-hidden />
                    分段
                  </button>
                  {isTextEdited && (
                    <button
                      type="button"
                      className="text-action"
                      onClick={() => setBubbles(origBubbles.length ? origBubbles : [""])}
                    >
                      还原
                    </button>
                  )}
                </>
              ) : hasReply ? (
                <button type="button" className="btn-ghost px-2" disabled={!!busy} onClick={() => setReplyRejected(true)}>
                  修改回复
                </button>
              ) : (
                <button type="button" className="btn-ghost px-2" disabled={!!busy} onClick={onManualReply}>
                  <PenLine className="h-3.5 w-3.5" aria-hidden />
                  手写回复
                </button>
              )}
              <div className="ml-auto flex items-center gap-1.5">
                {replyRejected && !isTextEdited && (
                  <span className="hidden px-1 text-2xs text-faint md:inline">改写后可发送</span>
                )}
                <button
                  type="button"
                  className="btn-outline"
                  disabled={!!busy || !combinedRetryReason}
                  title={combinedRetryReason ? undefined : "先填写拒绝原因"}
                  onClick={() => void retryWithFeedback()}
                >
                  {busy === "retry" ? <Spinner className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" aria-hidden />}
                  按原因重试
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!canSend}
                  title={canSend ? "⌘/Ctrl+Enter 发送" : replyRejected ? "请先改写回复或取消拒绝" : undefined}
                  onClick={() => void send()}
                >
                  {busy === "send" ? (
                    <Spinner className="h-3.5 w-3.5" />
                  ) : replyRejected ? (
                    <SendHorizontal className="h-3.5 w-3.5" aria-hidden />
                  ) : (
                    <Check className="h-3.5 w-3.5" aria-hidden />
                  )}
                  {replyRejected ? (activeBubbles.length > 0 ? "改稿发送" : "确认执行") : hasReply ? "确认发送" : "确认执行"}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// 改稿气泡：无边框、随内容增高，聚焦时仅以浅底提示可编辑区域
function DraftBubbleInput({
  value,
  onChange,
  autoFocus,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  autoFocus?: boolean;
  label: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 176)}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      rows={1}
      autoFocus={autoFocus}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="输入改写后的回复…"
      aria-label={label}
      className="-mx-1.5 block w-[calc(100%+0.75rem)] resize-none rounded-md bg-transparent px-1.5 py-0.5 pr-7 text-[14px] leading-[22px] text-fg outline-none transition-colors placeholder:text-faint hover:bg-hover/60 focus:bg-sunken focus-visible:outline-none"
    />
  );
}

// ---------------------------------------------------------------- 输入框

type ComposerActions = { focusReply(draft?: string): void };
const Composer = forwardRef<
  ComposerActions,
  {
    id: string;
    status: ConvStatus;
    aiPending: boolean;
    hidden?: boolean;
    onReturnToDraft?: () => void;
    onDraftCreated: (d: ActiveDraft | null) => void;
  }
>(function Composer({ id, status, aiPending, hidden, onReturnToDraft, onDraftCreated }, ref) {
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
      } else {
        toast("未生成新的待审批方案", "error");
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
    <div className={cx("chat-composer shrink-0 bg-panel px-3 pt-2 sm:px-6", hidden && "hidden")}>
      <div className="mx-auto max-w-[760px]">
        <div className="dock">
          {onReturnToDraft && (
            <div className="flex items-center gap-2 px-3 pt-2 text-2xs text-faint">
              <span className="min-w-0 truncate">AI 草稿待审批</span>
              <button type="button" className="shrink-0 rounded font-medium text-primary hover:underline" onClick={onReturnToDraft}>
                返回审批
              </button>
            </div>
          )}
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
            className="block max-h-[200px] w-full resize-none bg-transparent px-3 pb-1 pt-2.5 text-[14px] leading-relaxed outline-none placeholder:text-faint focus-visible:outline-none"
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
                <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setAiOpen(false); void draft(); }}>生成审批方案</button>
                <button className="popover-action" role="menuitem" tabIndex={-1} disabled={aiPending} onClick={() => { setAiOpen(false); void reply(); }}>直接回复</button>
              </Popover>
            </div>
            <div className="flex flex-1 items-center gap-1.5 px-2 text-2xs text-muted" role="status">
              {aiPending && <><Spinner className="h-3 w-3" />{status === "draft" ? "AI 正在生成方案" : "AI 正在回复"}</>}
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
