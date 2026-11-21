// 共享的小组件与工具函数
import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { Loader2, X } from "lucide-react";
import { absUrl, channelLabel } from "./core";

export const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(" ");

// hash 路由跳转：#/page/id
export const href = (page: string, id?: string) => `#/${page}${id ? `/${encodeURIComponent(id)}` : ""}`;

export function go(page: string, id?: string) {
  const hash = href(page, id);
  if (location.hash !== hash) location.hash = hash;
}

export { channelLabel, clock, dayLabel, errText, fmtSize, relTime } from "./core";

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

export const Avatar = memo(function Avatar({ name, size = 36, image }: { name: string; size?: number; image?: string }) {
  const [failed, setFailed] = useState<string>();
  const isImage = image && /^(https?:\/\/|\/(?!\/))/i.test(image);
  const initial = Array.from((name || "?").trim())[0]?.toUpperCase() || "?";
  const mark = image && !isImage ? Array.from(image).slice(0, 2).join("") : initial;
  return (
    <span aria-hidden className="flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-hover font-medium text-muted"
      style={{ width: size, height: size, fontSize: size * 0.4 }}>
      {isImage && failed !== image
        ? <img src={absUrl(image)} alt="" width={size} height={size} className="h-full w-full object-cover" onError={() => setFailed(image)} />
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

marked.setOptions({ gfm: true, breaks: true });
// 套壳 WebView（Tauri 等）里新标签页不可用，链接留在当前窗口打开；Electron 由主进程把新窗口转交系统浏览器
export const embedded = typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    const href = node.getAttribute("href") || "";
    if (href.startsWith("/api/")) node.setAttribute("href", absUrl(href));
    if (!embedded) node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
  if (node.tagName === "IMG") {
    const src = node.getAttribute("src") || "";
    if (src.startsWith("/api/")) node.setAttribute("src", absUrl(src));
  }
});
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text || "", { async: false }) as string), [text]);
  return <div className={cx("md", className)} dangerouslySetInnerHTML={{ __html: html }} />;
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
}: {
  value: string[];
  onChange: (v: string[]) => void;
  disabled?: boolean;
  label: string;
  placeholder?: string;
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
        "flex min-h-8 flex-wrap items-center gap-1 rounded-md border border-line bg-panel px-1.5 py-1",
        "focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/15",
        disabled && "opacity-60",
      )}
    >
      {value.map((t) => (
        <span key={t} className="inline-flex h-5 items-center gap-0.5 rounded bg-hover pl-1.5 pr-0.5 text-2xs text-fg">
          {t}
          {!disabled && (
            <button
              type="button"
              aria-label={`移除 ${t}`}
              className="rounded p-0.5 text-faint hover:text-fg"
              onClick={() => onChange(value.filter((x) => x !== t))}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </span>
      ))}
      {!disabled && (
        <input
          aria-label={label}
          className="h-5 min-w-16 flex-1 bg-transparent px-1 text-[13px] outline-none placeholder:text-faint"
          value={draft}
          placeholder={value.length ? "" : placeholder}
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
  children,
  width = 420,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  width?: number;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const titleId = useId();
  close.current = onClose;
  useEffect(() => {
    if (!open || !dialog.current) return;
    const panel = dialog.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () => [...panel.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex="0"]',
    )].filter((el) => el.getClientRects().length > 0);
    if (!panel.contains(previous)) (focusable()[0] ?? panel).focus();
    const handleKey = (event: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== panel) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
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
    <div className="dialog-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
        className="anim-in flex max-h-full w-full flex-col rounded-xl border border-line bg-panel shadow-pop"
        style={{ maxWidth: width }}>
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-2">
          <h2 id={titleId} className="break-words text-[15px] font-semibold">{title}</h2>
          <button type="button" className="icon-btn shrink-0" onClick={onClose} aria-label="关闭"><X className="h-4 w-4" /></button>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain p-4">{children}</div>
      </div>
    </div>, document.body,
  );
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
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const container = ref.current?.parentElement;
    const trigger = document.activeElement;
    const down = (e: PointerEvent) => { if (!container?.contains(e.target as Node)) close.current(); };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      close.current();
      if (trigger instanceof HTMLElement) trigger.focus();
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
    <div ref={ref} className={cx("anim-in absolute z-40 rounded-lg border border-line bg-panel p-1 shadow-pop", className)}>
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
    <div className="pointer-events-none fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-[60] flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 flex-col items-center gap-2" aria-live="polite">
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
