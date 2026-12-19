// 共享的小组件与工具函数
import {
  Component,
  lazy,
  memo,
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { autoUpdate, computePosition, flip, hide, offset, shift, size, type Placement } from "@floating-ui/dom";
import { Check, ChevronDown, Laptop, Loader2, Monitor, Network, Server, X } from "lucide-react";
import {
  channelLabel,
  emptyState,
  fieldKind,
  formatHref,
  getConvState,
  normalizeDeviceKey,
  parseFieldText,
  setScope,
  sourceLabel,
  useClient,
  useConnections,
  useConvStore,
  useDeviceConn,
  useDeviceKey,
  useWorkspaceRevision,
  type DeviceConn,
  type DeviceKey,
  type DevicePlatform,
  type FieldSpec,
  type ResourceSource,
  type Scope,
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

type LeaveGuard = { discard(): void; versionOnly: boolean };
const leaveGuards = new Set<LeaveGuard>();
let pendingLeave: { action: () => void; onCancel?: () => void; versionOnly: boolean } | null = null;
const leaveSubs = new Set<() => void>();
function setPendingLeave(next: { action: () => void; onCancel?: () => void; versionOnly: boolean } | null) {
  pendingLeave = next;
  leaveSubs.forEach((f) => f());
}
export const hasUnsaved = (versionOnly = false) => [...leaveGuards].some(g => !versionOnly || g.versionOnly);
/** 没有未保存内容时立即执行，否则等用户确认放弃 */
export function guardLeave(action: () => void, onCancel?: () => void, versionOnly = false) {
  if (hasUnsaved(versionOnly)) setPendingLeave({ action, onCancel, versionOnly });
  else action();
}
/** dirty 期间登记；用户确认放弃时调用 discard，调用方须清掉草稿。返回的函数用于保存成功后、跳转前立即解除 */
export function useLeaveGuard(dirty: boolean, discard: () => void, versionOnly = false): () => void {
  const latest = useRef(discard);
  const active = useRef<LeaveGuard>();
  latest.current = discard;
  useEffect(() => {
    if (!dirty) return;
    const guard = { versionOnly, discard: () => latest.current() };
    active.current = guard;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    leaveGuards.add(guard);
    window.addEventListener("beforeunload", warn);
    return () => {
      leaveGuards.delete(guard);
      window.removeEventListener("beforeunload", warn);
    };
  }, [dirty, versionOnly]);
  return () => { if (active.current) leaveGuards.delete(active.current); };
}
export function LeaveDialog() {
  const pending = useSyncExternalStore(
    (f) => { leaveSubs.add(f); return () => void leaveSubs.delete(f); },
    () => pendingLeave,
  );
  const cancel = () => {
    const onCancel = pending?.onCancel;
    setPendingLeave(null);
    onCancel?.();
  };
  const leave = () => {
    const action = pending?.action;
    const guards = [...leaveGuards].filter(g => !pending?.versionOnly || g.versionOnly);
    guards.forEach(g => leaveGuards.delete(g));
    setPendingLeave(null);
    guards.forEach((g) => g.discard());
    action?.();
  };
  return <Modal open={!!pending} onClose={cancel} title="放弃未保存的修改？">
    <div className="flex justify-end gap-2">
      <button type="button" className="btn-ghost" data-autofocus onClick={cancel}>继续编辑</button>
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

/** 条目所属的工作区或设备；只有一台在线设备时不显示 */
export function SourceBadge({ conn, className }: { conn?: DeviceConn | null; className?: string }) {
  useWorkspaceRevision();
  const online = useConnections().filter((c) => c.enabled && c.status.phase === "online");
  if (!conn || online.length <= 1) return null;
  return <DeviceBadge name={sourceLabel(conn, online)} platform={conn.platform} offline={conn.status.phase !== "online"} className={className} />;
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

/** 作用域页面统一设备选择器：仅列出已连接在线设备，且仅多台在线（或当前位于断开设备需切走）时出现；allowAll 时默认跟随全局「全部设备」范围 */
export function DeviceScopeSelect({
  page,
  device,
  onChange,
  onScopeChange,
  allowAll = false,
  operateOnly,
  className,
}: {
  page: string;
  device?: DeviceKey;
  onChange?: (next: DeviceKey) => void;
  onScopeChange?: (next: Scope) => void;
  allowAll?: boolean;
  operateOnly?: boolean;
  className?: string;
}) {
  const ctxDevice = useDeviceKey();
  const globalScope = useConvStore((s) => s.scope);
  const current: Scope = allowAll && device === undefined
    ? globalScope
    : normalizeDeviceKey(device ?? ctxDevice);
  const connections = useConnections();
  const online = connections.filter((c) => c.enabled && c.status.phase === "online");
  const isAll = allowAll && current === "all";
  const activeConn = isAll
    ? undefined
    : online.find((c) => c.key === current) ?? connections.find((c) => c.enabled && c.key === current);
  const activeOnline = isAll ? online.length > 0 : !!activeConn && activeConn.status.phase === "online";
  if (online.length === 0 || (online.length <= 1 && (activeOnline || current === "local" || current === "all"))) return null;
  const ROUTE_TEXT: Record<string, string> = { loopback: "本机", lan: "局域网", tailscale: "Tailscale", ssh: "SSH", connect: "云中继", direct: "直连" };
  const deviceOptions: SelectOption[] = online.map((c) => {
    const readOnly = !c.scopes.includes("operate");
    const suffix = readOnly ? "只读" : "";
    const disabled = c.key !== current && !!operateOnly && !c.canOperate;
    const label = `${c.name}${c.isLocal ? "（本机）" : ""}${suffix ? ` · ${suffix}` : ""}`;
    const route = c.isLocal ? "本机" : c.status.routeKind ? ROUTE_TEXT[c.status.routeKind] : undefined;
    return {
      value: c.key,
      label,
      disabled,
      content: (
        <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <DeviceIcon platform={c.platform} className="h-3.5 w-3.5 text-muted" />
            <span className="truncate">{label}</span>
          </span>
          {route && (
            <span className="shrink-0 rounded-full border border-ok/50 bg-panel px-1.5 py-px text-[10px] leading-3.5 text-muted">
              {route}
            </span>
          )}
        </span>
      ),
    };
  });
  const options: SelectOption[] = allowAll && online.length > 1
    ? [
        {
          value: "all",
          label: "全部设备",
          content: (
            <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5">
                <Network className="h-3.5 w-3.5 text-muted" />
                <span className="truncate">全部设备</span>
              </span>
              <span className="shrink-0 rounded-full border border-line bg-sunken px-1.5 py-px text-[10px] leading-3.5 tabular-nums text-muted">
                {online.length} 台在线
              </span>
            </span>
          ),
        },
        ...deviceOptions,
      ]
    : deviceOptions;
  const activeLabel = isAll
    ? "全部设备"
    : resolveSelectOption(options, current)?.label ?? (activeConn ? `${activeConn.name} · 未连接` : "选择在线设备");
  return (
    <Select
      variant="compact"
      placement="bottom-end"
      matchWidth={false}
      menuClassName="min-w-52"
      title={allowAll ? "筛选显示设备" : "当前管理设备"}
      aria-label="选择设备"
      wrapperClassName={cx("max-w-[220px]", className)}
      className="h-7 w-full rounded-md border-line px-2 text-2xs"
      value={current}
      options={options}
      onChange={(next) => {
        if (allowAll) {
          const nextScope = next as Scope;
          if (onScopeChange) {
            onScopeChange(nextScope);
          } else {
            setScope(nextScope);
            go(page, undefined, nextScope === "all" ? undefined : nextScope);
          }
          return;
        }
        if (onChange) onChange(next as DeviceKey);
        else go(page, undefined, next as DeviceKey);
      }}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {isAll ? (
          <Network className="h-3.5 w-3.5 shrink-0 text-muted" />
        ) : (
          <DeviceIcon platform={activeConn?.platform} className="h-3.5 w-3.5 text-muted" />
        )}
        <span className="truncate">{activeLabel}</span>
      </span>
    </Select>
  );
}

/** 创建弹窗 / 表单内的目标服务端选择器：多台可写服务端时可自由切换，单台时只读标明所属服务端 */
export function ServerTargetField({
  targets,
  value,
  onChange,
  disabled,
  label = "创建到服务端",
}: {
  targets: readonly DeviceConn[];
  value: DeviceKey;
  onChange: (next: DeviceKey) => void;
  disabled?: boolean;
  label?: string;
}) {
  if (!targets.length) return null;
  const active = targets.find((c) => c.key === value) ?? targets[0];
  if (targets.length === 1) {
    return (
      <div className="flex items-center gap-2 text-2xs text-muted">
        <span>{label}</span>
        <DeviceBadge name={active.name} platform={active.platform} />
      </div>
    );
  }
  const options: SelectOption[] = targets.map((c) => {
    const text = `${c.name}${c.isLocal ? "（本机）" : ""}`;
    return {
      value: c.key,
      label: text,
      content: (
        <span className="flex min-w-0 items-center gap-1.5">
          <DeviceIcon platform={c.platform} className="h-3.5 w-3.5 shrink-0 text-muted" />
          <span className="truncate">{text}</span>
        </span>
      ),
    };
  });
  return (
    <div className="block min-w-0">
      <span className="mb-1.5 flex items-baseline gap-1.5 text-[13px]">
        <span className="font-medium text-muted">{label}<span className="text-danger"> *</span></span>
      </span>
      <Select
        name="target_device"
        aria-label={label}
        disabled={disabled}
        value={active.key}
        options={options}
        onChange={(next) => onChange(next as DeviceKey)}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <DeviceIcon platform={active.platform} className="h-3.5 w-3.5 shrink-0 text-muted" />
          <span className="truncate">{`${active.name}${active.isLocal ? "（本机）" : ""}`}</span>
        </span>
      </Select>
    </div>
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
/** untrusted：模型生成等不可信内容，不渲染图片、音视频和内联样式，打开页面时不会自动请求任何外部地址 */
export const Markdown = memo(function Markdown({ text, className, device, untrusted }: { text: string; className?: string; device?: DeviceKey; untrusted?: boolean }) {
  return (
    <Suspense fallback={<div className={cx("md whitespace-pre-wrap text-muted", className)}>{text}</div>}>
      <LazyMarkdown text={text} className={className} device={device} untrusted={untrusted} />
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

// ---------------------------------------------------------------- 自定义下拉选框

export interface SelectOption {
  value: string;
  label: string;
  /** 可选自定义菜单项内容（如徽章、头像、颜色圆点）；未提供时渲染 label */
  content?: ReactNode;
  /** 分组标题（连续同组自动归组展示） */
  group?: string;
  disabled?: boolean;
  /** 弱化展示（如「未填写」「不指定」「不使用」） */
  muted?: boolean;
}

export interface SelectGroupBucket {
  label?: string;
  items: { option: SelectOption; index: number }[];
}

export function resolveSelectOption(options: readonly SelectOption[], value: string): SelectOption | undefined {
  return options.find((o) => o.value === value);
}

/** 仅当值存在于有效选项中时向原生表单代理透传，防止必填下拉对已移除旧值误通过 checkValidity */
export function resolveSelectFormValue(options: readonly SelectOption[], value: string): string {
  return resolveSelectOption(options, value) !== undefined ? value : "";
}

/** 将多选弹窗期间用户实际增删的差分应用到最新值，避免外部刷新（如 SSE）被未修改的旧快照覆盖 */
export function applyMultiSelectEdits(base: readonly string[], edits: ReadonlyMap<string, boolean>): string[] {
  if (!edits.size) return [...base];
  const next = base.filter((v) => edits.get(v) !== false);
  for (const [opt, checked] of edits) {
    if (checked && !next.includes(opt)) next.push(opt);
  }
  return next;
}

/** 按原有顺序归组，连续同组归入同一区块，保持全局索引不变 */
export function groupSelectOptions(options: readonly SelectOption[]): SelectGroupBucket[] {
  const groups: SelectGroupBucket[] = [];
  options.forEach((option, index) => {
    const last = groups[groups.length - 1];
    if (last && last.label === option.group) last.items.push({ option, index });
    else groups.push({ label: option.group, items: [{ option, index }] });
  });
  return groups;
}

/** 键盘移动高亮索引：跳过 disabled 项，无可用项时返回 -1 */
export function stepSelectIndex(
  options: readonly Pick<SelectOption, "disabled">[],
  current: number,
  action: "next" | "prev" | "first" | "last",
): number {
  const enabled = (i: number) => i >= 0 && i < options.length && !options[i].disabled;
  if (action === "first") {
    for (let i = 0; i < options.length; i++) if (enabled(i)) return i;
    return -1;
  }
  if (action === "last") {
    for (let i = options.length - 1; i >= 0; i--) if (enabled(i)) return i;
    return -1;
  }
  if (action === "next") {
    const start = current < 0 ? 0 : current + 1;
    for (let i = start; i < options.length; i++) if (enabled(i)) return i;
    return enabled(current) ? current : stepSelectIndex(options, -1, "first");
  }
  const start = current < 0 ? options.length - 1 : current - 1;
  for (let i = start; i >= 0; i--) if (enabled(i)) return i;
  return enabled(current) ? current : stepSelectIndex(options, -1, "last");
}

/** 字符前缀搜索：单字符重复时循环匹配，多字符从当前项起匹配，跳过 disabled 项 */
export function findTypeaheadIndex(
  options: readonly Pick<SelectOption, "label" | "disabled">[],
  query: string,
  current: number,
): number {
  const q = query.trim().toLowerCase();
  if (!q || !options.length) return -1;
  const allSame = q.length > 1 && [...q].every((ch) => ch === q[0]);
  const needle = allSame ? q[0] : q;
  const start = allSame || q.length === 1 ? (current + 1 + options.length) % options.length : Math.max(0, current);
  for (let step = 0; step < options.length; step++) {
    const i = (start + step) % options.length;
    const opt = options[i];
    if (!opt.disabled && opt.label.trim().toLowerCase().startsWith(needle)) return i;
  }
  return -1;
}

/** Portal 浮层定位：用 @floating-ui/dom 自动贴合触发器、翻转防遮挡、滚出视口自动关闭与限高滚动 */
function useFloatingPanel(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  menuRef: RefObject<HTMLDivElement | null>,
  {
    placement = "bottom-start",
    matchWidth = true,
    offsetPx = 4,
    onPositioned,
    onHide,
  }: {
    placement?: Placement;
    matchWidth?: boolean;
    offsetPx?: number;
    onPositioned?: () => void;
    onHide?: () => void;
  } = {},
) {
  const onPositionedRef = useRef(onPositioned);
  const onHideRef = useRef(onHide);
  onPositionedRef.current = onPositioned;
  onHideRef.current = onHide;

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!open || !trigger || !menu) return;
    let cancelled = false;
    let didNotifyPositioned = false;
    menu.style.visibility = "hidden";
    const update = () => {
      void computePosition(trigger, menu, {
        strategy: "fixed",
        placement,
        middleware: [
          offset(offsetPx),
          flip({ padding: 8 }),
          shift({ padding: 8 }),
          size({
            padding: 8,
            apply({ rects, availableHeight, elements }) {
              Object.assign(elements.floating.style, {
                minWidth: matchWidth ? `${Math.round(rects.reference.width)}px` : "",
                maxHeight: `${Math.min(288, Math.max(96, Math.floor(availableHeight)))}px`,
              });
            },
          }),
          hide(),
        ],
      }).then(({ x, y, middlewareData }) => {
        if (cancelled) return;
        if (middlewareData.hide?.referenceHidden) {
          menu.style.visibility = "hidden";
          onHideRef.current?.();
          return;
        }
        menu.style.left = `${Math.round(x)}px`;
        menu.style.top = `${Math.round(y)}px`;
        menu.style.visibility = "visible";
        if (!didNotifyPositioned) {
          didNotifyPositioned = true;
          onPositionedRef.current?.();
        }
      });
    };
    const stop = autoUpdate(trigger, menu, update);
    return () => {
      cancelled = true;
      stop();
    };
  }, [open, triggerRef, menuRef, placement, matchWidth, offsetPx]);
}

/** 监听自身 disabled 与祖先 <fieldset disabled> 的动态切换，触发器不可用时立即关闭浮层 */
function useCloseWhenTriggerDisabled(
  open: boolean,
  disabled: boolean | undefined,
  triggerRef: RefObject<HTMLElement | null>,
  onDisabled: () => void,
) {
  const onDisabledRef = useRef(onDisabled);
  onDisabledRef.current = onDisabled;
  useEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const check = () => {
      if (disabled || trigger?.matches(":disabled")) onDisabledRef.current();
    };
    check();
    if (!trigger || typeof MutationObserver === "undefined") return;
    const fieldsets: HTMLFieldSetElement[] = [];
    for (let el = trigger.parentElement; el; el = el.parentElement) {
      if (el instanceof HTMLFieldSetElement) fieldsets.push(el);
    }
    if (!fieldsets.length) return;
    const observer = new MutationObserver(check);
    for (const fs of fieldsets) observer.observe(fs, { attributes: true, attributeFilter: ["disabled"] });
    return () => observer.disconnect();
  }, [open, disabled, triggerRef]);
}

export interface SelectProps {
  value: string;
  onChange: (value: string) => void;
  options: readonly SelectOption[];
  placeholder?: string;
  emptyText?: string;
  children?: ReactNode;
  variant?: "input" | "inline" | "compact" | "custom";
  chevron?: boolean | "hover";
  placement?: Placement;
  menuClassName?: string;
  matchWidth?: boolean;
  className?: string;
  wrapperClassName?: string;
  name?: string;
  required?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  autoFocus?: boolean;
  title?: string;
  "aria-label"?: string;
}

/** 统一自定义单选下拉：Portal + Floating UI 防裁切、glass-pop 风格、完整键盘与表单兼容 */
export function Select({
  value,
  onChange,
  options,
  placeholder,
  emptyText = "暂无选项",
  children,
  variant = "input",
  chevron = variant !== "custom",
  placement = "bottom-start",
  menuClassName,
  matchWidth = variant !== "custom",
  className,
  wrapperClassName,
  name,
  required,
  disabled,
  invalid,
  autoFocus,
  title,
  "aria-label": ariaLabel,
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const scrollToActiveRef = useRef(false);
  const typeaheadRef = useRef<{ query: string; timer: ReturnType<typeof setTimeout> | null }>({ query: "", timer: null });
  const baseId = useId();
  const listboxId = `${baseId}-list`;

  const selectedOption = useMemo(() => resolveSelectOption(options, value), [options, value]);
  const groups = useMemo(() => groupSelectOptions(options), [options]);
  const isTriggerDisabled = () => !!disabled || !!triggerRef.current?.matches(":disabled");

  const scrollActiveIntoView = (idx: number) => {
    if (idx < 0) return;
    menuRef.current?.querySelector<HTMLElement>(`[data-opt-idx="${idx}"]`)?.scrollIntoView({ block: "nearest" });
  };

  useFloatingPanel(open, triggerRef, menuRef, {
    placement,
    matchWidth,
    onPositioned: () => {
      if (scrollToActiveRef.current) {
        scrollToActiveRef.current = false;
        scrollActiveIntoView(activeIndex);
      }
    },
    onHide: () => setOpen(false),
  });

  useEffect(() => () => {
    if (typeaheadRef.current.timer) clearTimeout(typeaheadRef.current.timer);
  }, []);

  useCloseWhenTriggerDisabled(open, disabled, triggerRef, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    if (activeIndex >= options.length || (activeIndex >= 0 && options[activeIndex]?.disabled)) {
      const sel = options.findIndex((o) => o.value === value && !o.disabled);
      setActiveIndex(sel >= 0 ? sel : stepSelectIndex(options, -1, "first"));
    }
  }, [open, options, activeIndex, value]);

  useEffect(() => {
    if (!open || activeIndex < 0 || !scrollToActiveRef.current) return;
    if (menuRef.current?.style.visibility === "hidden") return;
    scrollToActiveRef.current = false;
    scrollActiveIntoView(activeIndex);
  }, [open, activeIndex]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      const labelEl = triggerRef.current?.closest("label");
      if (labelEl?.contains(target) && !(target instanceof Element && target.closest("button, a, input, textarea"))) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [open]);

  const openMenu = (fallback: "first" | "last" = "first") => {
    if (isTriggerDisabled()) return;
    triggerRef.current?.focus({ preventScroll: true });
    const sel = options.findIndex((o) => o.value === value && !o.disabled);
    scrollToActiveRef.current = true;
    setActiveIndex(sel >= 0 ? sel : stepSelectIndex(options, -1, fallback));
    setOpen(true);
  };

  const commit = (idx: number) => {
    if (isTriggerDisabled()) {
      setOpen(false);
      return;
    }
    const opt = options[idx];
    if (!opt || opt.disabled) return;
    setOpen(false);
    if (opt.value !== value) onChange(opt.value);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const pushTypeahead = (ch: string, currentIdx: number) => {
    if (typeaheadRef.current.timer) clearTimeout(typeaheadRef.current.timer);
    const nextQuery = typeaheadRef.current.query + ch;
    typeaheadRef.current.query = nextQuery;
    typeaheadRef.current.timer = setTimeout(() => {
      typeaheadRef.current.query = "";
      typeaheadRef.current.timer = null;
    }, 600);
    const hit = findTypeaheadIndex(options, nextQuery, currentIdx);
    if (hit >= 0) {
      scrollToActiveRef.current = true;
      setActiveIndex(hit);
    }
    return hit;
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (isTriggerDisabled() || event.nativeEvent.isComposing) return;
    if (!open) {
      if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
        event.preventDefault();
        openMenu("first");
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        openMenu("last");
      } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        const sel = options.findIndex((o) => o.value === value && !o.disabled);
        const hit = pushTypeahead(event.key, sel);
        scrollToActiveRef.current = true;
        setActiveIndex(hit >= 0 ? hit : sel >= 0 ? sel : stepSelectIndex(options, -1, "first"));
        setOpen(true);
      }
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      scrollToActiveRef.current = true;
      setActiveIndex((i) => stepSelectIndex(options, i, "next"));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      scrollToActiveRef.current = true;
      setActiveIndex((i) => stepSelectIndex(options, i, "prev"));
    } else if (event.key === "Home" || event.key === "PageUp") {
      event.preventDefault();
      scrollToActiveRef.current = true;
      setActiveIndex(stepSelectIndex(options, -1, "first"));
    } else if (event.key === "End" || event.key === "PageDown") {
      event.preventDefault();
      scrollToActiveRef.current = true;
      setActiveIndex(stepSelectIndex(options, -1, "last"));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (activeIndex >= 0) commit(activeIndex);
      else setOpen(false);
    } else if (event.key === " ") {
      event.preventDefault();
      if (typeaheadRef.current.query) pushTypeahead(" ", activeIndex);
      else if (activeIndex >= 0) commit(activeIndex);
      else setOpen(false);
    } else if (event.key === "Tab") {
      setOpen(false);
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      pushTypeahead(event.key, activeIndex);
    }
  };

  const wrapperBase = variant === "input"
    ? "relative w-full min-w-0"
    : variant === "inline"
      ? "relative min-w-0"
      : variant === "compact"
        ? "relative inline-flex max-w-full min-w-0"
        : "relative inline-flex shrink-0";

  const triggerBase = variant === "input"
    ? "select-input"
    : variant === "compact"
      ? "select-compact"
      : variant === "inline"
        ? "select-inline"
        : "";

  const activeOptionId = open && activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined;
  const staleUnlisted = !selectedOption && value !== "";
  const formValue = resolveSelectFormValue(options, value);
  const displayLabel = selectedOption?.label ?? (staleUnlisted ? `${value}（已失效）` : placeholder ?? "");
  const isMutedDisplay = !selectedOption || !!selectedOption.muted;

  return (
    <div className={cx(wrapperBase, wrapperClassName)}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        aria-label={ariaLabel}
        aria-invalid={invalid || staleUnlisted || undefined}
        aria-required={required || undefined}
        data-autofocus={autoFocus || undefined}
        disabled={disabled}
        title={title}
        className={cx(triggerBase, className)}
        onClick={() => (open ? setOpen(false) : openMenu("first"))}
        onKeyDown={onTriggerKeyDown}
      >
        {children !== undefined ? (
          variant === "custom" ? children : <span className="flex min-w-0 flex-1 items-center">{children}</span>
        ) : (
          <span className={cx("min-w-0 flex-1 truncate", staleUnlisted ? "text-warn" : isMutedDisplay && "text-faint")}>{displayLabel}</span>
        )}
        {chevron !== false && (
          <ChevronDown
            className={cx(
              "h-3.5 w-3.5 shrink-0 text-faint transition-[transform,opacity,color] duration-150",
              open && "rotate-180 text-muted",
              chevron === "hover" && !open && "opacity-0 group-hover/cell:opacity-100 group-focus-visible/cell:opacity-100",
            )}
            aria-hidden
          />
        )}
      </button>
      {required ? (
        <input
          tabIndex={-1}
          aria-hidden="true"
          name={name}
          required
          disabled={disabled}
          value={formValue}
          onChange={() => {}}
          onFocus={() => triggerRef.current?.focus()}
          className="pointer-events-none absolute inset-x-0 bottom-0 h-px w-full opacity-0"
        />
      ) : name ? (
        <input type="hidden" name={name} value={formValue} disabled={disabled} />
      ) : null}
      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={menuRef}
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          className={cx("select-menu", menuClassName)}
          style={{ top: 0, left: 0, visibility: "hidden" }}
        >
          {options.length === 0 ? (
            <div className="px-2.5 py-2 text-center text-2xs text-faint">{emptyText}</div>
          ) : (
            groups.map((group, gi) => {
              const groupId = group.label ? `${baseId}-grp-${gi}` : undefined;
              const body = group.items.map(({ option, index }) => {
                const selected = option.value === value;
                const active = index === activeIndex;
                return (
                  <button
                    key={`${option.value}-${index}`}
                    id={`${baseId}-opt-${index}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    data-opt-idx={index}
                    data-active={active || undefined}
                    aria-selected={selected}
                    aria-disabled={option.disabled || undefined}
                    disabled={option.disabled}
                    className="select-option"
                    onMouseDown={(e) => e.preventDefault()}
                    onPointerMove={() => {
                      if (!option.disabled && activeIndex !== index) setActiveIndex(index);
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      commit(index);
                    }}
                  >
                    <span className={cx("min-w-0 flex-1 break-words", option.muted && !selected && "text-faint", option.muted && selected && "text-muted")}>
                      {option.content ?? option.label}
                    </span>
                    {selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />}
                  </button>
                );
              });
              if (!group.label) return <div key={`ungrouped-${gi}`}>{body}</div>;
              return (
                <div key={`grp-${group.label}-${gi}`} role="group" aria-labelledby={groupId} className={cx(gi > 0 && "mt-1 border-t border-line/70 pt-1")}>
                  <div id={groupId} className="select-group-label" role="presentation">{group.label}</div>
                  {body}
                </div>
              );
            })
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

/** 多选下拉：按钮显示已选项，键盘与读屏可操作；关闭时一次性按差分提交到最新值，不覆盖外部并发更新 */
export function MultiSelect({ value, options, onChange, label, disabled, className, children }: {
  value: string[]; options: string[]; onChange: (v: string[]) => void; label: string; disabled?: boolean; className?: string; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [edits, setEdits] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const openRef = useRef(open);
  const editsRef = useRef(edits);
  const valueRef = useRef(value);
  const onChangeRef = useRef(onChange);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  openRef.current = open;
  editsRef.current = edits;
  valueRef.current = value;
  onChangeRef.current = onChange;

  const isTriggerDisabled = () => !!disabled || !!triggerRef.current?.matches(":disabled");
  const effective = useMemo(() => applyMultiSelectEdits(value, edits), [value, edits]);

  const toggle = (o: string) => {
    if (isTriggerDisabled()) {
      const empty = new Map<string, boolean>();
      editsRef.current = empty;
      setEdits(empty);
      openRef.current = false;
      setOpen(false);
      return;
    }
    const baseHas = valueRef.current.includes(o);
    const curHas = applyMultiSelectEdits(valueRef.current, editsRef.current).includes(o);
    const nextHas = !curHas;
    const nextEdits = new Map(editsRef.current);
    if (nextHas === baseHas) nextEdits.delete(o);
    else nextEdits.set(o, nextHas);
    editsRef.current = nextEdits;
    setEdits(nextEdits);
  };
  const close = () => {
    if (!openRef.current) return;
    openRef.current = false;
    const pending = editsRef.current;
    const empty = new Map<string, boolean>();
    editsRef.current = empty;
    setEdits(empty);
    setOpen(false);
    if (!isTriggerDisabled() && pending.size > 0) {
      const next = applyMultiSelectEdits(valueRef.current, pending);
      if (JSON.stringify(next) !== JSON.stringify(valueRef.current)) onChangeRef.current(next);
    }
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  const focusMenu = () => {
    const panel = menuRef.current;
    if (!panel) return;
    const items = [...panel.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]:not(:disabled)')];
    if (pointerIntent) panel.focus({ preventScroll: true });
    else (items[0] ?? panel).focus({ preventScroll: true });
  };

  useFloatingPanel(open, triggerRef, menuRef, {
    placement: "bottom-start",
    matchWidth: true,
    onPositioned: focusMenu,
    onHide: () => closeRef.current(),
  });

  useCloseWhenTriggerDisabled(open, disabled, triggerRef, () => {
    const empty = new Map<string, boolean>();
    editsRef.current = empty;
    setEdits(empty);
    openRef.current = false;
    setOpen(false);
  });

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      const labelEl = triggerRef.current?.closest("label");
      if (labelEl?.contains(target) && !(target instanceof Element && target.closest("button, a, input, textarea"))) return;
      closeRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        triggerRef.current?.focus({ preventScroll: true });
        return;
      }
      const p = menuRef.current;
      const active = document.activeElement;
      const inMenu = !!p && p.contains(active);
      const onTrigger = active === triggerRef.current;
      if (event.key === "Tab" && (inMenu || onTrigger)) {
        if (inMenu) triggerRef.current?.focus({ preventScroll: true });
        closeRef.current();
        return;
      }
      if (!p || (!inMenu && !onTrigger)) return;
      const items = [...p.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]:not(:disabled)')];
      if (!items.length) return;
      const cur = inMenu ? items.indexOf(active as HTMLElement) : -1;
      const last = items.length - 1;
      const next = {
        ArrowDown: cur === last ? 0 : cur + 1,
        ArrowUp: cur <= 0 ? last : cur - 1,
        Home: 0,
        End: last,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      items[next]?.focus();
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [open]);

  const all = [
    ...options,
    ...value.filter((v) => !options.includes(v)),
    ...[...edits.keys()].filter((k) => !options.includes(k) && !value.includes(k)),
  ];
  return <div className="relative min-w-0">
    <button ref={triggerRef} type="button" disabled={disabled} aria-haspopup="menu" aria-expanded={open}
      aria-label={`${label}：${value.join("、") || "未填写"}`}
      className={className ?? "select-input"}
      onClick={() => {
        if (isTriggerDisabled()) return;
        if (open) close();
        else {
          const empty = new Map<string, boolean>();
          editsRef.current = empty;
          setEdits(empty);
          openRef.current = true;
          setOpen(true);
        }
      }}>
      <span className="min-w-0 flex-1">{children ?? <span className={cx("block truncate", !value.length && "text-faint")}>{value.join("、") || "未填写"}</span>}</span>
      <ChevronDown className={cx("h-3.5 w-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-180 text-muted")} aria-hidden />
    </button>
    {open && typeof document !== "undefined" && createPortal(
      <div ref={menuRef} role="menu" tabIndex={-1} className="select-menu min-w-44" style={{ top: 0, left: 0, visibility: "hidden" }}>
        {all.map((o) => {
          const on = effective.includes(o);
          return <button key={o} type="button" role="menuitemcheckbox" data-keep-open aria-checked={on} tabIndex={-1}
            className="select-option hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
            onClick={(e) => { e.stopPropagation(); toggle(o); }}>
            <span className={cx("tick shrink-0", on && "tick-on")} aria-hidden>{on && <Check className="h-3 w-3" strokeWidth={3} />}</span>
            <span className="min-w-0 flex-1 break-words">{o}</span>
          </button>;
        })}
      </div>,
      document.body,
    )}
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
    const current = value === null || value === undefined ? "" : String(value);
    const options: SelectOption[] = [
      { value: "", label: "未填写", muted: true },
      ...(kind === "bool"
        ? [{ value: "true", label: "是" }, { value: "false", label: "否" }]
        : (spec.options ?? []).map((o) => ({ value: o, label: o }))),
    ];
    if (current && !options.some((o) => o.value === current)) options.push({ value: current, label: current });
    return (
      <Select
        aria-label={spec.label}
        invalid={invalid}
        disabled={disabled}
        autoFocus={autoFocus}
        value={current}
        options={options}
        onChange={(next) => onChange(next === "" ? null : kind === "bool" ? next === "true" : next)}
      />
    );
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

/**
 * 无标题栏滚动页的顶部安全拖拽条：桌面无边框窗口里吸顶、可拖动窗口，并让正文避开 macOS 交通灯与 Windows 右上角窗口按钮；
 * 浏览器与 Linux 不显示、不占位。放在滚动容器的第一个子元素位置；overlap 为其后正文自带的上内边距（默认 page-content 的 28px），
 * 拖拽条与这段空白重叠，避免叠加出额外留白。
 */
export function TitlebarStrip({ overlap }: { overlap?: number }) {
  return <div className="titlebar-strip" aria-hidden style={overlap === undefined ? undefined : ({ "--titlebar-strip-overlap": `${overlap}px` } as CSSProperties)} />;
}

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
      'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]):not([tabindex="-1"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex="0"]',
    )].filter((el) => el.getClientRects().length > 0);
    const initial = panel.querySelector<HTMLElement>("[data-autofocus]");
    if (!panel.contains(previous)) (initial ?? focusable()[0] ?? panel).focus();
    const handleKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== panel) return;
      if (event.key === "Escape" && !event.defaultPrevented && !document.activeElement?.closest('[role="menu"], [role="listbox"]')) {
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
    <div className={fullScreen ? "chrome-overlay app-drag fixed inset-0 z-50 flex overscroll-contain bg-panel" : "dialog-overlay"}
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
/** 可选懒加载入口边界：自带静默 Suspense 与错误隔离，分块 404/401 失效时仅隐藏自身，不拖垮侧栏或设置页 */
export class Optional extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? null : <Suspense fallback={null}>{this.props.children}</Suspense>;
  }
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
