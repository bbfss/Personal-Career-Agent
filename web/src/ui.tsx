// 共享的小组件与工具函数
import { lazy, memo, Suspense, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Laptop, Loader2, Monitor, Network, Server, X } from "lucide-react";
import {
  channelLabel,
  emptyState,
  fieldKind,
  formatHref,
  getConvState,
  normalizeDeviceKey,
  parseFieldText,
  sourceLabel,
  useClient,
  useConnections,
  useDeviceConn,
  useDeviceKey,
  useWorkspaceRevision,
  type DeviceConn,
  type DeviceKey,
  type DevicePhase,
  type DevicePlatform,
  type FieldSpec,
  type ResourceSource,
} from "./core";

export const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(" ");

// hash 路由跳转：#/page/id 或 #/d/<device>/page/id；不指定设备时用当前范围所在的设备
export const href = (page: string, id?: string, device?: DeviceKey | null) =>
  formatHref(page, id, device ?? getConvState().device, normalizeDeviceKey);

export function go(page: string, id?: string, device?: DeviceKey | null) {
  const hash = href(page, id, device);
  if (location.hash !== hash) location.hash = hash;
}

export { channelLabel, clock, dayLabel, errText, fmtSize, relTime } from "./core";

// ---------------------------------------------------------------- 未保存离开提示
// 编辑页登记未保存的草稿；应用内跳转（含浏览器前进后退）和切换范围先确认，关闭或刷新页面走浏览器提示。

const leaveGuards = new Set<{ discard(): void }>();
let pendingLeave: (() => void) | null = null;
const leaveSubs = new Set<() => void>();
function setPendingLeave(action: (() => void) | null) {
  pendingLeave = action;
  leaveSubs.forEach((f) => f());
}
export const hasUnsaved = () => leaveGuards.size > 0;
/** 没有未保存内容时立即执行，否则等用户确认放弃 */
export function guardLeave(action: () => void) {
  if (hasUnsaved()) setPendingLeave(action);
  else action();
}
/** dirty 期间登记；用户确认放弃时调用 discard，调用方须清掉草稿。返回的函数用于保存成功后、跳转前立即解除 */
export function useLeaveGuard(dirty: boolean, discard: () => void): () => void {
  const latest = useRef(discard);
  const active = useRef<{ discard(): void }>();
  latest.current = discard;
  useEffect(() => {
    if (!dirty) return;
    const guard = { discard: () => latest.current() };
    active.current = guard;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    leaveGuards.add(guard);
    window.addEventListener("beforeunload", warn);
    return () => {
      leaveGuards.delete(guard);
      window.removeEventListener("beforeunload", warn);
    };
  }, [dirty]);
  return () => { if (active.current) leaveGuards.delete(active.current); };
}
export function LeaveDialog() {
  const action = useSyncExternalStore(
    (f) => { leaveSubs.add(f); return () => void leaveSubs.delete(f); },
    () => pendingLeave,
  );
  const leave = () => {
    const guards = [...leaveGuards];
    leaveGuards.clear();
    setPendingLeave(null);
    guards.forEach((g) => g.discard());
    action?.();
  };
  return <Modal open={!!action} onClose={() => setPendingLeave(null)} title="放弃未保存的修改？">
    <div className="flex justify-end gap-2">
      <button type="button" className="btn-ghost" data-autofocus onClick={() => setPendingLeave(null)}>继续编辑</button>
      <button type="button" className="btn-danger" onClick={leave}>放弃修改</button>
    </div>
  </Modal>;
}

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

/** 条目所属的工作区或设备；只有一台设备时不显示 */
export function SourceBadge({ conn, className }: { conn?: DeviceConn | null; className?: string }) {
  useWorkspaceRevision();
  const enabled = useConnections().filter((c) => c.enabled);
  if (!conn || enabled.length <= 1) return null;
  return <DeviceBadge name={sourceLabel(conn, enabled)} platform={conn.platform} offline={conn.status.phase !== "online"} className={className} />;
}

/** 某台设备读取失败时单独提示，不影响其余设备的内容 */
export function SourceErrors({ sources, onRetry }: { sources: readonly ResourceSource<unknown>[]; onRetry: (conn: DeviceConn) => void }) {
  return <>{sources.filter((s) => s.error).map(({ conn, error }) => (
    <div key={conn.key} role="alert" className="flex items-center gap-2 px-3 py-2 text-2xs text-danger">
      <span className="min-w-0 flex-1">
        <SourceBadge conn={conn} className="max-w-full" />
        <span className="block break-words">{error}</span>
      </span>
      <button type="button" className="btn-outline shrink-0" onClick={() => onRetry(conn)}>重试</button>
    </div>
  ))}</>;
}

/** 汇总列表没有条目时的占位；读取失败由 SourceErrors 说明 */
export function SourceEmpty({ sources, icon, title, children }: { sources: readonly ResourceSource<unknown>[]; icon: ReactNode; title: string; children?: ReactNode }) {
  switch (emptyState(sources)) {
    case "loading": return <div className="flex justify-center p-6 text-muted"><Spinner /></div>;
    case "offline": return <Empty icon={<Network className="h-6 w-6" />} title="设备未连接" />;
    case "error": return null;
    default: return <Empty icon={icon} title={title}>{children}</Empty>;
  }
}

/** 不能新建时说明原因；还在连接时先等结果 */
export function NoWriteTarget({ conns, label, outdated, waiting, onBack }: {
  conns: readonly DeviceConn[]; label: string; outdated?: (conn: DeviceConn) => boolean; waiting?: boolean; onBack?: () => void;
}) {
  const online = conns.filter((c) => c.status.phase === "online");
  if (waiting || (!online.length && conns.some((c) => c.status.phase === "connecting"))) return <div className="flex h-full items-center justify-center text-muted"><Spinner /></div>;
  return <Empty icon={<Network className="h-6 w-6" />}
    title={!online.length ? "设备未连接" : outdated && online.every(outdated) ? `更新此设备后可新建${label}` : `只读访问，不能新建${label}`}>
    {onBack && <button type="button" className="btn-outline mt-1" onClick={onBack}>返回</button>}
  </Empty>;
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
  // 名字以数字结尾（如「客户 r001」）显示末两位，区分同前缀的客户；否则取首字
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

/** 多选下拉：按钮显示已选项，键盘与读屏可操作；关闭时一次性提交。extra 是不在选项里的旧值，可取消勾选 */
export function MultiSelect({ value, options, onChange, label, disabled, className, children }: {
  value: string[]; options: string[]; onChange: (v: string[]) => void; label: string; disabled?: boolean; className?: string; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const toggle = (o: string) => setDraft((d) => (d.includes(o) ? d.filter((x) => x !== o) : [...d, o]));
  const close = () => {
    setOpen(false);
    if (JSON.stringify(draft) !== JSON.stringify(value)) onChange(draft);
  };
  const all = [...options, ...value.filter((v) => !options.includes(v))];
  return <div className="relative min-w-0">
    <button type="button" disabled={disabled} aria-haspopup="menu" aria-expanded={open}
      aria-label={`${label}：${value.join("、") || "未填写"}`}
      className={className ?? "input flex items-center gap-2 text-left disabled:opacity-60"}
      onClick={() => { if (open) close(); else { setDraft(value); setOpen(true); } }}>
      <span className="min-w-0 flex-1">{children ?? <span className={cx("block truncate", !value.length && "text-faint")}>{value.join("、") || "未填写"}</span>}</span>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
    </button>
    <Popover open={open} onClose={close} className="left-0 top-full mt-1 max-h-64 w-full min-w-44 overflow-y-auto">
      {all.map((o) => {
        const on = draft.includes(o);
        return <button key={o} type="button" role="menuitemcheckbox" data-keep-open aria-checked={on} tabIndex={-1} className="popover-action" onClick={() => toggle(o)}>
          <span className={cx("tick shrink-0", on && "tick-on")} aria-hidden>{on && <Check className="h-3 w-3" strokeWidth={3} />}</span>
          <span className="min-w-0 flex-1 break-words">{o}</span>
        </button>;
      })}
    </Popover>
  </div>;
}

/** 按字段类型渲染的表单控件（新建客户、字段默认值）。外层负责可见标签 */
export function FieldInput({ spec, value, onChange, autoFocus, disabled, invalid }: {
  spec: Pick<FieldSpec, "name" | "label" | "type" | "options">;
  value: unknown; onChange: (v: unknown) => void; autoFocus?: boolean; disabled?: boolean; invalid?: boolean;
}) {
  const kind = fieldKind(spec);
  const list = Array.isArray(value) ? value.map(String) : [];
  const common = { "aria-label": spec.label, "aria-invalid": invalid || undefined, disabled, "data-autofocus": autoFocus || undefined };
  if (kind === "multi") return <MultiSelect label={spec.label} value={list} options={spec.options ?? []} onChange={onChange} disabled={disabled} />;
  if (kind === "tags") return <TagInput label={spec.label} value={list} onChange={onChange} disabled={disabled} />;
  if (kind === "enum" || kind === "bool") {
    const options: [string, string][] = kind === "bool" ? [["true", "是"], ["false", "否"]] : (spec.options ?? []).map((o) => [o, o]);
    return <select {...common} className="input" value={value === null || value === undefined ? "" : String(value)}
      onChange={(e) => onChange(e.target.value === "" ? null : kind === "bool" ? e.target.value === "true" : e.target.value)}>
      <option value="">未填写</option>
      {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>;
  }
  if (kind === "date") return <input {...common} type="date" className="input" value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value || null)} />;
  if (kind === "int" || kind === "number") return <NumberText {...common} kind={kind} value={value} onChange={onChange} />;
  return <input {...common} type="text" className="input" inputMode={spec.name === "phone" ? "tel" : undefined}
    value={value === null || value === undefined ? "" : String(value)} onChange={(e) => onChange(e.target.value)} />;
}
/** 数字框保留正在输入的原文（如「1.」），同时回报解析后的值 */
function NumberText({ kind, value, onChange, ...rest }: { kind: "int" | "number"; value: unknown; onChange: (v: unknown) => void; disabled?: boolean }) {
  const [text, setText] = useState(() => (value === null || value === undefined ? "" : String(value)));
  useEffect(() => {
    setText((t) => (Object.is(parseFieldText({ type: kind }, t), value ?? null) ? t : value === null || value === undefined ? "" : String(value)));
  }, [kind, value]);
  return <input {...rest} type="text" inputMode={kind === "int" ? "numeric" : "decimal"} className="input" value={text}
    onChange={(e) => { setText(e.target.value); onChange(parseFieldText({ type: kind }, e.target.value)); }} />;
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
        // data-keep-open：点击后菜单不关闭，焦点留在原处
        if ((event.target as Element).closest('[role^="menuitem"]:not([data-keep-open])')) trigger.current?.focus({ preventScroll: true });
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
