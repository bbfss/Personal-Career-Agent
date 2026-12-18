// 聊天区：顶栏、转人工横幅、消息流、输入框；右侧挂客户档案
import { forwardRef, memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { autoUpdate, computePosition, flip, offset, shift, type Placement } from "@floating-ui/dom";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bell,
  BellOff,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Download,
  FileText,
  Flag,
  Hand,
  MapPin,
  MessageSquare,
  Paperclip,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  PenLine,
  Plus,
  PlusCircle,
  RotateCcw,
  SendHorizontal,
  Smile,
  Upload,
  UserRound,
  X,
} from "lucide-react";
import {
  buildItems,
  clearDraft,
  getDraft,
  setDraft,
  isMuted,
  mergeMessage,
  muteConversation,
  platform,
  side,
  useClient,
  useConnections,
  useContact,
  useDeviceAgents,
  useDeviceConn,
  useDeviceKey,
  useSchema,
  type ActiveDraft,
  type AgentSummary,
  type Annotation,
  type ConvStatus,
  type DeviceConn,
  type DevicePhase,
  type FileEntry,
  type Handoff,
  type Message,
  type ThreadItem,
  type ToolFeedbackItem,
} from "../core";
import {
  Avatar,
  channelLabel,
  clock,
  cx,
  DeviceBadge,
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
  isCritiqueOnly,
  paintHighlights,
  supportsHighlightApi,
  useAnnotations,
  useBubbleSelection,
  type AnnotationAnchor,
  type AnnotationEntry,
} from "./Annotate";
import Profile, { resolveAgent, useAssignAgent } from "./Profile";
import { toolArgsBrief, toolLabel, toolMeta } from "../toolMeta";

const PAGE = 50;

type ReplyStatus = "approved" | "rejected" | "edited";
// 审批台回传给消息流的回复处理结果：草稿气泡据此如实显示原稿 / 改写稿 / 已拒绝
type ReplyView = { draftId: string; status: ReplyStatus; bubbles: string[] };
type ToolBind = { anchorMid: number; stepIndex: number; toolName: string };
type ToolFeedbackHandler = (anchorMid: number, stepIndex: number, toolName: string, reason: string | null) => Promise<void>;

const STATUS_LABEL = { bot: "AI 接待", draft: "人机交互", human: "人工接管", resolved: "已解决" } as const;
const DEVICE_ALERT: Partial<Record<DevicePhase, string>> = {
  offline: "设备离线，正在重连",
  unauthorized: "设备授权已失效",
  mismatch: "设备身份不匹配",
  disabled: "设备已停用",
};
const NO_AGENTS: AgentSummary[] = [];
// 顶栏 28px 选择器 chip（负责员工 / 会话状态）
const HEADER_CHIP = "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-line px-2 text-xs text-muted transition-colors duration-100 hover:bg-hover hover:text-fg disabled:opacity-50 aria-expanded:bg-hover";

/** 记下发起请求时的连接代次；返回的函数判断响应是否仍属于当前连接，切换设备或重连后丢弃旧响应 */
const pin = (conn: DeviceConn | undefined) => {
  const generation = conn?.generation;
  return () => conn?.generation === generation;
};

type ContactPaneProps = {
  id: string; fallbackName?: string; agents?: AgentSummary[];
  docked: boolean; profileOpen: boolean; setProfileOpen: (open: boolean) => void;
  onBack: () => void; onShowList?: () => void;
};

// 按「设备身份:会话」重建整块聊天区，切换设备或本机换端时不残留上一台设备的消息、草稿与输入
export default function ContactPane(props: ContactPaneProps) {
  const device = useDeviceKey();
  const conn = useDeviceConn(device);
  return <DeviceContactPane key={`${conn?.identityKey ?? device}:${props.id}`} {...props} />;
}

function DeviceContactPane({ id, fallbackName, agents: fallbackAgents = NO_AGENTS, docked, profileOpen, setProfileOpen, onBack, onShowList }: ContactPaneProps) {
  const device = useDeviceKey();
  const conn = useDeviceConn();
  const client = useClient();
  const multiDevice = useConnections().filter((c) => c.enabled && c.status.phase === "online").length > 1;
  const { agents: deviceAgents } = useDeviceAgents(device);
  const agents: AgentSummary[] = deviceAgents?.length ? deviceAgents : fallbackAgents;
  const phase = conn?.status.phase;
  const readOnly = !!conn && phase === "online" && !conn.scopes.includes("operate");
  const blocked = !!conn && phase !== "online" && phase !== "connecting";
  const locked = readOnly || blocked;
  const showDevice = !!conn && (multiDevice || device !== "local");
  const { contact, setContact, err, reload, setStatus: applyStatus } = useContact(id, device);
  const { assign, assigning } = useAssignAgent(id, agents, setContact);
  const profileId = useId();
  const mobile = useMedia("(max-width: 639px)");
  const profileDock = useRef<HTMLElement>(null);
  const profileToggle = useRef<HTMLButtonElement>(null);
  const [agentOpen, setAgentOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);
  const [showRecords, setShowRecords] = useState(false);
  const [muted, setMuted] = useState(() => isMuted(id, device));
  const composer = useRef<ComposerActions>(null);
  const draftCardRef = useRef<HTMLDivElement>(null);
  // 底部只保留一个工作区：有待审批草稿时显示草稿，客服可临时切到手写回复（两者保持挂载以保留输入）
  const [manualReply, setManualReply] = useState(false);
  const [replyView, setReplyView] = useState<ReplyView | null>(null);
  const activeDraftId = contact?.active_draft?.id ?? null;
  useEffect(() => {
    if (!activeDraftId) setManualReply(false);
  }, [activeDraftId]);
  const hasDraft = !!contact?.active_draft;
  const showDraftDock = hasDraft && !manualReply;

  const status = contact?.conversation.status ?? "bot";
  const collabMode = status === "draft";
  const setStatus = async (s: ConvStatus, opts?: { triggerReply?: boolean }) => {
    if (statusBusy || locked) return;
    setStatusBusy(true);
    try {
      await applyStatus(s, opts);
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
  const [learnOpen, setLearnOpen] = useState(false);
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
      conn?.events.emit({ type: "draft", contact_id: id, draft: d });
    },
    [id, setContact, conn],
  );
  const clearActiveDraft = useCallback(
    (clearedId: string) => {
      setContact((c) => {
        if (!c) return c;
        if (c.active_draft && c.active_draft.id !== clearedId) return c;
        return { ...c, active_draft: null };
      });
      conn?.events.emit({ type: "draft", contact_id: id, draft: null, cleared_id: clearedId });
    },
    [id, setContact, conn],
  );
  const profileProps = {
    contact, onChange: setContact, agents, onAssign: assign, onStatus: setStatus,
    actionBusy: assigning || statusBusy, onDelete: onBack, readOnly: locked,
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
  // 手机顶栏状态文字：待人工醒目（紧急用 danger），人工接管用 warn，其余中性
  const statusTone = openHandoffs.length
    ? cx("font-medium", openHandoffs.some((h) => h.urgency === "high") ? "text-danger" : "text-warn")
    : status === "human" ? "text-warn" : "text-muted";
  void conn?.media.param();
  const exportUrl = client.exportUrl(id);
  const triggerExport = (event: React.MouseEvent) => {
    setStatusOpen(false);
    if (blocked) {
      event.preventDefault();
      return;
    }
    const download = platform().download;
    if (download) {
      event.preventDefault();
      download(exportUrl, id + ".txt");
    }
  };
  const queueForHuman = async () => {
    if (statusBusy || locked) return;
    setStatusBusy(true);
    const live = pin(conn);
    try {
      const next = await client.setStatus(id, "human", true);
      if (live()) setContact(next);
    }
    catch (error) { if (live()) toast(errText(error), "error"); }
    finally { setStatusBusy(false); }
  };
  const deviceAlert = blocked && phase ? DEVICE_ALERT[phase] : undefined;
  // 会话状态菜单：桌面挂在状态 chip 下，手机挂在顶栏标题下（手机另含解决 / 重新打开）
  const statusMenu = (position: string) => (
    <Popover open={statusOpen} onClose={() => setStatusOpen(false)} className={position}>
      {!locked && ([["bot", "AI 接待"], ["draft", "人机交互"], ["human", "人工接管"]] as const).map(([key, label]) => (
        <button key={key} className="popover-action" role="menuitemradio" aria-checked={status === key && !openHandoffs.length} tabIndex={-1}
          onClick={() => { setStatusOpen(false); void setStatus(key); }}>
          <span className="flex-1">{label}</span>
          {status === key && !openHandoffs.length && <Check className="h-3.5 w-3.5 text-primary" aria-hidden />}
        </button>
      ))}
      {!locked && !openHandoffs.length && <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setStatusOpen(false); void queueForHuman(); }}>待人工</button>}
      {!locked && mobile && <button className="popover-action" role="menuitem" tabIndex={-1}
        onClick={() => { setStatusOpen(false); void setStatus(status === "resolved" ? "bot" : "resolved", status === "resolved" ? { triggerReply: false } : undefined); }}>
        {status === "resolved" ? "重新打开" : "标记已解决"}
      </button>}
      {!locked && mobile && agents.length > 0 && <button className="popover-action" role="menuitem" tabIndex={-1} aria-haspopup="menu"
        disabled={assigning} aria-label={`改派员工${owner ? `，当前 ${owner.name}` : ""}`}
        onClick={() => { setStatusOpen(false); setAgentOpen(true); }}>
        <span className="shrink-0">改派员工</span>
        <span className="min-w-0 flex-1 truncate text-right text-muted">{owner?.name ?? "未分配"}</span>
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
      </button>}
      {!locked && <div className="my-1 border-t border-line" />}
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
        muteConversation(id, !muted, device);
        setMuted(!muted);
        setStatusOpen(false);
      }}>{muted ? <BellOff className="h-4 w-4" aria-hidden /> : <Bell className="h-4 w-4" aria-hidden />}{muted ? "取消静音" : "静音会话"}</button>
      {blocked ? (
        <button className="popover-action opacity-50" role="menuitem" tabIndex={-1} disabled><Download className="h-4 w-4" aria-hidden />导出会话</button>
      ) : (
        <a className="popover-action" role="menuitem" tabIndex={-1} href={exportUrl} download onClick={triggerExport}><Download className="h-4 w-4" aria-hidden />导出会话</a>
      )}
    </Popover>
  );
  // 改派 AI 员工：桌面挂在负责人 chip 下，手机由状态菜单「改派员工」打开
  const agentMenu = (position: string) => (
    <Popover open={agentOpen} onClose={() => setAgentOpen(false)} className={position}>
      {agents.filter((agent) => agent.enabled || agent.id === owner?.id).map((agent) => (
        <button className="popover-action" role="menuitem" tabIndex={-1} key={agent.id} disabled={agent.id === owner?.id}
          onClick={() => { setAgentOpen(false); void assign(agent.id); }}>
          <Avatar name={agent.name} image={agent.avatar} size={22} device={device} />
          <span className="min-w-0 flex-1 truncate">{agent.name}</span>
          {agent.id === owner?.id && <span className="shrink-0 text-2xs text-muted">当前</span>}
        </button>
      ))}
    </Popover>
  );

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <section aria-label="聊天" className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
        <header className={cx("chat-header app-drag", !(profileOpen && docked) && "titlebar-end", mobile && "h-12 px-1.5")} style={{ containerType: "inline-size" }}>
          {!docked && <button className={cx("icon-btn shrink-0", mobile && "h-11 w-11 text-fg")} onClick={onBack} aria-label="返回会话列表">{mobile ? <ChevronLeft className="h-7 w-7" strokeWidth={1.8} /> : <ArrowLeft className="h-[18px] w-[18px]" />}</button>}
          {onShowList && <button className="icon-btn shrink-0" onClick={onShowList} aria-label="展开会话列表"><PanelLeftOpen className="h-[18px] w-[18px]" /></button>}
          {mobile ? (
            <h2 className="min-w-0 flex-1">
              {/* 手机顶栏：居中姓名，下方「状态 · 渠道 ⌄」即会话状态菜单入口（含改派员工）；档案从右侧按钮打开 */}
              <div className="relative mx-auto w-fit max-w-full">
                <button type="button" className="flex min-h-11 max-w-full flex-col items-center justify-center rounded-lg px-2"
                  aria-expanded={statusOpen || agentOpen} aria-haspopup="menu"
                  aria-label={`${name}${openHandoffs.length > 0 ? "，待人工处理" : ""}，会话状态，当前${statusLabel}`}
                  onClick={() => { if (agentOpen) setAgentOpen(false); else setStatusOpen((v) => !v); }} disabled={!contact || statusBusy}>
                  <span className="max-w-full truncate text-[16.5px] font-semibold leading-[22px]">{name}</span>
                  <span className={cx("flex max-w-full items-center gap-1 text-2xs leading-4", statusTone)}>
                    <span className="shrink-0">{statusLabel}</span>
                    {channel && <><span aria-hidden>·</span><span className="truncate">{channelLabel(channel)}</span></>}
                    {showDevice && conn && <><span aria-hidden>·</span><DeviceBadge name={conn.name} platform={conn.platform} offline={conn.status.phase !== "online"} /></>}
                    <ChevronDown className="h-3 w-3 shrink-0" strokeWidth={2.4} aria-hidden />
                  </span>
                </button>
                {statusMenu("left-1/2 top-full w-56 -translate-x-1/2")}
                {agentMenu("left-1/2 top-full max-h-72 w-56 -translate-x-1/2 overflow-y-auto")}
              </div>
            </h2>
          ) : (
            <h2 className="min-w-[4.5rem] flex-1">
              <button type="button" className="flex h-7 max-w-full items-baseline gap-1.5 rounded text-left" onClick={openProfile}
                aria-label={`查看 ${name} 的档案${openHandoffs.length > 0 ? "，待人工处理" : ""}`}
                aria-expanded={profileOpen} aria-controls={docked && profileOpen ? profileId : undefined}
                aria-haspopup={docked ? undefined : "dialog"}>
                <span className="min-w-0 truncate text-[14px] font-semibold leading-7">{name}</span>
                {openHandoffs.length > 0 && <AlertTriangle className="h-3.5 w-3.5 shrink-0 self-center text-warn" aria-hidden />}
                {channel && <span className="shrink-0 text-2xs text-faint">{channelLabel(channel)}</span>}
                {showDevice && conn && <span className="flex min-w-0 shrink self-center text-2xs text-muted"><DeviceBadge name={conn.name} platform={conn.platform} offline={conn.status.phase !== "online"} /></span>}
              </button>
            </h2>
          )}
          {!mobile && <div className="flex shrink-0 items-center gap-1.5">
            {!readOnly && <div className="relative flex items-center">
              <button className={HEADER_CHIP} onClick={() => setAgentOpen((v) => !v)}
                disabled={!contact || !agents.length || assigning || blocked} aria-expanded={agentOpen} aria-haspopup="menu"
                aria-label={`改派 AI 员工${owner ? `，当前 ${owner.name}` : ""}`} title="改派 AI 员工">
                {assigning ? <Spinner className="h-3.5 w-3.5" /> : owner ? <Avatar name={owner.name} image={owner.avatar} size={18} device={device} /> : <Bot className="h-4 w-4 shrink-0" aria-hidden />}
                <span className="hidden max-w-[9rem] truncate [@container(min-width:520px)]:inline">{owner?.name ?? "负责人"}</span>
                <ChevronDown className="h-3 w-3 shrink-0 text-faint" aria-hidden />
              </button>
              {agentMenu("right-0 top-full max-h-64 w-52 overflow-y-auto")}
            </div>}
            <div className="relative">
              <button
                type="button"
                className={HEADER_CHIP}
                aria-expanded={statusOpen}
                aria-haspopup="menu"
                aria-label={`会话状态，当前${statusLabel}`}
                onClick={() => setStatusOpen((v) => !v)}
                disabled={!contact || statusBusy}
              >
                <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", statusDot)} aria-hidden />
                <span className="text-fg">{statusLabel}</span>
                <ChevronDown className="h-3 w-3 shrink-0 text-faint" aria-hidden />
              </button>
              {statusMenu("right-0 top-full w-44")}
            </div>
            {!readOnly && <button type="button"
              className={cx("inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] px-2.5 text-xs font-medium transition-colors duration-100 disabled:opacity-50",
                status === "resolved" ? "border border-line text-muted hover:bg-hover hover:text-fg" : "bg-fg text-panel hover:bg-fg/85")}
              disabled={!contact || statusBusy || blocked}
              aria-label={status === "resolved" ? "重新打开" : "标记已解决"} title={status === "resolved" ? "重新打开" : "标记已解决"}
              aria-pressed={status === "resolved"}
              onClick={() => void setStatus(status === "resolved" ? "bot" : "resolved", status === "resolved" ? { triggerReply: false } : undefined)}>
              <Check aria-hidden className={cx("h-3.5 w-3.5", status === "resolved" && "text-ok")} />
              {status === "resolved" ? "已解决" : "解决"}
            </button>}
          </div>}
          {(status === "draft" || status === "human" || openHandoffs.length > 0) && <div className="relative shrink-0">
            <button type="button" className={cx("icon-btn text-primary", mobile ? "h-11 w-11" : "h-7 w-7")} aria-expanded={learnOpen} aria-haspopup="dialog"
              aria-label="这些内容会被 Agent 学习" title="这些内容会被 Agent 学习" onClick={() => setLearnOpen((v) => !v)}>
              <CircleAlert aria-hidden className="h-4 w-4" />
            </button>
            <Popover open={learnOpen} onClose={() => setLearnOpen(false)} className="right-0 top-full w-72 p-3">
              <p className="text-[13px] font-medium text-fg">这些内容会被 Agent 学习</p>
              <dl className="mt-2 flex flex-col gap-2 text-[12.5px]">
                <div>
                  <dt className="flex items-center gap-1 font-medium text-fg"><PenLine aria-hidden className="h-3.5 w-3.5 text-primary" />代替回答</dt>
                  <dd className="mt-0.5 text-muted">手写回复、改写草稿、历史改写<span className="block text-faint">学习说话方式与规则</span></dd>
                </div>
                <div>
                  <dt className="flex items-center gap-1 font-medium text-fg"><Flag aria-hidden className="h-3.5 w-3.5 text-muted" />指出错误</dt>
                  <dd className="mt-0.5 text-muted">打回理由、纠错批注、工具标错<span className="block text-faint">仅用于纠错与提议规则</span></dd>
                </div>
              </dl>
              <p className="mt-2.5 border-t border-line/60 pt-2 text-2xs text-faint">AI 原稿直接发出不加入学习 · 整理出的提议批准后才生效</p>
            </Popover>
          </div>}
          <button ref={profileToggle} className={cx("icon-btn shrink-0", mobile ? "h-11 w-11 text-fg" : "h-7 w-7")} onClick={() => setProfileOpen(!profileOpen)}
            aria-label={profileOpen ? "收起客户档案" : "展开客户档案"} aria-expanded={profileOpen} title="客户档案"
            aria-controls={docked && profileOpen ? profileId : undefined} aria-haspopup={docked ? undefined : "dialog"}>
            {mobile ? <UserRound className="h-[22px] w-[22px]" strokeWidth={1.6} /> : profileOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
          </button>
        </header>

        {deviceAlert && <div role="status" className={cx("shrink-0 border-b px-4 py-2 text-2xs", phase === "offline" ? "border-warn/20 bg-warn-soft text-warn" : "border-danger/20 bg-danger-soft text-danger")}>{deviceAlert}</div>}
        {contact && openHandoffs.length > 0 && <HandoffBanner list={openHandoffs} onTake={locked ? undefined : () => setStatus("human")} busy={statusBusy} mobile={mobile} />}
        {contact && mobile && !openHandoffs.length && status === "human" && <TakeoverBanner onRelease={locked ? undefined : () => void setStatus("bot")} busy={statusBusy} />}
        {err && !contact && <div className="bg-danger-soft px-4 py-2 text-2xs text-danger" role="alert">
          档案加载失败：{err} <button className="btn-outline" onClick={reload}>重试</button>
        </div>}

        <Thread
          id={id}
          name={name}
          showRecords={showRecords}
          collabMode={collabMode}
          aiPending={!!contact?.ai_pending}
          draft={contact?.active_draft ?? null}
          draftView={replyView}
          ownerName={owner?.name}
          readOnly={readOnly}
        />
        {readOnly ? (
          <div className="chat-composer shrink-0 px-3 sm:px-6">
            <p role="status" className="mx-auto flex h-10 max-w-[760px] items-center justify-center rounded-2xl border border-line text-2xs text-muted">只读访问</p>
          </div>
        ) : <fieldset disabled={blocked} className="contents">
        {contact?.active_draft && (
          <CollabApprovalCard
            id={id}
            draft={contact.active_draft}
            cardRef={draftCardRef}
            hidden={!showDraftDock}
            onManualReply={startManualReply}
            onReplyView={setReplyView}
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
        />
        </fieldset>}
      </section>

      {profileOpen && (docked
        ? <aside id={profileId} ref={profileDock} tabIndex={-1} aria-label="客户档案"
            className="flex min-h-0 w-64 shrink-0 flex-col border-l border-line bg-panel xl:w-[320px]">
            <Profile {...profileProps} onClose={closeDock} />
          </aside>
        : <Modal open fullScreen title="客户档案" onClose={() => setProfileOpen(false)}>
            <Profile {...profileProps} />
          </Modal>)}
    </div>
  );
}

// 待人工横幅：状态一行、原因另起一行（默认两行，超出可展开）；手机为全宽细横条，桌面为居中浅底条
function HandoffBanner({ list: raw, onTake, busy, mobile }: { list: Handoff[]; onTake?: () => void; busy: boolean; mobile: boolean }) {
  const list = [...raw].sort((a, b) => b.created_at - a.created_at);
  const h = list[0];
  const high = list.some((x) => x.urgency === "high");
  const reasonRef = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const el = reasonRef.current;
    if (!el) return;
    const check = () => setOverflow(expanded || el.scrollHeight > el.clientHeight + 1);
    check();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [h.reason, expanded]);
  const reasonId = useId();
  const body = (
    <>
      <AlertTriangle className={cx("mt-0.5 h-4 w-4 shrink-0", high ? "text-danger" : "text-warn")} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5">
          <span className={cx("font-semibold", high ? "text-danger" : "text-warn")}>待人工{high ? " · 紧急" : ""}</span>
          {list.length > 1 && <span className="text-2xs text-muted">另有 {list.length - 1} 条</span>}
        </div>
        {h.reason && <p ref={reasonRef} id={reasonId} className={cx("mt-0.5 whitespace-pre-wrap break-words leading-5 text-fg", !expanded && "line-clamp-2")}>{h.reason}</p>}
        {overflow && <button type="button" className="mt-0.5 text-2xs font-medium text-muted hover:text-fg" aria-expanded={expanded} aria-controls={reasonId}
          onClick={() => setExpanded((v) => !v)}>{expanded ? "收起" : "展开"}</button>}
      </div>
      {onTake && <button className={cx("shrink-0 font-semibold disabled:opacity-50", mobile ? "-my-2 h-11 px-1 text-warn" : "btn h-7 px-2 text-fg hover:bg-fg/5")}
        onClick={onTake} disabled={busy}>我来接手</button>}
    </>
  );
  if (mobile) {
    return (
      <div role="alert" className={cx("flex shrink-0 items-start gap-2 border-b px-4 py-2 text-[13.5px]", high ? "border-danger/15 bg-danger-soft" : "border-warn/15 bg-warn-soft")}>
        {body}
      </div>
    );
  }
  return (
    <div className="shrink-0 px-3.5 pb-1 pt-2 sm:px-6">
      <div role="alert" className={cx("mx-auto flex max-w-[760px] items-start gap-2 rounded-xl py-2 pl-3 pr-1.5 text-[13px]", high ? "bg-danger-soft" : "bg-warn-soft")}>
        {body}
      </div>
    </div>
  );
}

// 人工接管中（手机）：全宽细横条提示 AI 已暂停，可一键交还 AI 接待
function TakeoverBanner({ onRelease, busy }: { onRelease?: () => void; busy: boolean }) {
  return (
    <div role="status" className="flex min-h-10 shrink-0 items-center gap-2 border-b border-warn/15 bg-warn-soft px-4 text-[13.5px] text-fg">
      <Hand className="h-4 w-4 shrink-0 text-warn" aria-hidden />
      <span className="min-w-0 flex-1 truncate">你在接管，AI 已暂停</span>
      {onRelease && <button className="-my-1 h-11 shrink-0 px-1 font-semibold text-warn disabled:opacity-50" onClick={onRelease} disabled={busy}>
        交还 AI
      </button>}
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
  draft,
  draftView,
  ownerName,
  readOnly,
}: {
  id: string;
  name: string;
  showRecords: boolean;
  collabMode: boolean;
  aiPending: boolean;
  draft: ActiveDraft | null;
  draftView: ReplyView | null;
  ownerName?: string;
  readOnly: boolean;
}) {
  const conn = useDeviceConn();
  const client = useClient();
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
    // 连接建立中先不请求，onReconnect 在事件流打开后补拉，避免先闪一次「设备未连接」
    if (!conn || conn.status.phase === "connecting") return;
    const live = pin(conn);
    const initial = syncedThrough.current === null;
    try {
      let cursor = syncedThrough.current;
      for (;;) {
        const list = await client.messages(id, cursor === null ? { limit: PAGE } : { limit: PAGE, after_id: cursor });
        if (!live()) return;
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
      if (!live()) return;
      setErr(errText(e));
      setMsgs((m) => m ?? []);
    }
  }, [id, conn, client]);
  useEffect(() => {
    void load();
    return conn?.events.onReconnect(load);
  }, [load, conn]);

  useEffect(
    () =>
      conn?.events.onEvent((e) => {
        if (e.type !== "message" || e.message.contact_id !== id) return;
        const m = e.message;
        if (seen.current.has(m.id)) return;
        seen.current.add(m.id);
        setMsgs((prev) => mergeMessage(prev ?? [], m));
        if (m.kind !== "event" || m.meta?.event !== "tool" || displayTools) {
          if (atBottom.current || m.role === "human") pendingScroll.current = "bottom";
          else setUnseen((n) => n + 1);
        }
        // 只读会话不标已读：服务端会拒绝，且应保留未读数给有操作权限的人
        if (m.role === "customer" && !document.hidden && !readOnly && conn.canOperate) void client.markRead(id, m.id).catch(() => {});
      }),
    [id, displayTools, conn, client, readOnly],
  );

  const loadEarlier = useCallback(async () => {
    if (!msgs?.length || loadingMore) return;
    setLoadingMore(true);
    const live = pin(conn);
    try {
      const older = await client.messages(id, { limit: PAGE, before_id: msgs[0].id });
      if (!live()) return;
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
      if (live()) toast(errText(e), "error");
    } finally {
      setLoadingMore(false);
    }
  }, [id, msgs, loadingMore, conn, client]);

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

  // 新草稿落在消息流末尾：切换草稿时贴底；草稿气泡随审批结果变化（改写 / 拒绝）时若原本贴底则保持贴底
  const draftId = draft?.id ?? null;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !draftId) return;
    el.scrollTop = el.scrollHeight;
    atBottom.current = true;
  }, [draftId]);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [draftView]);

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

  // 连续的工具事件归为一个工作步骤组
  const rows = useMemo(() => {
    const out: (ThreadItem | { t: "tools"; key: string; msgs: Message[] })[] = [];
    for (const it of items) {
      if (it.t === "msg" && it.m.kind === "event" && it.m.meta?.event === "tool") {
        const prev = out[out.length - 1];
        if (prev?.t === "tools") prev.msgs.push(it.m);
        else out.push({ t: "tools", key: `t${it.m.id}`, msgs: [it.m] });
      } else out.push(it);
    }
    return out;
  }, [items]);

  // 将历史工具事件映射到对应 AI 轮次及步骤序号：带 turn_id 时仅精确匹配，无 turn_id 的历史事件按后端边界绑定
  const toolTurnMap = useMemo(() => {
    const map = new Map<number, ToolBind>();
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

  // 只读会话只能查看已有标注，选中未标注的文字不弹出编辑浮层
  const onAnchor = useCallback(
    (next: AnnotationAnchor) => { if (!readOnly || byMessageId.has(next.mid)) setAnchor(next); },
    [readOnly, byMessageId],
  );
  const { mobilePending, clearMobilePending } = useBubbleSelection(box, {
    msgs: msgs ?? [],
    byMessageId,
    open: anchor !== null,
    mobile,
    onAnchor,
  });

  useEffect(() => {
    paintHighlights(
      box.current,
      annotations,
      anchor?.mode === "span" ? { mid: anchor.mid, start: anchor.start, end: anchor.end } : null,
    );
  }, [items, annotations, anchor]);

  useEffect(() => () => clearHighlights(), []);

  const openTurnAnnot = useCallback((mid: number, initialMode?: AnnotationEntry) => {
    setAnchor({ mode: "turn", mid, initialMode });
  }, []);
  const openDraftAnnot = useCallback((mid: number, annotationId: number, initialMode?: AnnotationEntry) => {
    setAnchor({ mode: "draft_edit", mid, annotationId, initialMode });
  }, []);

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={box} onScroll={onScroll} className="h-full overflow-y-auto px-3.5 pb-10 pt-4 sm:px-7 sm:pt-5" role="log" aria-live="polite" aria-label="消息">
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
        ) : !items.length && !more && !draft ? (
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
            {rows.map((it) =>
              it.t === "day" ? (
                mobile ? (
                  <div key={it.key} className="mb-2 mt-5 text-center text-2xs tabular-nums text-faint">{it.label}</div>
                ) : (
                  <div key={it.key} className="my-4 flex items-center gap-2.5 text-[11px] leading-4 text-faint">
                    <div className="h-px flex-1 bg-line/70" />
                    {it.label}
                    <div className="h-px flex-1 bg-line/70" />
                  </div>
                )
              ) : it.t === "tools" ? (
                <HistoryTools
                  key={it.key}
                  msgs={it.msgs}
                  toolTurnMap={toolTurnMap}
                  byMessageId={byMessageId}
                  onToolFeedback={readOnly ? undefined : handleToolFeedback}
                />
              ) : (
                <MessageRow
                  key={it.key}
                  m={it.m}
                  first={it.first}
                  last={it.last}
                  name={name}
                  collabMode={collabMode}
                  annotation={byMessageId.get(it.m.id)}
                  fallbackHighlight={fallbackHighlight}
                  onAnnotate={openTurnAnnot}
                  onOpenDraftAnnot={openDraftAnnot}
                  readOnly={readOnly}
                  mobile={mobile}
                />
              ),
            )}
            {draft && <PendingDraftStream draft={draft} view={draftView} ownerName={ownerName} />}
          </div>
        )}
      </div>
      {mobile && mobilePending && !anchor && (!readOnly || byMessageId.has(mobilePending.mid)) && (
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
          className="anim-in absolute inset-x-0 bottom-3 mx-auto flex w-fit items-center gap-1 rounded-full bg-primary px-3 py-1.5 text-2xs font-medium text-primary-fg shadow-pop"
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
        readOnly={readOnly}
      />
    </div>
  );
}

const MessageRow = memo(function MessageRow({
  m,
  first,
  name,
  collabMode,
  annotation,
  fallbackHighlight,
  onAnnotate,
  onOpenDraftAnnot,
  readOnly,
  mobile,
}: {
  m: Message;
  first: boolean;
  last: boolean;
  name: string;
  collabMode?: boolean;
  annotation?: Annotation;
  fallbackHighlight?: boolean;
  onAnnotate?: (mid: number, initialMode?: AnnotationEntry) => void;
  onOpenDraftAnnot?: (mid: number, annotationId: number, initialMode?: AnnotationEntry) => void;
  readOnly?: boolean;
  mobile?: boolean;
}) {
  const s = side(m);
  if (s === "c") return <SystemRow m={m} />;
  const left = s === "l";
  const isAiText = m.role === "agent" && m.kind === "text";
  const isDraftAnnot = annotation?.source === "draft_edit";
  const tone = left ? "bg-bubble" : "bg-primary-soft";
  // 桌面：发言组首个气泡靠头像一侧收成小圆角，其余 14px；手机（iOS 式）：18px 圆角，组内后续气泡靠发言一侧上角收小，连成一组
  const radius = mobile
    ? cx("rounded-[18px]", !first && (left ? "rounded-tl-[6px]" : "rounded-tr-[6px]"))
    : cx("rounded-[14px]", first && (left ? "rounded-tl-[6px]" : "rounded-tr-[6px]"));
  const isHumanLearn = annotation?.source === "human_reply";
  const showAnnotMark = !!annotation && (isHumanLearn || (isDraftAnnot && m.kind === "text" && !!onOpenDraftAnnot) || (isAiText && !!onAnnotate));
  const critiqueOnly = !!annotation && isCritiqueOnly(annotation);
  const openAnnot = (mode?: AnnotationEntry) =>
    isDraftAnnot && annotation && onOpenDraftAnnot ? onOpenDraftAnnot(m.id, annotation.id, mode) : onAnnotate?.(m.id, mode);
  const triggerCls = cx(
    "icon-btn h-6 w-6 shrink-0 text-faint transition-opacity focus-visible:opacity-100",
    annotation
      ? "opacity-60 group-hover:opacity-100"
      : collabMode
        ? "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-50"
        : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-35",
  );
  return (
    <div className={cx("group flex gap-2.5", left ? "justify-start" : "justify-end", first ? (mobile ? "mt-3" : "mt-4") : (mobile ? "mt-1" : "mt-[3px]"))}>
      {left && !mobile && <div className="w-7 shrink-0">{first && <Avatar name={name} size={28} />}</div>}
      <div className={cx("flex min-w-0 flex-col", mobile ? "max-w-[78%]" : "max-w-[82%] sm:max-w-[72%]", left ? "items-start" : "items-end")}>
        {first && (
          <div className={cx("mb-[3px] flex items-center gap-1.5 px-1 leading-4 text-faint", mobile ? "text-2xs" : "text-[11px]")}>
            {left
              ? <span className="hidden font-medium text-muted sm:inline">{name}</span>
              : <span className="font-medium text-muted">{m.role === "agent" ? "AI" : "人工"}<span className="font-normal text-faint sm:hidden"> ·</span></span>}
            <span className="tabular-nums">{clock(m.created_at)}</span>
          </div>
        )}
        {m.kind === "file" ? (
          <FileCard m={m} right={!left} />
        ) : m.kind === "location" ? (
          <LocationCard m={m} />
        ) : (
          <div className="flex max-w-full items-center gap-1">
            {isAiText && onAnnotate && readOnly && annotation && (
              <button
                type="button"
                data-annot-trigger={m.id}
                aria-label="查看标注"
                title="查看标注"
                onClick={() => openAnnot()}
                className={cx(triggerCls, "hover:text-primary")}
              >
                <PenLine className="h-3.5 w-3.5" />
              </button>
            )}
            {isAiText && onAnnotate && !readOnly && (
              <div className="flex shrink-0 items-center" role="group" aria-label="参与学习">
                <button
                  type="button"
                  data-annot-trigger={m.id}
                  aria-label="代替回答"
                  title="代替回答"
                  onClick={() => openAnnot("rewrite")}
                  className={cx(triggerCls, "hover:text-primary")}
                >
                  <PenLine className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  data-annot-trigger={m.id}
                  aria-label="指出错误"
                  title="指出错误"
                  onClick={() => openAnnot("critique")}
                  className={cx(triggerCls, "hover:text-warn")}
                >
                  <Flag className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            <div
              data-mid={m.id}
              data-role={m.role}
              className={cx(
                "min-w-0 whitespace-pre-wrap break-words px-3 py-2 text-fg",
                mobile ? "text-[16px] leading-[22px]" : "text-[15px] leading-[22px] sm:text-[13.5px] sm:leading-[21px]",
                tone,
                radius,
                isAiText && annotation && fallbackHighlight && "annot-fallback",
              )}
            >
              {m.text}
            </div>
          </div>
        )}
        {!readOnly && m.kind === "text" && (isAiText || m.role === "customer") &&
          <LearningControls key={m.id} m={m} />}
        {showAnnotMark && annotation && (
          <div className="mt-0.5 flex items-center px-1 text-[11px] leading-4 text-faint">
            {isHumanLearn ? (
              <span className="inline-flex items-center gap-0.5 px-0.5 text-ok" title="已加入学习">
                <CheckCircle2 aria-hidden className="h-3 w-3" />已加入学习
              </span>
            ) : (
              <button
                type="button"
                data-annot-trigger={m.id}
                onClick={() => openAnnot()}
                aria-label={critiqueOnly ? "已纠错，查看或编辑" : "已代替回答，查看或编辑"}
                title={critiqueOnly ? "已纠错" : "已代替回答"}
                className={cx(
                  "inline-flex items-center gap-0.5 rounded px-0.5 transition-colors hover:text-fg",
                  critiqueOnly ? "text-muted" : "text-primary",
                )}
              >
                {critiqueOnly ? <Flag aria-hidden className="h-3 w-3" /> : <PenLine aria-hidden className="h-3 w-3" />}
                {critiqueOnly ? "已纠错" : "已代替回答"}
              </button>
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
  return <div className="flex w-72 max-w-full gap-3 rounded-[14px] border border-line bg-panel p-3 text-[13.5px]">
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-hover text-muted"><MapPin className="h-4 w-4" aria-hidden /></span>
    <div className="min-w-0 flex-1">
      <p className="break-words font-medium">{title}</p>
      {address && <p className="mt-0.5 break-words text-[13px] text-muted">{address}</p>}
      {url && <a href={url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex text-[13px] font-medium text-primary hover:underline" aria-label={`在地图中打开 ${title}（新窗口）`}>在地图中打开</a>}
    </div>
  </div>;
}

function FileCard({ m, right }: { m: Message; right: boolean }) {
  const conn = useDeviceConn();
  const client = useClient();
  // 读取票据以订阅刷新：远端附件链接带当前设备的 media 票据，续票后自动更新
  void conn?.media.param();
  const meta = m.meta as { path?: string; name?: string; size?: number; url?: string };
  const href = meta.url ? client.absUrl(meta.url) : meta.path ? client.fileUrl(meta.path) : "#";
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
        "group flex w-64 max-w-full items-center gap-3 rounded-[14px] border bg-panel p-2.5 transition-colors hover:bg-hover",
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

function LearningControls({m}: {m: Message}) {
  const [open, setOpen] = useState(false);
  const title = m.role === "agent" ? "纠正回复" : "回放";
  return <>
    <button type="button" className="px-1 py-1 text-2xs text-muted hover:text-primary md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
      onClick={() => setOpen(true)}>{title}</button>
    {open && <LearningDialog m={m} title={title} close={() => setOpen(false)} />}
  </>;
}

function LearningDialog({m, title, close}: {m: Message; title: string; close: () => void}) {
  const client = useClient();
  const ai = m.role === "agent";
  const [strategy, setStrategy] = useState("");
  const [reply, setReply] = useState("");
  const [history, setHistory] = useState<Awaited<ReturnType<typeof client.corrections>>>([]);
  const [result, setResult] = useState<Awaited<ReturnType<typeof client.replayReply>>>();
  const [busy, setBusy] = useState(ai);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!ai) return;
    let live = true;
    client.corrections(m.contact_id, m.id).then(rows => {
      if (live) setHistory(rows);
    }, e => { if (live) setError(errText(e)); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [client, ai, m.contact_id, m.id]);

  async function run(mode: "learn" | "undo" | "replay", id = "") {
    if (busy) return;
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      if (mode === "replay") setResult(await client.replayReply(m.contact_id, m.id));
      else {
        const row = await client.correct(m.contact_id, m.id, mode === "undo" ? {undo: id} : {strategy, reply});
        setHistory(rows => rows.some(item => item.id === row.id) ? rows : [...rows, row]);
        setReply("");
        setStrategy("");
        toast(row.undo ? "已撤销纠正" : "已学习，下轮生效", "ok");
      }
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  }
  return <Modal open title={title} onClose={close}>
    <div className="flex max-h-[70vh] flex-col gap-3 overflow-auto text-sm">
      <p className="whitespace-pre-wrap break-words text-muted">{m.text}</p>
      {ai && <>
        <label>回复思路<textarea className="input mt-1 min-h-16 w-full" disabled={busy} value={strategy}
          onChange={e => setStrategy(e.target.value)} maxLength={1500} /></label>
        <label>正确回复<textarea className="input mt-1 min-h-16 w-full" disabled={busy} value={reply}
          onChange={e => setReply(e.target.value)} maxLength={1500} /></label>
      </>}
      <div className="flex items-center justify-end gap-2">
        {busy && <span role="status">处理中…</span>}
        <button className="btn-outline" disabled={busy} onClick={() => void run("replay")}>试回复并评判</button>
        {ai && <button className="btn-primary" disabled={busy || !strategy.trim() || !reply.trim()}
          onClick={() => void run("learn")}>保存并学习</button>}
      </div>
      {error && <p role="alert" className="text-danger">{error}</p>}
      {result && <div role="status" className="whitespace-pre-wrap break-words"><p>{result.reply}</p>
        <p className="text-muted">{result.status} · {result.reason}</p></div>}
      {!!history.length && <details><summary className="cursor-pointer">纠正历史</summary>
        {[...history].reverse().map(row => <div key={row.id} className="border-t border-line py-2">
          <p className="text-2xs text-muted">{new Date(row.time * 1000).toLocaleString()} · {row.rule_ids.join("、")}</p>
          <p>{row.note}</p><p className="whitespace-pre-wrap break-words">{row.reply}</p>
          {!row.undo && !history.some(x => x.undo === row.id) &&
            <button className="btn-ghost" disabled={busy} onClick={() => void run("undo", row.id)}>撤销纠正</button>}
        </div>)}</details>}
    </div>
  </Modal>;
}

function SystemRow({ m }: { m: Message }) {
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
  if (!m.text) return null;
  return (
    <div className="my-2 flex justify-center px-6" title={m.meta?.error ? String(m.meta.error) : undefined}>
      <span className={cx("rounded-full px-3 py-1 text-center text-2xs", ev === "error" ? "bg-danger-soft text-danger" : "bg-hover text-muted")}>{m.text}</span>
    </div>
  );
}

// ---------------------------------------------------------------- 锚定浮层：标错、拒绝原因、改稿备注

function FloatingCard({
  anchorRef,
  open,
  onClose,
  label,
  placement = "bottom-end",
  className = "w-72 max-w-[calc(100vw-24px)]",
  returnFocusRef,
  children,
}: {
  anchorRef: RefObject<HTMLElement>;
  /** Esc 关闭后聚焦的控件；缺省聚焦锚点 */
  returnFocusRef?: RefObject<HTMLElement>;
  open: boolean;
  onClose: () => void;
  label: string;
  placement?: Placement;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const pop = ref.current;
    if (!open || !anchor || !pop) {
      setPos(null);
      return;
    }
    return autoUpdate(anchor, pop, () => {
      void computePosition(anchor, pop, {
        strategy: "fixed",
        placement,
        middleware: [offset(6), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y }) => setPos({ x, y }));
    });
  }, [open, anchorRef, placement]);

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchorRef.current?.contains(t)) return;
      close.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      close.current();
      (returnFocusRef?.current ?? anchorRef.current)?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open, anchorRef, returnFocusRef]);

  if (!open) return null;
  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-label={label}
      style={{ position: "fixed", left: pos ? Math.round(pos.x) : -9999, top: pos ? Math.round(pos.y) : -9999 }}
      className={cx("anim-in z-50 rounded-xl border border-line bg-panel p-3 text-fg shadow-pop", className)}
    >
      {children}
    </div>,
    document.body,
  );
}

// 浮层内的单字段表单：Enter 保存并关闭，Shift+Enter 换行，Esc 关闭
function NoteForm({
  title,
  value,
  placeholder,
  required,
  onSubmit,
  onRemove,
  onCancel,
}: {
  title: string;
  value: string;
  placeholder: string;
  required?: boolean;
  onSubmit: (v: string) => void | Promise<void>;
  onRemove?: () => void | Promise<void>;
  onCancel: () => void;
}) {
  const [text, setText] = useState(value);
  const [saving, setSaving] = useState(false);
  const run = async (fn: () => void | Promise<void>) => {
    if (saving) return;
    setSaving(true);
    try {
      await fn();
    } catch {
      /* 调用方已提示错误，浮层保持打开以便重试 */
    } finally {
      setSaving(false);
    }
  };
  const canSubmit = !saving && (!required || !!text.trim());
  const submit = () => {
    if (canSubmit) void run(() => onSubmit(text.trim()));
  };
  return (
    <div className="space-y-2.5">
      <p className="text-2xs text-faint">{title}</p>
      <textarea
        autoFocus
        rows={2}
        data-reason-input="true"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            submit();
          }
        }}
        placeholder={placeholder}
        aria-label={title}
        className="note-input"
      />
      <div className="flex items-center gap-1">
        {onRemove && (
          <button type="button" className="text-action hover:text-danger" disabled={saving} onClick={() => void run(onRemove)}>
            移除
          </button>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button type="button" className="btn-ghost h-7 px-2 text-2xs" disabled={saving} onClick={onCancel}>
            取消
          </button>
          <button type="button" className="btn-primary h-7 px-2.5 text-2xs" disabled={!canSubmit} onClick={submit}>
            {saving && <Spinner className="h-3 w-3" />}
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 工具调用：工作步骤组

type ToolStep = {
  key: string | number;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  result?: unknown;
  error?: unknown;
  flag?: { reason?: string; save?: (reason: string | null) => Promise<void> };
};

const rawText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

function ToolFlag({ label, flag }: { label: string; flag: NonNullable<ToolStep["flag"]> }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const flagged = !!flag.reason;
  const save = flag.save;
  if (!save) return flagged ? <span className="flag-trigger bg-warn-soft text-warn" title={flag.reason}>已标错</span> : null;
  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={flagged ? `编辑「${label}」的标错` : `标记「${label}」有误`}
        title={flagged ? flag.reason : undefined}
        onClick={() => setOpen((v) => !v)}
        className={cx(
          "flag-trigger",
          flagged
            ? "bg-warn-soft text-warn"
            : "text-faint opacity-0 hover:bg-hover hover:text-fg focus-visible:opacity-100 group-hover/step:opacity-100 group-focus-within/step:opacity-100 [@media(hover:none)]:opacity-100",
          open && "opacity-100",
        )}
      >
        {flagged ? "已标错" : "标错"}
      </button>
      <FloatingCard anchorRef={ref} open={open} onClose={() => setOpen(false)} label={`标错：${label}`}>
        <NoteForm
          title={`标错 · ${label}`}
          value={flag.reason ?? ""}
          placeholder="哪里有误？例如：名额数据已过期"
          required
          onSubmit={async (v) => {
            await save(v);
            setOpen(false);
          }}
          onRemove={flagged ? async () => {
            await save(null);
            setOpen(false);
          } : undefined}
          onCancel={() => setOpen(false)}
        />
      </FloatingCard>
    </>
  );
}

function ToolStepRow({ step, rail }: { step: ToolStep; rail?: "mid" | "last" }) {
  const [open, setOpen] = useState(false);
  const { label, icon: Icon } = toolMeta(step.name);
  const brief = toolArgsBrief(step.name, step.args, useSchema().fields);
  const hasOutput = step.result !== undefined || step.error !== undefined;
  return (
    <div className="group/step relative">
      {rail === "mid" && <span aria-hidden className="absolute bottom-0 left-[11.5px] top-7 w-px bg-line" />}
      <div className="flex min-h-8 items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${label}${brief ? `：${brief}` : ""}，查看详情`}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 text-left"
        >
          <span className={cx("tool-icon", !step.ok && "text-danger")}><Icon className="h-3.5 w-3.5" aria-hidden /></span>
          <span className="shrink-0 text-[13px] text-fg">{label}</span>
          {brief && <span className="min-w-0 truncate text-2xs text-faint">{brief}</span>}
          {!step.ok && <span className="shrink-0 text-2xs text-danger">失败</span>}
          <ChevronRight
            className={cx("h-3 w-3 shrink-0 text-faint opacity-0 transition-transform group-hover/step:opacity-100", open && "rotate-90 opacity-100")}
            aria-hidden
          />
        </button>
        {step.flag && <ToolFlag label={label} flag={step.flag} />}
      </div>
      {open && (
        <div className="anim-in mb-1.5 ml-8 space-y-1.5 text-2xs">
          <code className="font-mono text-muted">{step.name}</code>
          {Object.keys(step.args).length > 0 && (
            <pre className="tool-pre">{JSON.stringify(step.args, null, 2)}</pre>
          )}
          {hasOutput && (
            <div>
              <div className={step.error !== undefined ? "text-danger" : "text-faint"}>{step.error !== undefined ? "错误" : "结果"}</div>
              <pre className="tool-pre">{rawText(step.error ?? step.result)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ToolWorkGroup({ steps, verb, className }: { steps: ToolStep[]; verb: string; className?: string }) {
  const [open, setOpen] = useState(false);
  if (!steps.length) return null;
  if (steps.length === 1) {
    return (
      <div className={cx("tool-group px-2", className)}>
        <ToolStepRow step={steps[0]} />
      </div>
    );
  }
  const names = [...new Set(steps.map((s) => toolLabel(s.name)))].join("、");
  const failed = steps.filter((s) => !s.ok).length;
  const flagged = steps.filter((s) => s.flag?.reason).length;
  return (
    <div className={cx("tool-group", className)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-9 w-full items-center gap-1.5 rounded-xl px-2.5 text-left text-2xs text-muted transition-colors hover:text-fg"
      >
        <ChevronRight className={cx("h-3.5 w-3.5 shrink-0 text-faint transition-transform", open && "rotate-90")} aria-hidden />
        <span className="shrink-0 font-medium">已{verb} <span className="tabular-nums">{steps.length}</span> 项工具</span>
        <span className="min-w-0 truncate text-faint">· {names}</span>
        {failed > 0 && <span className="ml-auto shrink-0 text-danger">{failed} 项失败</span>}
        {flagged > 0 && <span className={cx("shrink-0 text-warn", !failed && "ml-auto")}>已标错 {flagged}</span>}
      </button>
      {open && (
        <div className="anim-in border-t border-line/60 px-2 py-1">
          {steps.map((s, i) => (
            <ToolStepRow key={s.key} step={s} rail={i < steps.length - 1 ? "mid" : "last"} />
          ))}
        </div>
      )}
    </div>
  );
}

function HistoryTools({
  msgs,
  toolTurnMap,
  byMessageId,
  onToolFeedback,
}: {
  msgs: Message[];
  toolTurnMap: Map<number, ToolBind>;
  byMessageId: Map<number, Annotation>;
  onToolFeedback?: ToolFeedbackHandler;
}) {
  const steps = msgs.map((m): ToolStep => {
    const bind = toolTurnMap.get(m.id);
    const fb: ToolFeedbackItem | undefined = bind
      ? (byMessageId.get(bind.anchorMid)?.tool_feedback ?? []).find(
          (tf) => tf.step_index === bind.stepIndex && tf.tool_name === bind.toolName,
        )
      : undefined;
    const args = m.meta?.arguments && typeof m.meta.arguments === "object" ? (m.meta.arguments as Record<string, unknown>) : {};
    return {
      key: m.id,
      name: String(m.meta?.name ?? "tool"),
      args,
      ok: m.meta?.ok !== false,
      result: m.meta?.result,
      error: m.meta?.error,
      flag: bind
        ? { reason: fb?.reason, save: onToolFeedback && ((reason: string | null) => onToolFeedback(bind.anchorMid, bind.stepIndex, bind.toolName, reason)) }
        : undefined,
    };
  });
  return (
    <div className="my-2 flex justify-end">
      <ToolWorkGroup steps={steps} verb="调用" className="w-full max-w-[78%] sm:max-w-[68%]" />
    </div>
  );
}

// ---------------------------------------------------------------- 人机交互：消息流末尾的待审批草稿

function parseDraftBubbles(d: ActiveDraft): string[] {
  if (d.bubbles.length) return d.bubbles;
  return d.text ? d.text.split("<sep>").map((s) => s.trim()).filter(Boolean) : [];
}

function PendingDraftStream({ draft, view, ownerName }: { draft: ActiveDraft; view: ReplyView | null; ownerName?: string }) {
  const orig = useMemo(() => parseDraftBubbles(draft), [draft]);
  const steps = useMemo<ToolStep[]>(
    () => (draft.tool_trace ?? [])
      .filter((ev) => !ev.staged)
      .map((ev, i) => ({ key: i, name: ev.name, args: ev.arguments ?? {}, ok: ev.ok, result: ev.result })),
    [draft.tool_trace],
  );
  // 只采纳属于当前草稿的审批结果；改写稿实时替换原稿，拒绝则淡化，不再暗示这条会发出
  const live = view && view.draftId === draft.id && orig.length ? view : null;
  const status: ReplyStatus = live?.status ?? "approved";
  const bubbles = live?.status === "edited" && live.bubbles.length ? live.bubbles : orig;
  const prior = draft.lineage_reasons?.length ? draft.lineage_reasons[draft.lineage_reasons.length - 1] : null;
  const attempt = draft.attempt ?? 1;
  return (
    <section aria-label="待审批草稿" className="mt-4 flex flex-col items-end gap-1.5">
      <ToolWorkGroup steps={steps} verb="查询" className="w-full max-w-[82%] sm:max-w-[72%]" />
      {prior && (
        <p className="max-w-[82%] truncate px-1 text-2xs text-faint sm:max-w-[72%]" title={prior.reason}>
          第 {prior.attempt} 版打回：{prior.reason}
        </p>
      )}
      <div className="-mb-[3px] flex items-center gap-1 px-0.5 text-[11px] leading-4 text-faint">
        {status === "edited" ? (
          <span className="font-medium text-primary">已改写 · 待发送</span>
        ) : status === "rejected" ? (
          <span className="font-medium text-muted">已拒绝</span>
        ) : (
          <>
            <span className="font-medium text-muted">待审批</span>
            {ownerName && <span>· {ownerName}</span>}
          </>
        )}
        {attempt > 1 && <span className="tabular-nums">· 第 {attempt} 版</span>}
        {!orig.length && <span>· 本轮无回复</span>}
        {draft.stale && <span className="text-warn">· 有新消息</span>}
      </div>
      {bubbles.length > 0 && (
        <div className={cx("flex max-w-[82%] flex-col items-end gap-[3px] transition-opacity duration-150 sm:max-w-[72%]", status === "rejected" && "opacity-[.45]")}>
          {bubbles.map((b, i) => (
            <div key={i} className={cx("draft-bubble", i === 0 && "rounded-tr-[6px]")}>
              {b}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- 人机交互：底部审批台（统一审批清单）

type PendingAction = ActiveDraft["pending_actions"][number];

// 每个待放行项右侧统一的「同意 | 拒绝」；拒绝按钮同时是浮层锚点（已填原因时显示圆点提示）
function DecisionSeg({
  label,
  state,
  disabled,
  expanded,
  hasReason,
  reasonTitle,
  rejectRef,
  onApprove,
  onReject,
}: {
  label: string;
  state: ReplyStatus;
  disabled: boolean;
  expanded: boolean;
  hasReason?: boolean;
  reasonTitle?: string;
  rejectRef: RefObject<HTMLButtonElement>;
  onApprove: () => void;
  onReject: () => void;
}) {
  const approved = state === "approved";
  return (
    <div className="seg" role="group" aria-label={`${label}：同意或拒绝`}>
      <button type="button" disabled={disabled} aria-pressed={approved} onClick={onApprove} className={cx("seg-item", approved && "seg-on")}>
        同意
      </button>
      <button
        ref={rejectRef}
        type="button"
        disabled={disabled}
        aria-pressed={!approved}
        aria-haspopup="dialog"
        aria-expanded={expanded}
        title={reasonTitle || (state === "rejected" ? "点击填写或修改拒绝原因" : undefined)}
        onClick={onReject}
        className={cx("seg-item", state === "rejected" && "seg-on text-danger hover:text-danger", state === "edited" && "seg-on")}
      >
        拒绝
        {state === "rejected" && hasReason && <span aria-hidden className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-primary" />}
      </button>
    </div>
  );
}

// 写操作行：点「拒绝」即设为拒绝并弹出锚定浮层填写理由；理由实时保存，关窗不丢
function ActionDecisionRow({
  act,
  rejected,
  reason,
  open,
  disabled,
  onDecide,
  onReason,
  onOpen,
  onClose,
}: {
  act: PendingAction;
  rejected: boolean;
  reason: string;
  open: boolean;
  disabled: boolean;
  onDecide: (d: "approved" | "rejected") => void;
  onReason: (v: string) => void;
  onOpen: () => void;
  onClose: () => void;
}) {
  const rejectRef = useRef<HTMLButtonElement>(null);
  const { label, icon: Icon } = toolMeta(act.name);
  const brief = toolArgsBrief(act.name, act.arguments, useSchema().fields);
  const finish = () => {
    onClose();
    rejectRef.current?.focus({ preventScroll: true });
  };
  return (
    <li className="flex min-h-10 items-center gap-2.5 rounded-lg px-1.5">
      <span className={cx("tool-icon", rejected && "text-faint")}><Icon className="h-3.5 w-3.5" aria-hidden /></span>
      <span className={cx("shrink-0 text-[13px]", rejected ? "text-faint line-through" : "text-fg")} title={act.name}>{label}</span>
      {brief && (
        <span className={cx("min-w-0 flex-1 truncate text-2xs", rejected ? "text-faint/70 line-through" : "text-faint")}>{brief}</span>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <DecisionSeg
          label={label}
          state={rejected ? "rejected" : "approved"}
          disabled={disabled}
          expanded={open}
          hasReason={!!reason.trim()}
          reasonTitle={reason.trim() || undefined}
          rejectRef={rejectRef}
          onApprove={() => {
            onDecide("approved");
            onClose();
          }}
          onReject={() => {
            if (open) {
              onClose();
              return;
            }
            onDecide("rejected");
            onOpen();
          }}
        />
      </div>
      <FloatingCard anchorRef={rejectRef} open={open} onClose={onClose} label={`拒绝：${label}`} placement="top-end">
        <div className="space-y-2.5">
          <div>
            <p className="truncate text-[13px] font-medium text-fg">拒绝 · {label}</p>
            <p className="mt-0.5 text-2xs text-muted">填写拒绝原因用于 AI 学习，点「按理由重试」时也会据此重新生成</p>
          </div>
          <textarea
            autoFocus
            rows={2}
            data-reason-input="true"
            value={reason}
            onChange={(e) => onReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                finish();
              }
            }}
            placeholder="说明拒绝该操作的原因（选填）"
            aria-label={`拒绝「${label}」的理由`}
            className="note-input"
          />
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="text-action"
              onClick={() => {
                onDecide("approved");
                finish();
              }}
            >
              撤销拒绝
            </button>
            <button type="button" className="btn-primary ml-auto h-7 px-2.5 text-2xs" onClick={finish}>
              确定
            </button>
          </div>
        </div>
      </FloatingCard>
    </li>
  );
}

function CollabApprovalCard({
  id,
  draft,
  cardRef,
  hidden,
  onManualReply,
  onReplyView,
  onCleared,
  onRegenerated,
}: {
  id: string;
  draft: ActiveDraft;
  cardRef?: RefObject<HTMLDivElement>;
  hidden?: boolean;
  onManualReply: () => void;
  onReplyView: (v: ReplyView) => void;
  onCleared: (clearedId: string) => void;
  onRegenerated: (d: ActiveDraft | null) => void;
}) {
  const conn = useDeviceConn();
  const client = useClient();
  const origBubbles = useMemo(() => parseDraftBubbles(draft), [draft.bubbles, draft.text]);

  const [actionDecisions, setActionDecisions] = useState<Record<string, "approved" | "rejected">>(() =>
    Object.fromEntries(draft.pending_actions.map((a) => [a.id, "approved" as const])),
  );
  const [actionReasons, setActionReasons] = useState<Record<string, string>>({});
  // 回复三态：采用 AI 原稿 / 拒绝 / 采用改写稿。bubbles 是改写缓冲，editedBubbles 是已保存的改写稿
  const [replyStatus, setReplyStatus] = useState<ReplyStatus>("approved");
  const [bubbles, setBubbles] = useState<string[]>(() => (origBubbles.length ? origBubbles : [""]));
  const [editedBubbles, setEditedBubbles] = useState<string[]>([]);
  const [replyReason, setReplyReason] = useState("");
  const [editNote, setEditNote] = useState("");
  const [replyTab, setReplyTab] = useState<"reason" | "edit">("reason");
  // 同一时间只开一个浮层：`act:<id>` 或 `reply`
  const [openPop, setOpenPop] = useState<string | null>(null);
  // 回传给消息流的状态所属草稿；换草稿的首帧仍指向旧草稿，避免新草稿闪现旧的改写稿
  const [viewDraftId, setViewDraftId] = useState(draft.id);
  const [busy, setBusy] = useState<null | "send" | "retry" | "regen" | "discard">(null);
  const replyRejectRef = useRef<HTMLButtonElement>(null);
  const replyRewriteRef = useRef<HTMLButtonElement>(null);
  const replyControlsRef = useRef<HTMLDivElement>(null);

  const latestDraftRef = useRef(draft);
  latestDraftRef.current = draft;

  // 仅在换草稿时重置；开关浮层、切到手写回复都不丢已填理由和改写文案
  useEffect(() => {
    const d = latestDraftRef.current;
    const nextOrig = parseDraftBubbles(d);
    setActionDecisions(Object.fromEntries(d.pending_actions.map((a) => [a.id, "approved" as const])));
    setActionReasons({});
    setReplyStatus("approved");
    setBubbles(nextOrig.length ? nextOrig : [""]);
    setEditedBubbles([]);
    setReplyReason("");
    setEditNote("");
    setReplyTab("reason");
    setOpenPop(null);
    setViewDraftId(d.id);
  }, [draft.id]);

  useEffect(() => {
    if (hidden) setOpenPop(null);
  }, [hidden]);

  useEffect(() => {
    onReplyView({ draftId: viewDraftId, status: replyStatus, bubbles: editedBubbles });
  }, [viewDraftId, replyStatus, editedBubbles, onReplyView]);

  const approvedIds = useMemo(
    () => draft.pending_actions.filter((a) => actionDecisions[a.id] !== "rejected").map((a) => a.id),
    [draft.pending_actions, actionDecisions],
  );
  const rejectedActionIds = useMemo(
    () => draft.pending_actions.filter((a) => actionDecisions[a.id] === "rejected").map((a) => a.id),
    [draft.pending_actions, actionDecisions],
  );

  const cleanBubbles = useMemo(() => bubbles.map((b) => b.trim()).filter(Boolean), [bubbles]);
  const isTextEdited = useMemo(
    () => cleanBubbles.join("<sep>").replace(/\s+/g, "") !== origBubbles.join("<sep>").replace(/\s+/g, ""),
    [cleanBubbles, origBubbles],
  );
  const canSaveRewrite = isTextEdited && cleanBubbles.length > 0;

  // 实际会执行 / 发出的内容决定底栏文案，绝不在全部拒绝时显示「同意发送」
  const hasReply = origBubbles.length > 0;
  const hasItems = hasReply || draft.pending_actions.length > 0;
  const replyRejected = hasReply && replyStatus === "rejected";
  const willRunActions = approvedIds.length > 0;
  const willSendReply = hasReply && (replyStatus === "approved" || replyStatus === "edited");
  const hasSomethingToSend = willRunActions || willSendReply;
  const hasAnyRejection = rejectedActionIds.length > 0 || replyRejected;
  const outBubbles = !willSendReply ? [] : replyStatus === "edited" ? editedBubbles : origBubbles;
  const canSend = !busy && hasSomethingToSend && (replyStatus !== "edited" || editedBubbles.length > 0);

  const retryReasonWith = (withReply: boolean) => {
    const parts: string[] = [];
    for (const act of draft.pending_actions) {
      if (actionDecisions[act.id] !== "rejected") continue;
      const r = (actionReasons[act.id] ?? "").trim();
      if (r) parts.push(`[${act.name}] ${r}`);
    }
    if (withReply && replyReason.trim()) parts.push(replyReason.trim());
    return parts.join("；");
  };
  const combinedRetryReason = retryReasonWith(replyRejected);
  const popRetryReason = retryReasonWith(true);

  const send = async () => {
    if (!canSend) return;
    setBusy("send");
    const rejReasonMap: Record<string, string> = {};
    for (const aid of rejectedActionIds) {
      const r = (actionReasons[aid] ?? "").trim();
      if (r) rejReasonMap[aid] = r;
    }
    const live = pin(conn);
    try {
      const res = await client.sendDraft(id, draft.id, {
        bubbles: outBubbles,
        comment: willSendReply && replyStatus === "edited" ? editNote.trim() : "",
        approved_action_ids: approvedIds,
        ...(Object.keys(rejReasonMap).length ? { rejected_action_reasons: rejReasonMap } : {}),
      });
      if (!live()) return;
      for (const m of res.messages ?? []) conn?.events.emit({ type: "message", message: m });
      if (res.annotation) conn?.events.emit({ type: "annotation", contact_id: id, annotation: res.annotation });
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
      if (live()) toast(`发送失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const retryWithFeedback = async (override?: string) => {
    const reason = (override ?? combinedRetryReason).trim();
    if (!reason || busy) return;
    setBusy("retry");
    const live = pin(conn);
    try {
      const res = await client.retryDraft(id, draft.id, {
        reason,
        rejected_action_ids: rejectedActionIds,
      });
      if (!live()) return;
      if (res.draft) {
        onRegenerated(res.draft);
      } else {
        toast("重试未生成新方案", "error");
      }
    } catch (e) {
      if (live()) toast(`重试失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const regen = async () => {
    if (busy) return;
    setBusy("regen");
    const live = pin(conn);
    try {
      const res = await client.agentDraft(id);
      if (!live()) return;
      if (res.draft_obj) {
        onRegenerated(res.draft_obj);
      } else {
        toast("未生成新的待审批方案", "error");
      }
    } catch (e) {
      if (live()) toast(`生成失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const discard = async () => {
    if (busy) return;
    setBusy("discard");
    const live = pin(conn);
    try {
      const res = await client.discardDraft(id, draft.id, combinedRetryReason || undefined);
      if (!live()) return;
      if (res.annotation) conn?.events.emit({ type: "annotation", contact_id: id, annotation: res.annotation });
      onCleared(draft.id);
    } catch (e) {
      if (live()) toast(`操作失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("[data-reason-input]")) return;
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
      if (openPop || !hasSomethingToSend || !canSend) return;
      e.preventDefault();
      void send();
    }
  };

  const setDecision = (aid: string, d: "approved" | "rejected") => setActionDecisions((prev) => ({ ...prev, [aid]: d }));
  const setReason = (aid: string, v: string) => setActionReasons((prev) => ({ ...prev, [aid]: v }));
  const closePop = (key: string) => setOpenPop((p) => (p === key ? null : p));

  // 回复行三个入口：同意 = 采用 AI 原稿（不学）；代替回答 = 改写回复；指出错误 = 写理由打回
  const finishReply = () => {
    closePop("reply");
    (replyTab === "edit" ? replyRewriteRef : replyRejectRef).current?.focus({ preventScroll: true });
  };
  const openReplyPop = (tab: "reason" | "edit") => {
    setReplyTab(tab);
    setOpenPop("reply");
  };
  const approveReply = () => {
    setReplyStatus("approved");
    closePop("reply");
  };
  const rejectReply = () => {
    if (openPop === "reply" && replyStatus === "rejected" && replyTab === "reason") {
      closePop("reply");
      return;
    }
    setReplyStatus("rejected");
    openReplyPop("reason");
  };
  const rewriteReply = () => {
    if (openPop === "reply" && replyTab === "edit") {
      closePop("reply");
      return;
    }
    openReplyPop("edit");
  };
  const undoReplyReject = () => {
    setReplyStatus("approved");
    finishReply();
  };
  const confirmReplyReason = () => {
    setReplyStatus("rejected");
    finishReply();
  };
  const saveRewrite = () => {
    if (!canSaveRewrite) return;
    setBubbles(cleanBubbles);
    setEditedBubbles(cleanBubbles);
    setReplyStatus("edited");
    finishReply();
  };
  const onReplyPopKeyDown = (e: React.KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    if (replyTab === "edit") saveRewrite();
    else confirmReplyReason();
  };

  const shownReply = replyStatus === "edited" ? editedBubbles : origBubbles;
  const primaryLabel = willSendReply && replyStatus === "edited"
    ? "发送改稿"
    : hasAnyRejection
      ? willSendReply ? "发送已通过项" : "执行已通过项"
      : hasReply ? "同意发送" : "确认执行";
  const PrimaryIcon = willSendReply && replyStatus === "edited" ? SendHorizontal : Check;
  const retryReady = !!combinedRetryReason.trim();
  const retryIcon = busy === "retry" ? <Spinner className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" aria-hidden />;

  return (
    <div
      ref={cardRef}
      onKeyDown={onKeyDown}
      className={cx("chat-composer shrink-0 px-3 sm:px-6", hidden && "hidden")}
      role="region"
      aria-label="人机交互审批"
    >
      <div className="dock mx-auto max-w-[760px]">
        {hasItems && (
          <ul className="px-1.5 pt-1.5" aria-label="本轮待审批项">
            {draft.pending_actions.map((act) => (
              <ActionDecisionRow
                key={act.id}
                act={act}
                rejected={actionDecisions[act.id] === "rejected"}
                reason={actionReasons[act.id] ?? ""}
                open={openPop === `act:${act.id}`}
                disabled={!!busy}
                onDecide={(d) => setDecision(act.id, d)}
                onReason={(v) => setReason(act.id, v)}
                onOpen={() => setOpenPop(`act:${act.id}`)}
                onClose={() => closePop(`act:${act.id}`)}
              />
            ))}
            {hasReply && (
              <li className="flex min-h-10 items-center gap-2.5 rounded-lg px-1.5">
                <span className={cx("tool-icon", replyRejected && "text-faint")}><MessageSquare className="h-3.5 w-3.5" aria-hidden /></span>
                <span className={cx("shrink-0 text-[13px]", replyRejected ? "text-faint line-through" : "text-fg")}>
                  拟发回复
                  {shownReply.length > 1 && <span className="ml-1 text-2xs tabular-nums text-faint">· {shownReply.length} 条</span>}
                </span>
                <span
                  className={cx("min-w-0 flex-1 truncate text-2xs", replyRejected ? "text-faint/70 line-through" : "text-faint")}
                  title={shownReply.join("\n")}
                >
                  {shownReply.join(" ")}
                </span>
                <div ref={replyControlsRef} className="seg ml-auto" role="group" aria-label="拟发回复：同意、代替回答或指出错误">
                  <button
                    type="button"
                    disabled={!!busy}
                    aria-pressed={replyStatus === "approved"}
                    onClick={approveReply}
                    className={cx("seg-item", replyStatus === "approved" && "seg-on")}
                  >
                    同意
                  </button>
                  <button
                    ref={replyRewriteRef}
                    type="button"
                    disabled={!!busy}
                    aria-pressed={replyStatus === "edited"}
                    aria-haspopup="dialog"
                    aria-expanded={openPop === "reply" && replyTab === "edit"}
                    title={replyStatus === "edited" ? "已代替回答，点击继续修改" : undefined}
                    onClick={rewriteReply}
                    className={cx("seg-item", replyStatus === "edited" && "seg-on text-primary hover:text-primary")}
                  >
                    代替回答
                  </button>
                  <button
                    ref={replyRejectRef}
                    type="button"
                    disabled={!!busy}
                    aria-pressed={replyStatus === "rejected"}
                    aria-haspopup="dialog"
                    aria-expanded={openPop === "reply" && replyTab === "reason"}
                    title={replyReason.trim() || undefined}
                    onClick={rejectReply}
                    className={cx("seg-item", replyStatus === "rejected" && "seg-on text-danger hover:text-danger")}
                  >
                    指出错误
                    {replyStatus === "rejected" && replyReason.trim() && <span aria-hidden className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-primary" />}
                  </button>
                </div>
                <FloatingCard
                  anchorRef={replyControlsRef}
                  returnFocusRef={replyTab === "edit" ? replyRewriteRef : replyRejectRef}
                  open={openPop === "reply"}
                  onClose={() => closePop("reply")}
                  label="处理拟发回复"
                  placement="top-end"
                  className="w-[380px] max-w-[calc(100vw-2rem)]"
                >
                  <div className="space-y-2.5" onKeyDown={onReplyPopKeyDown}>
                    <div className="flex items-center gap-2">
                      <p className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">处理拟发回复</p>
                      <div className="seg" role="tablist" aria-label="处理方式">
                        {([["reason", "指出错误"], ["edit", "代替回答"]] as const).map(([key, text]) => (
                          <button
                            key={key}
                            type="button"
                            role="tab"
                            aria-selected={replyTab === key}
                            onClick={() => setReplyTab(key)}
                            className={cx("seg-item", replyTab === key && "seg-on")}
                          >
                            {text}
                          </button>
                        ))}
                      </div>
                    </div>
                    {replyTab === "reason" ? (
                      <>
                        <textarea
                          autoFocus
                          rows={3}
                          data-reason-input="true"
                          value={replyReason}
                          onChange={(e) => setReplyReason(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === "Enter" && !e.shiftKey) {
                              e.preventDefault();
                              e.stopPropagation();
                              confirmReplyReason();
                            }
                          }}
                          placeholder="指出哪里错了，或希望怎么调整…"
                          aria-label="指出错误"
                          className="note-input"
                        />
                        <div className="flex items-center gap-1">
                          <button type="button" className="text-action" onClick={undoReplyReject}>
                            改回同意
                          </button>
                          <div className="ml-auto flex items-center gap-1">
                            <button
                              type="button"
                              className="btn-ghost h-7 px-2 text-2xs"
                              disabled={!popRetryReason || !!busy}
                              title={popRetryReason ? "按理由立即重新生成" : "先写下理由"}
                              onClick={() => void retryWithFeedback(popRetryReason)}
                            >
                              {busy === "retry" ? <Spinner className="h-3 w-3" /> : <RotateCcw className="h-3 w-3" aria-hidden />}
                              立即重试
                            </button>
                            <button type="button" className="btn-primary h-7 px-2.5 text-2xs" onClick={confirmReplyReason}>
                              确定
                            </button>
                          </div>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="max-h-60 space-y-1 overflow-y-auto rounded-lg bg-sunken/60 px-2.5 py-1.5">
                          {bubbles.map((text, idx) => (
                            <div key={idx} className="group/bubble relative">
                              <DraftBubbleInput
                                autoFocus={idx === 0}
                                value={text}
                                onChange={(v) => setBubbles((prev) => prev.map((x, i) => (i === idx ? v : x)))}
                                label={bubbles.length > 1 ? `第 ${idx + 1} 条回复气泡` : "代替回答内容"}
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
                        <div className="-mt-1 flex items-center gap-1">
                          <button type="button" className="text-action" onClick={() => setBubbles((prev) => [...prev, ""])}>
                            <Plus className="h-3 w-3" aria-hidden />
                            分段
                          </button>
                          {isTextEdited && (
                            <button type="button" className="text-action" onClick={() => setBubbles(origBubbles.length ? origBubbles : [""])}>
                              还原
                            </button>
                          )}
                        </div>
                        <div className="border-t border-line/60 pt-1">
                          <input
                            data-reason-input="true"
                            value={editNote}
                            onChange={(e) => setEditNote(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.key !== "Enter") return;
                              e.preventDefault();
                              e.stopPropagation();
                              saveRewrite();
                            }}
                            placeholder="说明（选填）"
                            aria-label="改写说明"
                            className="dock-input"
                          />
                        </div>
                        <div className="flex items-center gap-1">
                          <button type="button" className="text-action" onClick={undoReplyReject}>
                            改回同意
                          </button>
                          <div className="ml-auto flex items-center gap-1.5">
                            {!canSaveRewrite && (
                              <span className="text-2xs text-faint">{cleanBubbles.length ? "修改文案后保存" : "回复不能为空"}</span>
                            )}
                            <button
                              type="button"
                              className="btn-primary h-7 px-2.5 text-2xs"
                              disabled={!canSaveRewrite}
                              title="⌘/Ctrl+Enter 保存"
                              onClick={saveRewrite}
                            >
                              保存
                            </button>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                </FloatingCard>
              </li>
            )}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-1 p-1.5">
          <button type="button" className="btn-ghost px-2" disabled={!!busy} onClick={onManualReply}>
            <PenLine className="h-3.5 w-3.5" aria-hidden />
            手写回复
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="重新生成"
            title="重新生成"
            disabled={!!busy}
            onClick={() => void regen()}
          >
            {busy === "regen" ? <Spinner className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" aria-hidden />}
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="放弃草稿"
            title="放弃草稿"
            disabled={!!busy}
            onClick={() => void discard()}
          >
            {busy === "discard" ? <Spinner className="h-3.5 w-3.5" /> : <X className="h-3.5 w-3.5" aria-hidden />}
          </button>
          <div className="ml-auto flex min-w-0 items-center gap-1.5">
            {hasSomethingToSend ? (
              <>
                {hasAnyRejection && (
                  <button
                    type="button"
                    className="btn-outline"
                    disabled={!retryReady || !!busy}
                    title={retryReady ? "按理由重新生成" : "请先填写理由"}
                    onClick={() => void retryWithFeedback()}
                  >
                    {retryIcon}
                    按理由重试
                  </button>
                )}
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!canSend}
                  title="⌘/Ctrl+Enter"
                  onClick={() => void send()}
                >
                  {busy === "send" ? <Spinner className="h-3.5 w-3.5" /> : <PrimaryIcon className="h-3.5 w-3.5" aria-hidden />}
                  {primaryLabel}
                </button>
              </>
            ) : hasItems ? (
              <>
                {!retryReady && <span className="min-w-0 truncate px-1 text-2xs text-faint">填写理由后可重试</span>}
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!retryReady || !!busy}
                  title={retryReady ? "按理由重新生成" : "请先填写理由"}
                  onClick={() => void retryWithFeedback()}
                >
                  {retryIcon}
                  按理由重试
                </button>
              </>
            ) : (
              <span className="px-1 text-2xs text-faint">本轮无待审批内容</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// 改稿气泡：无边框、随内容增高，聚焦时以面板底色抬起当前可编辑气泡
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
      className="-mx-1.5 block w-[calc(100%+0.75rem)] resize-none rounded-md bg-transparent px-1.5 py-0.5 pr-7 text-[14px] leading-[22px] text-fg outline-none transition-colors placeholder:text-faint hover:bg-hover/60 focus:bg-panel focus-visible:outline-none"
    />
  );
}

// ---------------------------------------------------------------- 输入框

type ComposerActions = { focusReply(draft?: string): void };
const EMOJIS = ["🙂", "👍", "🙏", "✅", "📍", "👋"];
const Composer = forwardRef<
  ComposerActions,
  {
    id: string;
    status: ConvStatus;
    aiPending: boolean;
    hidden?: boolean;
    onReturnToDraft?: () => void;
  }
>(function Composer({ id, status, aiPending, hidden, onReturnToDraft }, ref) {
  const device = useDeviceKey();
  const conn = useDeviceConn();
  const client = useClient();
  // 未发送的手写内容按「设备 + 会话」保存，切换会话再回来时恢复
  const [text, setText] = useState(() => getDraft(device, id));
  useEffect(() => { setDraft(device, id, text); }, [device, id, text]);
  // 发送失败：在输入框上方显示错误条，保留原文，可重试
  const [failure, setFailure] = useState<{ text: string; retry?: "send" | (() => void) } | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [busy, setBusy] = useState<null | "send" | "file">(null);
  const [attachOpen, setAttachOpen] = useState(false);
  const [files, setFiles] = useState<FileEntry[] | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mobile = useMedia("(max-width: 639px)");
  useImperativeHandle(ref, () => ({
    focusReply(draft) {
      if (draft !== undefined) setText(draft);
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
      if (x && typeof x === "object" && "id" in x && "contact_id" in x) conn?.events.emit({ type: "message", message: x as Message });
  };

  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy("send");
    const live = pin(conn);
    try {
      const sent = await client.send(id, t);
      if (!live()) return;
      pushMsg(sent);
      setText("");
      clearDraft(device, id);
      setFailure(null);
    } catch (e) {
      if (live()) setFailure({ text: `发送失败：${errText(e)}`, retry: "send" });
    } finally {
      setBusy(null);
      ta.current?.focus();
    }
  };
  const upload = async (f: File) => {
    setAttachOpen(false);
    setBusy("file");
    const live = pin(conn);
    setFailure(null);
    try {
      const sent = await client.uploadFile(id, f);
      if (live()) pushMsg(sent);
    } catch (e) {
      if (live()) setFailure({ text: `上传失败：${errText(e)}`, retry: () => void upload(f) });
    } finally {
      setBusy(null);
    }
  };
  const sendExisting = async (path: string) => {
    setAttachOpen(false);
    setBusy("file");
    const live = pin(conn);
    setFailure(null);
    try {
      const sent = await client.sendExistingFile(id, path);
      if (live()) pushMsg(sent);
    } catch (e) {
      if (live()) setFailure({ text: `发送失败：${errText(e)}`, retry: () => void sendExisting(path) });
    } finally {
      setBusy(null);
    }
  };
  const openAttach = () => {
    setAttachOpen((v) => !v);
    if (files) return;
    const live = pin(conn);
    client.files().then((list) => live() && setFiles(list)).catch(() => live() && setFiles([]));
  };

  const canSend = !!text.trim() && !busy;
  const insertEmoji = (emoji: string) => {
    const el = ta.current;
    const start = el?.selectionStart ?? text.length;
    setText(text.slice(0, start) + emoji + text.slice(el?.selectionEnd ?? start));
    setEmojiOpen(false);
    setAttachOpen(false);
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(start + emoji.length, start + emoji.length); });
  };
  const emojiButtons = EMOJIS.map((emoji) => <button key={emoji} role="menuitem" tabIndex={-1} className="icon-btn" onClick={() => insertEmoji(emoji)}>{emoji}</button>);
  const attachMenu = (position: string) => (
    <Popover open={attachOpen} onClose={() => setAttachOpen(false)} className={cx(position, "w-72")}>
      {mobile && <div className="flex gap-1 border-b border-line px-1 pb-1" aria-label="表情">{emojiButtons}</div>}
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
  );
  const fileField = (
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
  );
  const failureBar = failure && (
    <div role="alert" className={cx("flex items-center gap-2 rounded-xl bg-danger-soft py-1 pl-3 pr-1 text-[13px] text-danger", mobile ? "mb-2" : "mb-2")}>
      <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 break-words py-1">{failure.text}</span>
      {failure.retry && <button type="button" className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-2 font-medium hover:bg-danger/10 disabled:opacity-50 max-sm:h-11"
        disabled={!!busy || (failure.retry === "send" && !text.trim())} onClick={failure.retry === "send" ? () => void send() : failure.retry}><RotateCcw className="h-3.5 w-3.5" aria-hidden />重试</button>}
      <button type="button" className="icon-btn h-8 w-8 shrink-0 text-danger hover:bg-danger/10" aria-label="关闭错误提示" onClick={() => setFailure(null)}>
        <X className="h-4 w-4" />
      </button>
    </div>
  );
  const textarea = (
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
      placeholder="回复客户…"
      aria-label="消息内容"
      className={mobile
        ? "block max-h-[160px] min-w-0 flex-1 resize-none bg-transparent py-[9px] text-[16px] leading-[22px] outline-none placeholder:text-faint focus-visible:outline-none"
        : "block max-h-[200px] min-h-[44px] w-full resize-none bg-transparent px-3.5 pb-1.5 pt-3 text-[13.5px] leading-[21px] outline-none placeholder:text-faint focus-visible:outline-none"}
    />
  );
  const pendingStatus = (
    <div className={cx("flex min-w-0 items-center gap-1.5 text-2xs text-muted", mobile ? "px-4 pb-1" : "flex-1 px-2")} role="status">
      {aiPending && <><Spinner className="h-3 w-3" />{status === "draft" ? "AI 正在生成方案" : "AI 正在回复"}</>}
    </div>
  );
  const returnBar = onReturnToDraft && (
    <div className={cx("flex items-center gap-2 text-2xs text-faint", mobile ? "px-4 pb-1.5" : "px-3.5 pt-2")}>
      <span className="min-w-0 truncate">AI 草稿待审批</span>
      <button type="button" className="shrink-0 rounded font-medium text-primary hover:underline" onClick={onReturnToDraft}>
        返回审批
      </button>
    </div>
  );

  if (mobile) {
    // 手机（iOS 式）：⊕ 附件（含表情） + 圆角输入框（有内容时内嵌发送）；顶部细线分隔，不用渐隐
    return (
      <div className={cx("chat-composer mt-0 border-t border-line/70 bg-panel bg-none px-1.5 pt-1.5", hidden && "hidden")}>
        {failureBar && <div className="px-1.5">{failureBar}</div>}
        {returnBar}
        {aiPending && pendingStatus}
        <div className="flex items-end gap-0.5 pr-1.5">
          <div className="relative shrink-0">
            <button className="icon-btn h-11 w-11 rounded-full text-muted" onClick={openAttach} aria-label="附件和表情" title="附件和表情" aria-expanded={attachOpen} aria-haspopup="menu" disabled={!!busy}>
              {busy === "file" ? <Spinner /> : <PlusCircle className="h-[26px] w-[26px]" strokeWidth={1.5} />}
            </button>
            {attachMenu("bottom-full left-0 mb-1")}
            {fileField}
          </div>
          <div className="mb-0.5 flex min-h-10 min-w-0 flex-1 items-end rounded-[20px] border border-input-line bg-panel pl-3.5 pr-1 transition-colors focus-within:border-primary/40">
            {textarea}
            {(text.trim() || busy === "send") && (
              <button className="mb-[5px] flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-primary text-primary-fg disabled:opacity-50"
                onClick={send} disabled={!canSend} aria-label="发送">
                {busy === "send" ? <Spinner className="h-4 w-4" /> : <ArrowUp className="h-[18px] w-[18px]" strokeWidth={2.2} />}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={cx("chat-composer shrink-0 px-3 sm:px-6", hidden && "hidden")}>
      <div className="mx-auto max-w-[760px]">
        {failureBar}
        <div className="dock">
          {returnBar}
          {textarea}
          <div className="flex items-center gap-0.5 px-2 pb-2 pt-0.5">
            <div className="relative">
              <button className="icon-btn h-7 w-7" onClick={openAttach} aria-label="附件" title="附件" aria-expanded={attachOpen} aria-haspopup="menu" disabled={!!busy}>
                {busy === "file" ? <Spinner /> : <Paperclip className="h-4 w-4" />}
              </button>
              {attachMenu("bottom-10 left-0")}
              {fileField}
            </div>
            <div className="relative">
              <button className="icon-btn h-7 w-7" onClick={() => setEmojiOpen(!emojiOpen)} aria-label="表情" title="表情" aria-expanded={emojiOpen} aria-haspopup="menu" disabled={!!busy}><Smile className="h-4 w-4" /></button>
              <Popover open={emojiOpen} onClose={() => setEmojiOpen(false)} className="bottom-full left-0 flex gap-1 p-1">
                {emojiButtons}
              </Popover>
            </div>
            {pendingStatus}
            <span className="mr-2.5 hidden whitespace-nowrap text-[11px] text-faint md:inline" aria-hidden>↵ 发送 · ⇧↵ 换行</span>
            <button
              className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-fg text-panel transition-opacity hover:bg-fg/85 disabled:cursor-not-allowed disabled:opacity-35"
              title="Enter 发送 · Shift+Enter 换行"
              onClick={send}
              disabled={!canSend}
              aria-label="发送"
            >
              {busy === "send" ? <Spinner className="h-3.5 w-3.5" /> : <ArrowUp className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});
