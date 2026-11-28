// 共享的小组件与工具函数
import { lazy, memo, Suspense, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Laptop, Loader2, Monitor, Server, X } from "lucide-react";
import {
  channelLabel,
  formatHref,
  normalizeDeviceKey,
  useClient,
  useConnections,
  useDeviceConn,
  useDeviceKey,
  type DeviceKey,
  type DevicePhase,
  type DevicePlatform,
} from "./core";

export const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(" ");

// hash 路由跳转：#/page/id 或 #/d/<device>/page/id
export const href = (page: string, id?: string, device?: DeviceKey | null) =>
  formatHref(page, id, device, normalizeDeviceKey);

export function go(page: string, id?: string, device?: DeviceKey | null) {
  const hash = href(page, id, device);
  if (location.hash !== hash) location.hash = hash;
}

export { channelLabel, clock, dayLabel, errText, fmtSize, relTime } from "./core";

// ---------------------------------------------------------------- 设备标识与作用域选择器

export function DeviceIcon({ platform, className = "h-3 w-3" }: { platform?: DevicePlatform | null; className?: string }) {
  if (platform === "mac") return <Laptop aria-hidden className={cx("shrink-0", className)} />;
  if (platform === "linux") return <Server aria-hidden className={cx("shrink-0", className)} />;
  return <Monitor aria-hidden className={cx("shrink-0", className)} />;
}

export function DeviceBadge({
  name,
  platform,
  offline,
  compact,
  className,
}: {
  name: string;
  platform?: DevicePlatform | null;
  offline?: boolean;
  compact?: boolean;
  className?: string;
}) {
  return (
    <span
      title={offline ? `${name}（离线）` : name}
      aria-label={compact ? (offline ? `${name}（离线）` : name) : undefined}
      className={cx(
        "inline-flex min-w-0 items-center gap-1 text-[11px] leading-4 text-faint",
        offline && "opacity-60",
        className,
      )}
    >
      <DeviceIcon platform={platform} className="h-3 w-3 shrink-0" />
      {!compact && <span className="truncate">{name}</span>}
    </span>
  );
}

const SCOPE_PHASE_LABEL: Partial<Record<DevicePhase, string>> = {
  offline: "离线",
  unauthorized: "授权失效",
  mismatch: "身份不匹配",
  connecting: "连接中",
};

/** 作用域页面统一设备选择器：仅多设备（或当前处于非本机路由）时出现 */
export function DeviceScopeSelect({
  page,
  device,
  onChange,
  operateOnly,
  className,
}: {
  page: string;
  device?: DeviceKey;
  onChange?: (next: DeviceKey) => void;
  operateOnly?: boolean;
  className?: string;
}) {
  const ctxDevice = useDeviceKey();
  const current = normalizeDeviceKey(device ?? ctxDevice);
  const connections = useConnections();
  const enabled = connections.filter((c) => c.enabled);
  if (enabled.length <= 1 && current === "local") return null;
  const activeConn = enabled.find((c) => c.key === current);
  return (
    <label className={cx("inline-flex max-w-[200px] items-center gap-1.5 rounded-md border border-line bg-panel px-2 py-1 text-2xs text-muted hover:bg-hover", className)} title="当前管理设备">
      <DeviceIcon platform={activeConn?.platform} className="h-3.5 w-3.5 text-muted" />
      <select
        aria-label="选择设备"
        className="min-w-0 flex-1 cursor-pointer bg-transparent text-fg outline-none"
        value={current}
        onChange={(e) => {
          const next = e.target.value as DeviceKey;
          if (onChange) onChange(next);
          else go(page, undefined, next);
        }}
      >
        {enabled.map((c) => {
          const readOnly = c.status.phase === "online" && !c.scopes.includes("operate");
          const suffix = SCOPE_PHASE_LABEL[c.status.phase] ?? (readOnly ? "只读" : "");
          const disabled = c.key !== current && (c.status.phase === "unauthorized" || c.status.phase === "mismatch" || (operateOnly && !c.canOperate));
          return (
            <option key={c.key} value={c.key} disabled={disabled}>
              {c.name}{c.isLocal ? "（本机）" : ""}{suffix ? ` · ${suffix}` : ""}
            </option>
          );
        })}
        {!activeConn && <option value={current}>未知设备</option>}
      </select>
    </label>
  );
}

export function ReadOnlyBadge({ className }: { className?: string }) {
  return <span className={cx("quiet-badge shrink-0", className)}>只读</span>;
}

// 每分钟刷新一次，让相对时间保持新鲜
export function useMinuteTick() {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((x) => x + 1), 60000);
    return () => clearInterval(t);
  }, []);
}

export function useMedia(q: string) {
  const [m, setM] = useState(() => typeof matchMedia !== "undefined" && matchMedia(q).matches);
  useEffect(() => {
    const mq = matchMedia(q);
    const on = () => setM(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [q]);
  return m;
}

export function useDebounced<T>(v: T, ms = 250) {
  const [d, setD] = useState(v);
  useEffect(() => {
    const t = setTimeout(() => setD(v), ms);
    return () => clearTimeout(t);
  }, [v, ms]);
  return d;
}

// ---------------------------------------------------------------- 头像、徽章

/** shape="rounded"：圆角方块（手机会话列表），默认圆形 */
export const Avatar = memo(function Avatar({ name, size = 36, image, device, shape = "circle" }: { name: string; size?: number; image?: string; device?: DeviceKey; shape?: "circle" | "rounded" }) {
  const [failed, setFailed] = useState<string>();
  const retriedRef = useRef<string | undefined>();
  const conn = useDeviceConn(device);
  const client = useClient(device);
  void conn?.media.param();
  const isImage = !!image && /^(https?:\/\/|\/(?!\/))/i.test(image);
  const src = isImage ? client.absUrl(image!) : "";
  // 名字以数字结尾（如「骑手 r001」）显示末两位，区分同前缀的骑手；否则取首字
  const digits = /(\d+)$/.exec((name || "").trim())?.[1];
  const initial = digits ? digits.slice(-2) : Array.from((name || "?").trim())[0]?.toUpperCase() || "?";
  const mark = image && !isImage ? Array.from(image).slice(0, 2).join("") : initial;
  return (
    <span aria-hidden className={cx("flex shrink-0 items-center justify-center overflow-hidden bg-hover font-semibold tabular-nums text-muted", shape === "rounded" ? "" : "rounded-full border border-line")}
      style={{ width: size, height: size, borderRadius: shape === "rounded" ? Math.round(size * 0.26) : undefined, fontSize: Math.max(9, Math.round(size * (digits && mark === initial ? (shape === "rounded" ? 0.33 : 0.36) : 0.4))) }}>
      {isImage && failed !== src
        ? <img src={src} alt="" width={size} height={size} className="h-full w-full object-cover" onError={() => {
          setFailed(src);
          if (conn && conn.token && image && retriedRef.current !== `${conn.key}:${image}`) {
            retriedRef.current = `${conn.key}:${image}`;
            void conn.media.refresh();
          }
        }} />
        : mark}
    </span>
  );
});

export function StageBadge({ stage, className }: { stage?: string; className?: string }) {
  if (!stage) return null;
  return (
    <span
      className={cx(
        "inline-flex h-5 shrink-0 items-center rounded px-1.5 text-2xs font-medium",
        stage === "已入职" ? "bg-ok-soft text-ok" : "bg-hover text-muted",
        className,
      )}
    >
      {stage}
    </span>
  );
}

export function ChannelTag({ channel }: { channel?: string }) {
  if (!channel) return null;
  return (
    <span className="inline-flex h-4 shrink-0 items-center whitespace-nowrap text-2xs leading-none text-muted">
      {channelLabel(channel)}
    </span>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cx("animate-spin", className ?? "h-4 w-4")} aria-label="加载中" />;
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 p-6 text-center text-muted">
      {icon && <div className="text-faint">{icon}</div>}
      <div className="text-[13px] font-medium">{title}</div>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- Markdown

const LazyMarkdown = lazy(() => import("./components/MarkdownView"));
export const Markdown = memo(function Markdown({ text, className, device }: { text: string; className?: string; device?: DeviceKey }) {
  return (
    <Suspense fallback={<div className={cx("md whitespace-pre-wrap text-muted", className)}>{text}</div>}>
      <LazyMarkdown text={text} className={className} device={device} />
    </Suspense>
  );
});

// ---------------------------------------------------------------- 表单控件

export function Switch({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50",
        checked ? "bg-primary" : "bg-line",
      )}
    >
      <span
        className={cx(
          "inline-block h-4 w-4 rounded-full bg-white shadow transition-transform",
          checked ? "translate-x-[18px]" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

export function TagInput({
  value,
  onChange,
  disabled,
  label,
  placeholder = "添加",
  inline = false,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  disabled?: boolean;
  label: string;
  placeholder?: string;
  inline?: boolean;
}) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const t = draft.trim();
    setDraft("");
    if (t && !value.includes(t)) onChange([...value, t]);
  };
  return (
    <div
      className={cx(
        "flex min-h-8 flex-wrap items-center gap-1",
        !inline && "rounded-md border border-line bg-panel px-1.5 py-1 focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/15",
        disabled && "opacity-60",
      )}
    >
      {value.map((t) => (
        <span key={t} className={cx("inline-flex items-center gap-0.5 rounded bg-hover pl-1.5 pr-0.5 text-2xs text-fg",
          inline ? "min-h-6 max-w-full" : "h-5")}>
          {inline ? <span className="min-w-0 [overflow-wrap:anywhere]">{t}</span> : t}
          {!disabled && (
            <button
              type="button"
              aria-label={`移除 ${t}`}
              className="shrink-0 rounded p-0.5 text-faint hover:text-fg"
              onClick={() => onChange(value.filter((x) => x !== t))}
            >
              <X className="h-3 w-3" aria-hidden />
            </button>
          )}
        </span>
      ))}
      {!disabled && (
        <input
          aria-label={label}
          className={cx("min-w-16 flex-1 bg-transparent px-1 text-[13px] placeholder:text-faint",
            inline ? "h-7 rounded-md hover:bg-hover focus:bg-hover" : "h-5 outline-none")}
          value={draft}
          placeholder={inline || !value.length ? placeholder : ""}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              add();
            } else if (e.key === "Backspace" && !draft && value.length) onChange(value.slice(0, -1));
          }}
          onBlur={add}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 浮层

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  width = 420,
  fullScreen = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  width?: number;
  fullScreen?: boolean;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const titleId = useId();
  const descriptionId = useId();
  close.current = onClose;
  useEffect(() => {
    if (!open || !dialog.current) return;
    const panel = dialog.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () => [...panel.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex="0"]',
    )].filter((el) => el.getClientRects().length > 0);
    const initial = panel.querySelector<HTMLElement>("[data-autofocus]");
    if (!panel.contains(previous)) (initial ?? focusable()[0] ?? panel).focus();
    const handleKey = (event: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== panel) return;
      if (event.key === "Escape" && !event.defaultPrevented && !document.activeElement?.closest('[role="menu"]')) {
        event.preventDefault();
        close.current();
      }
      if (event.key !== "Tab") return;
      const targets = focusable();
      const next = event.shiftKey ? targets[targets.length - 1] : targets[0];
      const edge = event.shiftKey ? targets[0] : targets[targets.length - 1];
      if (!panel.contains(document.activeElement) || document.activeElement === edge || document.activeElement === panel) {
        event.preventDefault();
        (next ?? panel).focus();
      }
    };
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("keydown", handleKey);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);
  if (!open) return null;
  return createPortal(
    <div className={fullScreen ? "fixed inset-0 z-50 flex overscroll-contain" : "dialog-overlay"}
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={description ? descriptionId : undefined} tabIndex={-1}
        className={cx("anim-in flex max-h-full w-full flex-col", fullScreen ? "bg-panel" : "glass-pop rounded-2xl")}
        style={fullScreen ? undefined : { maxWidth: width }}>
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-2">
          <h2 id={titleId} className="break-words text-[15px] font-semibold">{title}</h2>
          <button type="button" className="icon-btn shrink-0" onClick={onClose} aria-label="关闭"><X className="h-4 w-4" /></button>
        </div>
        <div className={cx("min-h-0 overflow-y-auto overscroll-contain", fullScreen ? "flex flex-1 flex-col" : "p-4")}>
          {description && <p id={descriptionId} className="mb-3 text-muted">{description}</p>}
          {children}
        </div>
      </div>
    </div>, document.body,
  );
}

// 鼠标/触控打开菜单时把焦点放在菜单容器上（不画焦点框），键盘打开时聚焦首项
let pointerIntent = false;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", () => { pointerIntent = true; }, true);
  document.addEventListener("keydown", () => { pointerIntent = false; }, true);
}

export function Popover({
  open,
  onClose,
  children,
  className,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const panel = ref.current;
    const container = panel?.parentElement;
    if (!open || !panel || !container) return;
    trigger.current = container.querySelector<HTMLElement>('[aria-expanded="true"][aria-haspopup="menu"]')
      ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const items = () => [...panel.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')]
      .filter((item) => item.getClientRects().length > 0);
    if (pointerIntent) panel.focus({ preventScroll: true });
    else items()[0]?.focus({ preventScroll: true });

    const down = (event: PointerEvent) => {
      if (!container.contains(event.target as Node)) close.current();
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !container.contains(document.activeElement)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        close.current();
        trigger.current?.focus({ preventScroll: true });
      }
      if (!panel.contains(document.activeElement)) return;
      if (event.key === "Tab") {
        trigger.current?.focus({ preventScroll: true });
        close.current();
        return;
      }
      const options = items();
      const current = options.indexOf(document.activeElement as HTMLElement);
      const last = options.length - 1;
      const forward = current === last ? 0 : current + 1;
      const backward = current <= 0 ? last : current - 1;
      const next = { ArrowDown: forward, ArrowRight: forward, ArrowUp: backward, ArrowLeft: backward, Home: 0, End: last }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      options[next]?.focus();
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  if (!open) return null;
  return (
    <div ref={ref} role="menu" tabIndex={-1}
      onClickCapture={(event) => {
        if ((event.target as Element).closest('[role^="menuitem"]')) trigger.current?.focus({ preventScroll: true });
      }}
      className={cx("anim-in glass-pop absolute z-40 rounded-xl p-1 outline-none focus-visible:outline-none", className)}>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- Toast

type Toast = { id: number; text: string; tone: "error" | "ok" | "info" };
const toastSubs = new Set<(t: Toast[]) => void>();
let toasts: Toast[] = [];
let tid = 0;
export function toast(text: string, tone: Toast["tone"] = "info") {
  const t = { id: ++tid, text, tone };
  toasts = [...toasts, t].slice(-4);
  toastSubs.forEach((f) => f(toasts));
  setTimeout(() => {
    toasts = toasts.filter((x) => x.id !== t.id);
    toastSubs.forEach((f) => f(toasts));
  }, tone === "error" ? 5000 : 2500);
}
export function Toaster() {
  const [list, setList] = useState<Toast[]>([]);
  useEffect(() => {
    toastSubs.add(setList);
    return () => void toastSubs.delete(setList);
  }, []);
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-[60] mx-auto flex w-fit max-w-[calc(100%-2rem)] flex-col items-center gap-2" aria-live="polite">
      {list.map((t) => (
        <div
          key={t.id}
          className={cx(
            "anim-in pointer-events-auto break-words rounded-lg px-3 py-2 text-[13px] shadow-pop",
            t.tone === "error" ? "border border-danger/30 bg-danger-soft text-danger" : "bg-fg text-panel",
          )}
        >
          {t.text}
        </div>
      ))}
    </div>
  );
}
