// 助理的界面：右侧助理栏、对话流、输入框，以及在助理栏和助理页之间飞行的头像。
// 助理栏在除助理页以外的所有页面显示；进入助理页时头像从助理栏飞到输入框，离开时飞回去。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowUp, BookOpen, ChevronRight, Maximize2, MessagesSquare, PanelRightClose, SquarePen, User, X } from "lucide-react";
import logo from "../assets/assistant.png";
import {
  errText, upcoming, useAssistant, useAssistantConn, useConnections, useMergedConvs,
  type AssistantContext, type AssistantMessage, type AssistantRef, type DeviceConn, type Route,
} from "../core";
import { cx, href, Markdown, Modal, relTime, Spinner, toast, useMedia } from "../ui";

// ---------------------------------------------------------------- 头像与飞行

export function AssistantMark({ size = 28, className, mark }: { size?: number; className?: string; mark?: "dock" | "page" | "rail" }) {
  return <img src={logo} alt="" aria-hidden width={size} height={size} data-assistant-mark={mark}
    className={cx("shrink-0 select-none", className)} style={{ width: size, height: size, borderRadius: Math.round(size * 0.24) }} draggable={false} />;
}

const reduceMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const visible = (r: DOMRect | null | undefined): r is DOMRect => !!r && r.width > 0 && r.height > 0;

/**
 * 克隆一个头像从 from 飞到 to，落地前隐藏真正的目标头像。
 * 每一帧重新量目标位置：进入助理页时右侧助理栏正在收起、页面懒加载，输入框会在飞行途中移动，
 * 只在起飞时量一次会落到旧位置再跳一下（Windows 上窗口常更宽、更容易看到）。
 */
export function flyMark(from: DOMRect, to: HTMLElement) {
  if (reduceMotion() || !visible(from) || !visible(to.getBoundingClientRect()) || typeof requestAnimationFrame !== "function") return false;
  const ghost = document.createElement("img");
  ghost.src = logo;
  ghost.alt = "";
  ghost.setAttribute("aria-hidden", "true");
  Object.assign(ghost.style, {
    position: "fixed", left: `${from.left}px`, top: `${from.top}px`, width: `${from.width}px`, height: `${from.height}px`,
    borderRadius: `${Math.round(from.width * 0.24)}px`, zIndex: "100", pointerEvents: "none", transformOrigin: "50% 50%",
    boxShadow: "0 6px 18px rgb(0 0 0 / .18)", willChange: "transform",
  });
  document.body.appendChild(ghost);
  to.style.visibility = "hidden";
  const fx = from.left + from.width / 2, fy = from.top + from.height / 2;
  const start = performance.now(), duration = 520;
  let frame = 0, finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    cancelAnimationFrame(frame);
    ghost.remove();
    to.style.visibility = "";
  };
  const step = (now: number) => {
    const end = to.isConnected ? to.getBoundingClientRect() : null;
    if (!visible(end)) return done();
    const t = Math.min(1, Math.max(0, (now - start) / duration));
    const e = 1 - (1 - t) ** 3;
    const dx = end.left + end.width / 2 - fx, dy = end.top + end.height / 2 - fy;
    // 先向上抬一点再落下，走一条弧线；中途略放大
    const lift = Math.min(120, Math.abs(dy) * 0.25 + 40) * Math.sin(Math.PI * e);
    const scale = (1 + (end.width / from.width - 1) * e) * (1 + 0.2 * Math.sin(Math.PI * e));
    ghost.style.transform = `translate(${dx * e}px, ${dy * e - lift}px) scale(${scale})`;
    if (t < 1) frame = requestAnimationFrame(step);
    else done();
  };
  step(start);
  return true;
}

// 助理栏与助理页各自登记头像；路由切换时由助理栏发起飞行，助理页晚挂载时补飞
const flight: { from: DOMRect | null; at: number; target: HTMLElement | null; back: DOMRect | null; backAt: number } = {
  from: null, at: 0, target: null, back: null, backAt: 0,
};
function tryFly() {
  if (!flight.from || !flight.target || performance.now() - flight.at > 1500) return;
  flyMark(flight.from, flight.target);
  flight.from = null;
}

/** 助理页输入框旁的头像：进入时接住从助理栏飞来的头像，离开时记下位置让助理栏接回去 */
function PageMark() {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current?.querySelector("img") ?? null;
    flight.target = el;
    tryFly();
    return () => {
      flight.back = el?.getBoundingClientRect() ?? null;
      flight.backAt = performance.now();
      flight.target = null;
    };
  }, []);
  return <span ref={ref} className="mt-0.5 flex"><AssistantMark size={28} mark="page" /></span>;
}

// ---------------------------------------------------------------- 会话

const PAGE_LABEL: Record<string, string> = {
  home: "工作台", inbox: "会话", contacts: "联系人档案", wiki: "知识库", jobs: "岗位", skills: "技能", agents: "AI 员工", progress: "进度",
};

/** 当前页面作为提问的上下文，联系人页带上联系人名 */
function useRouteContext(route: Route): { context: AssistantContext; label: string } {
  const convs = useMergedConvs().scoped;
  return useMemo(() => {
    const page = route.page;
    const name = (page === "contacts" || page === "inbox") && route.id
      ? convs?.find((c) => c.contact_id === route.id && c.device === route.device)?.name : undefined;
    const base = PAGE_LABEL[page] ?? "设置";
    return { context: { page, ...(route.id ? { id: route.id } : {}) }, label: name ? `${base} · ${name}` : base };
  }, [route.page, route.id, route.device, convs]);
}

export interface AssistantSession {
  conn: DeviceConn | null;
  reason: "" | "offline" | "outdated";
  assistant: ReturnType<typeof useAssistant>;
  context: AssistantContext;
  label: string;
}
export function useAssistantSession(route: Route): AssistantSession {
  const { conn, reason } = useAssistantConn(route);
  const assistant = useAssistant(conn);
  const { context, label } = useRouteContext(route);
  return { conn, reason, assistant, context, label };
}

const REF_ICON = { contact: User, wiki: BookOpen, conversation: MessagesSquare } as const;
const refHref = (r: AssistantRef, conn: DeviceConn) =>
  href(r.kind === "contact" ? "contacts" : r.kind === "wiki" ? "wiki" : "inbox", r.id, conn.key);

function Refs({ refs, conn }: { refs: AssistantRef[]; conn: DeviceConn }) {
  const [all, setAll] = useState(false);
  const shown = all ? refs : refs.slice(0, 4);
  return <div className="mt-2 flex flex-wrap gap-1.5">
    {shown.map((r) => {
      const Icon = REF_ICON[r.kind];
      return <a key={`${r.kind}:${r.id}`} href={refHref(r, conn)}
        className="inline-flex h-6 max-w-[180px] items-center gap-1 rounded-md border border-line bg-panel px-2 text-[12px] text-fg transition-colors hover:bg-hover">
        <Icon className="h-3 w-3 shrink-0 text-faint" aria-hidden /><span className="truncate">{r.title}</span>
      </a>;
    })}
    {refs.length > shown.length && <button type="button" onClick={() => setAll(true)} aria-label={`显示其余 ${refs.length - shown.length} 项`}
      className="inline-flex h-6 items-center rounded-md border border-line px-2 text-[12px] text-muted hover:bg-hover">+{refs.length - shown.length}</button>}
  </div>;
}

function Steps({ steps }: { steps: string[] }) {
  if (!steps.length) return null;
  return <details className="group mb-1 text-[12px] text-faint">
    <summary className="inline-flex cursor-pointer list-none items-center gap-0.5 hover:text-muted [&::-webkit-details-marker]:hidden">
      <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" aria-hidden />检索了 {steps.length} 项
    </summary>
    <ul className="mt-1 space-y-0.5 pl-4">{steps.map((s, i) => <li key={i}>{s}</li>)}</ul>
  </details>;
}

function Message({ m, conn, markSize }: { m: AssistantMessage; conn: DeviceConn; markSize: number }) {
  if (m.role === "user") return <li className="flex justify-end">
    <div className="max-w-[85%] whitespace-pre-wrap rounded-[14px] rounded-br-md bg-hover px-3 py-2 text-[13.5px] leading-[21px] [overflow-wrap:anywhere]">{m.text}</div>
  </li>;
  return <li className="flex gap-2.5">
    <AssistantMark size={markSize} className="mt-0.5" />
    <div className="min-w-0 flex-1 text-[13.5px] leading-[22px] [overflow-wrap:anywhere]">
      <Steps steps={m.steps} />
      <Markdown text={m.text} device={conn.key} untrusted />
      {m.refs.length > 0 && <Refs refs={m.refs} conn={conn} />}
    </div>
  </li>;
}

/** 对话流：历史 + 正在检索 + 发送失败 */
export function AssistantMessages({ session, markSize = 24, className }: { session: AssistantSession; markSize?: number; className?: string }) {
  const { conn, assistant: { state, loadMore, send, dismissError }, context } = session;
  if (!conn) return null;
  const { items, pending, error, hasMore } = state;
  return <div className={className}>
    {hasMore && <button type="button" className="btn-ghost mx-auto mb-3 flex h-7 text-[12px]" onClick={() => void loadMore()}>更早的对话</button>}
    <ul className="flex flex-col gap-4" aria-label="与助理的对话">
      {items.map((m) => <Message key={m.id} m={m} conn={conn} markSize={markSize} />)}
      {pending && <li className="flex items-center gap-2.5 text-[13px] text-muted" role="status">
        <AssistantMark size={markSize} />
        <Spinner className="h-3.5 w-3.5" />
        <span className="min-w-0 truncate">{pending.steps.length ? `正在检索 · ${pending.steps[pending.steps.length - 1]}` : "正在检索…"}</span>
      </li>}
    </ul>
    {error && (error.code === "ASSISTANT_NO_MODEL"
      ? <p role="alert" className="mt-4 text-[13px] text-muted">还没有配置模型。<a className="text-primary hover:underline" href={href("models", undefined, conn.key)}>去配置模型</a></p>
      : <p role="alert" className="mt-4 flex flex-wrap items-center gap-x-2 text-[13px] text-danger">
        <span className="min-w-0">{error.draft ? "没有得到回答：" : "对话加载失败："}{error.text}</span>
        {error.draft && <button type="button" className="text-primary hover:underline" onClick={() => void send(error.draft, context)}>重试</button>}
        <button type="button" className="icon-btn ml-auto h-6 w-6" aria-label="关闭提示" onClick={dismissError}><X className="h-3.5 w-3.5" /></button>
      </p>)}
  </div>;
}

/** 输入框：Enter 发送，Shift+Enter 换行，输入法选字时的 Enter 不发送 */
// 没发出去的草稿按设备分开保存：设备切换后不会把给 A 的内容发给 B
const drafts = new Map<string, string>();

export function AssistantComposer({ session, page, className }: { session: AssistantSession; page?: boolean; className?: string }) {
  const { conn, reason, assistant: { state, send }, context, label } = session;
  const key = conn?.identityKey ?? "";
  const [draft, setDraft] = useState(() => ({ key, text: drafts.get(key) ?? "" }));
  // 设备变了就换成那台设备自己的草稿（在渲染中切换，按键不会落到旧草稿上）
  const current = draft.key === key ? draft : { key, text: drafts.get(key) ?? "" };
  if (current !== draft) setDraft(current);
  const text = current.text;
  const setText = (next: string | ((t: string) => string)) => setDraft((d) => {
    const t = typeof next === "function" ? next(d.key === key ? d.text : drafts.get(key) ?? "") : next;
    if (key) drafts.set(key, t);
    return { key, text: t };
  });
  const box = useRef<HTMLTextAreaElement>(null);
  // 发送失败时把原文放回输入框
  useEffect(() => { if (state.error?.draft) setText((t) => t || state.error!.draft); }, [state.error]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);
  const disabled = !conn;
  const busy = !!state.pending;
  const submit = () => {
    if (disabled || busy || !text.trim() || current.key !== conn?.identityKey) return;
    void send(text, context);
    setText("");
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    submit();
  };
  const placeholder = reason === "outdated" ? "需更新设备后可用" : reason === "offline" ? "设备未连接" : "问问联系人、会话或知识库";
  return <div className={cx("dock flex items-start gap-2.5 px-3 py-2.5", className)}>
    {page && <PageMark />}
    <div className="min-w-0 flex-1">
      <textarea ref={box} rows={1} value={text} disabled={disabled} onChange={(e) => setText(e.target.value)} onKeyDown={onKey}
        aria-label="给助理发消息" placeholder={placeholder}
        className="block max-h-40 min-h-[24px] w-full resize-none bg-transparent py-0.5 text-[13.5px] leading-[21px] text-fg max-md:text-[16px] max-md:leading-[24px] outline-none placeholder:text-faint disabled:cursor-not-allowed" />
      <div className="mt-1.5 flex items-center gap-2">
        {!page && conn && <span className="inline-flex h-[22px] min-w-0 items-center rounded-md bg-hover px-2 text-[12px] text-muted" title="助理会参考你正在看的页面">
          <span className="truncate">{label}</span>
        </span>}
        <button type="button" onClick={submit} disabled={disabled || busy || !text.trim()} aria-label="发送"
          className="ml-auto inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-fg transition-opacity disabled:bg-select disabled:text-faint">
          {busy ? <Spinner className="h-3.5 w-3.5" /> : <ArrowUp className="h-4 w-4" aria-hidden />}
        </button>
      </div>
    </div>
  </div>;
}

/** 确认框记住打开时的设备：设备变了就关掉，不会清空另一台设备的对话 */
export function NewConversation({ session, children }: { session: AssistantSession; children: (open: () => void) => ReactNode }) {
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { items, pending } = session.assistant.state;
  const key = session.conn?.identityKey ?? null;
  const open = target !== null && target === key;
  useEffect(() => { if (target !== null && target !== key && !busy) setTarget(null); }, [target, key, busy]);
  const setOpen = (on: boolean) => setTarget(on ? key : null);
  return <>
    {children(() => { if (key && items.length && !pending) setOpen(true); })}
    <Modal open={open} title="开始新对话？" onClose={() => !busy && setOpen(false)}>
      <p className="text-muted">当前对话会被清空，无法恢复。</p>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={() => setOpen(false)}>取消</button>
        <button type="button" className="btn-primary" disabled={busy} onClick={async () => {
          setBusy(true);
          try { await session.assistant.clear(target!); setOpen(false); } catch (e) { toast(`没有清空：${errText(e)}`, "error"); } finally { setBusy(false); }
        }}>{busy && <Spinner className="h-3.5 w-3.5" />}开始新对话</button>
      </div>
    </Modal>
  </>;
}

// ---------------------------------------------------------------- 右侧助理栏

const SUGGESTIONS = ["今天有哪些会话需要我处理？", "最近哪些联系人没回复？", "这周新增了多少位联系人？"];

/** 空对话时的示例问题：点一下直接发出 */
export function AssistantSuggestions({ session, className }: { session: AssistantSession; className?: string }) {
  if (!session.conn) return null;
  const busy = !!session.assistant.state.pending;
  return <ul className={cx("flex flex-wrap items-start gap-1.5", className)} aria-label="可以这样问">
    {SUGGESTIONS.map((q) => <li key={q}><button type="button" onClick={() => void session.assistant.send(q, session.context)} disabled={busy}
      className="inline-flex min-h-8 items-center rounded-full border border-line bg-panel px-3 text-left text-[13px] text-fg transition-colors hover:bg-hover disabled:opacity-60">{q}</button></li>)}
  </ul>;
}
const COLLAPSE_KEY = "assistant-dock-collapsed";
const readFlag = (key: string) => { try { return globalThis.localStorage?.getItem(key) === "1"; } catch { return false; } };
const writeFlag = (key: string, on: boolean) => { try { globalThis.localStorage?.setItem(key, on ? "1" : "0"); } catch { /* 隐私模式等无法保存，只在本次生效 */ } };
export const isAssistantRoute = (route: Route) => route.page === "home" && route.id === "assistant";

function EmptyDock({ session, onHome }: { session: AssistantSession; onHome: boolean }) {
  const all = useMergedConvs().scoped;
  const next = useMemo(() => (onHome ? [] : upcoming(all ?? [], Date.now() / 1000, relTime).slice(0, 3)), [all, onHome]);
  return <div className="flex flex-col gap-4">
    {next.length > 0 && <section aria-label="接下来">
      <h3 className="mb-1.5 text-2xs font-medium text-faint">接下来</h3>
      <ul className="overflow-hidden rounded-[10px] border border-line">
        {next.map(({ c, when, text, urgent }) => <li key={c.refKey} className="border-b border-line last:border-0">
          <a href={href("inbox", c.contact_id, c.device)} className="flex h-9 items-center gap-2.5 px-3 text-[13px] transition-colors hover:bg-hover">
            <span className={cx("w-14 shrink-0 whitespace-nowrap text-2xs", urgent ? "font-medium text-danger" : "text-faint")}>{when}</span>
            <span className="min-w-0 flex-1 truncate">{c.name} · <span className="text-muted">{text}</span></span>
          </a>
        </li>)}
      </ul>
    </section>}
    <AssistantSuggestions session={session} className="flex-col" />
  </div>;
}

function DockBody({ session, route, onCollapse, titlebar, floating }: { session: AssistantSession; route: Route; onCollapse: () => void; titlebar?: boolean; floating?: boolean }) {
  const scroller = useRef<HTMLDivElement>(null);
  const { items, pending } = session.assistant.state;
  const multi = useConnections().filter((c) => c.enabled && c.status.phase === "online").length > 1;
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length, pending?.steps.length, !!pending]); // eslint-disable-line react-hooks/exhaustive-deps
  const empty = !items.length && !pending && !session.assistant.state.error;
  return <>
    <header className={cx("app-drag flex h-12 shrink-0 items-center gap-2 border-b border-line pl-4 pr-2", titlebar && "titlebar-end")}>
      <AssistantMark size={26} mark="dock" />
      <h2 className="text-[14px] font-semibold">助理</h2>
      {multi && session.conn && <span className="min-w-0 truncate text-2xs text-faint" title="助理查询这台设备上的数据">{session.conn.name}</span>}
      <span className="flex-1" />
      <NewConversation session={session}>{(open) =>
        <button type="button" className="icon-btn h-7 w-7" title="新对话" aria-label="新对话" disabled={!items.length} onClick={open}><SquarePen className="h-4 w-4" /></button>}
      </NewConversation>
      <a className="icon-btn h-7 w-7" title="在主界面打开" aria-label="在主界面打开" href={href("home", "assistant", session.conn?.key)}><Maximize2 className="h-4 w-4" /></a>
      {floating
        ? <button type="button" className="icon-btn h-7 w-7" title="关闭助理（Esc）" aria-label="关闭助理" onClick={onCollapse}><X className="h-4 w-4" /></button>
        : <button type="button" className="icon-btn h-7 w-7" title="收起助理栏" aria-label="收起助理栏" onClick={onCollapse}><PanelRightClose className="h-4 w-4" /></button>}
    </header>
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      {empty ? <EmptyDock session={session} onHome={route.page === "home"} /> : <AssistantMessages session={session} />}
    </div>
    <AssistantComposer session={session} className="mx-3 mb-3" />
  </>;
}

/** 页面至少要留这么宽，否则助理栏自动收成窄条、点开时用浮层：打开了条目的页面（会话、联系人详情）要多留 */
const roomFor = (route: Route) => (route.id && !isAssistantRoute(route) ? 960 : 640);

/**
 * 右侧助理栏。≥1280px 且页面放得下时常驻（可收起成一列窄条），放不下时自动收成窄条、点开用浮层；
 * 768–1279px 用右下角按钮打开浮层，手机不显示。
 * 外层宽度做动画，内层固定宽度贴右边：头像位置始终是展开后的最终位置，飞行动画可以直接量。
 */
export function AssistantDock({ route }: { route: Route }) {
  const wide = useMedia("(min-width: 1280px)");
  const docked = useMedia("(min-width: 768px)");
  const session = useAssistantSession(route);
  const onPage = isAssistantRoute(route);
  const [collapsed, setCollapsed] = useState(() => readFlag(COLLAPSE_KEY));
  const [drawer, setDrawer] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const prevOnPage = useRef<boolean | null>(null);
  /** 最近一次能看见的助理头像位置：进入助理页时窄条已经卸载，起飞点要提前记下 */
  const lastMark = useRef<DOMRect | null>(null);
  const [room, setRoom] = useState(Infinity);
  const collapse = (v: boolean) => { setCollapsed(v); writeFlag(COLLAPSE_KEY, v); };
  const squeezed = room - 360 < roomFor(route);
  const open = wide && !onPage && !collapsed && !squeezed;
  const rail = wide && !onPage && !open;
  const visibleMark = () => document.querySelector<HTMLElement>(
    open ? '[data-assistant-mark="dock"]' : rail ? '[data-assistant-mark="rail"]' : "[data-assistant-launcher] img");

  useLayoutEffect(() => {
    const el = wrap.current?.parentElement;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setRoom(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [wide]);
  useLayoutEffect(() => {
    if (onPage || !docked) return;
    const r = visibleMark()?.getBoundingClientRect();
    if (visible(r)) lastMark.current = r;
  });
  // 告诉页面顶栏：Windows 无边框窗口右上角的安全区由谁让出
  useEffect(() => {
    const root = document.documentElement;
    if (open) root.dataset.assistantDock = "open";
    else if (rail) root.dataset.assistantDock = "rail";
    else delete root.dataset.assistantDock;
    return () => { delete root.dataset.assistantDock; };
  }, [open, rail]);

  useEffect(() => setDrawer(false), [route.page, route.id]);
  useEffect(() => { if (open) setDrawer(false); }, [open]);
  useLayoutEffect(() => {
    const was = prevOnPage.current;
    prevOnPage.current = onPage;
    if (was === null || was === onPage) return;
    if (onPage) {
      // 进入助理页：从离开前看得见的那个头像（助理栏、窄条或右下角按钮）起飞
      const from = lastMark.current;
      if (!visible(from)) return;
      flight.from = from;
      flight.at = performance.now();
      tryFly();
    } else if (flight.back && performance.now() - flight.backAt < 1500) {
      // 离开助理页：飞回此刻看得见的头像
      const mark = visibleMark();
      if (mark) flyMark(flight.back, mark);
      flight.back = null;
    }
  }, [onPage]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!docked) return null;
  if (!wide) {
    if (onPage) return null;
    return <>
      {!drawer && <button type="button" data-assistant-launcher onClick={() => setDrawer(true)} aria-label="打开助理" title="助理"
        className="fixed bottom-5 right-5 z-30 rounded-[14px] shadow-[0_6px_20px_rgb(0_0_0/0.18)] transition-transform hover:scale-105">
        <AssistantMark size={44} />
      </button>}
      {drawer && <Drawer session={session} route={route} onClose={() => setDrawer(false)} />}
    </>;
  }
  return <div ref={wrap} className={cx("relative shrink-0 overflow-hidden transition-[width] duration-300 ease-out", open ? "w-[360px]" : rail ? "w-11" : "w-0")}>
    <aside ref={panel} aria-label="助理" aria-hidden={!open} {...(open ? {} : { inert: "" })}
      className={cx("absolute inset-y-0 right-0 flex w-[360px] flex-col border-l border-line bg-panel transition-opacity duration-200", !open && "opacity-0")}>
      <DockBody session={session} route={route} onCollapse={() => collapse(true)} titlebar />
    </aside>
    {rail && <div className="assistant-rail absolute inset-y-0 right-0 flex w-11 flex-col items-center border-l border-line bg-panel pt-2.5">
      <button type="button" onClick={() => (squeezed ? setDrawer(true) : collapse(false))} aria-label={squeezed ? "打开助理" : "展开助理栏"} title={squeezed ? "打开助理" : "展开助理栏"}
        className="rounded-lg transition-transform hover:scale-105">
        <AssistantMark size={26} mark="rail" />
      </button>
    </div>}
    {drawer && !onPage && <Drawer session={session} route={route} onClose={() => setDrawer(false)} />}
  </div>;
}

/**
 * 浮层助理栏。Windows 无边框窗口右上角是系统的最小化 / 最大化 / 关闭按钮（标题栏覆盖层），
 * 浮层整体放到标题栏下方，不再被窗口按钮压住、也不用给顶栏留 138px 空白；其他平台贴顶 8px。
 */
const WIN_BELOW_TITLEBAR = "[html[data-desktop=win32][data-chrome=frameless]_&]:top-[calc(var(--titlebar-h)+8px)]";
function Drawer({ session, route, onClose }: { session: AssistantSession; route: Route; onClose: () => void }) {
  const ref = useRef<HTMLElement>(null);
  // 打开后直接可以输入；Esc 关闭并把焦点还给打开它的按钮
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.querySelector<HTMLTextAreaElement>("textarea:not(:disabled)")?.focus();
    return () => {
      // 焦点已经去了别处（点了页面里的链接等）就不抢回来
      if (document.activeElement && document.activeElement !== document.body) return;
      const back = opener?.isConnected ? opener : document.querySelector<HTMLElement>("[data-assistant-launcher], .assistant-rail button");
      back?.focus();
    };
  }, []);
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[role="dialog"]')) return;
    e.preventDefault();
    onClose();
  };
  return <aside ref={ref} aria-label="助理" onKeyDown={onKey} className={cx("fixed inset-y-2 right-2 z-40 flex w-[360px] max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-[0_12px_40px_rgb(0_0_0/0.18)]", WIN_BELOW_TITLEBAR)}>
    <DockBody session={session} route={route} onCollapse={onClose} floating />
  </aside>;
}
