// 共享业务适配组件（基于 shadcn/ui 原语）与工具函数
import { lazy, memo, Suspense, useEffect, useState, type ReactNode } from "react";
import { Loader2, X } from "lucide-react";
import { absUrl, channelLabel } from "./core";
import { cn } from "@/lib/utils";
import { Avatar as UiAvatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch as UiSwitch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const LazyMarkdown = lazy(() => import("@/components/MarkdownView"));

export { cn as cx };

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

// ---------------------------------------------------------------- Tooltip 包装

export function Tip({ label, children, side = "top" }: { label: string; children: ReactNode; side?: "top" | "bottom" | "left" | "right" }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  );
}

// ---------------------------------------------------------------- 头像、徽章

export const Avatar = memo(function Avatar({
  name,
  size = 40,
  image,
  className,
}: {
  name: string;
  size?: number;
  image?: string;
  className?: string;
}) {
  const isImage = !!(image && /^(https?:\/\/|\/(?!\/))/i.test(image));
  const initial = Array.from((name || "?").trim())[0]?.toUpperCase() || "?";
  const mark = image && !isImage ? Array.from(image).slice(0, 2).join("") : initial;
  return (
    <UiAvatar
      aria-hidden
      className={cn("border border-border/60", className)}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}
    >
      {isImage && <AvatarImage src={absUrl(image!)} alt={name} />}
      <AvatarFallback>{mark}</AvatarFallback>
    </UiAvatar>
  );
});

export function StageBadge({ stage, className }: { stage?: string; className?: string }) {
  if (!stage) return null;
  return (
    <Badge
      variant={stage === "已入职" ? "success" : "secondary"}
      className={cn("px-2 py-0.5 text-[12px]", className)}
    >
      {stage}
    </Badge>
  );
}

export function ChannelTag({ channel }: { channel?: string }) {
  if (!channel) return null;
  return (
    <span className="inline-flex shrink-0 items-center whitespace-nowrap text-[13px] text-muted-foreground">
      {channelLabel(channel)}
    </span>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn("animate-spin", className ?? "size-4")} aria-label="加载中" />;
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex h-full min-h-44 flex-col items-center justify-center gap-2.5 p-8 text-center text-muted-foreground">
      {icon && <div className="text-faint">{icon}</div>}
      <div className="text-[14px] font-medium text-foreground">{title}</div>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- Markdown（按需分包，不占用首屏 JS）

export const embedded = typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);

export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <Suspense fallback={<div className={cn("md whitespace-pre-wrap text-muted-foreground", className)}>{text}</div>}>
      <LazyMarkdown text={text} className={className} />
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
    <UiSwitch
      checked={checked}
      onCheckedChange={onChange}
      disabled={disabled}
      aria-label={label}
    />
  );
}

export function TagInput({
  value,
  onChange,
  disabled,
  label,
  placeholder = "添加标签…",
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
      className={cn(
        "flex min-h-8 flex-wrap items-center gap-1 rounded-lg border border-input bg-background px-2 py-1 transition-colors",
        "focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/20",
        disabled && "opacity-60",
      )}
    >
      {value.map((t) => (
        <Badge key={t} variant="secondary" className="h-6 gap-1 py-0 pl-2 pr-1 text-[12px] text-foreground">
          {t}
          {!disabled && (
            <button
              type="button"
              aria-label={`移除 ${t}`}
              className="rounded p-0.5 text-muted-foreground hover:bg-border/70 hover:text-foreground"
              onClick={() => onChange(value.filter((x) => x !== t))}
            >
              <X className="size-3" />
            </button>
          )}
        </Badge>
      ))}
      {!disabled && (
        <input
          aria-label={label}
          className="h-6 min-w-3 flex-1 bg-transparent px-1 text-[13px] text-foreground outline-none placeholder:text-faint"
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

// ---------------------------------------------------------------- 浮层（shadcn Dialog）

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  width = 460,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  width?: number;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent style={{ maxWidth: width }} className="p-0">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : (
            <DialogDescription className="sr-only">{title}</DialogDescription>
          )}
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto overscroll-contain p-5">{children}</div>
      </DialogContent>
    </Dialog>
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
    <div
      className="pointer-events-none fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-[60] flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 flex-col items-center gap-2"
      aria-live="polite"
    >
      {list.map((t) => (
        <div
          key={t.id}
          className={cn(
            "anim-in pointer-events-auto break-words rounded-xl px-4 py-2.5 text-[14px] font-medium shadow-pop",
            t.tone === "error"
              ? "border border-destructive/25 bg-destructive-soft text-destructive-text"
              : "bg-foreground text-background",
          )}
        >
          {t.text}
        </div>
      ))}
    </div>
  );
}
