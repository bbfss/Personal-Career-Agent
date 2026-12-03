// 划词 / 选中悬浮批注、高亮渲染、选区识别与多格式 DPO 导出控件
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { autoUpdate, computePosition, flip, offset, shift, type VirtualElement } from "@floating-ui/dom";
import { Check, ChevronDown, Download, Plus, X } from "lucide-react";
import {
  ApiError,
  isMock,
  platform,
  useClient,
  useDeviceConn,
  type Annotation,
  type AnnotationEdit,
  type AnnotationSpanEdit,
  type DpoFormat,
  type DpoSourceFilter,
  type Message,
  type ToolFeedbackItem,
} from "../core";
import { cx, errText, Popover, Spinner } from "../ui";
import { toolLabel } from "../toolMeta";

// ---------------------------------------------------------------- CSS Custom Highlight API 适配

type HighlightCtor = new (...ranges: AbstractRange[]) => object;
type HighlightRegistry = { set(name: string, h: object): void; delete(name: string): boolean };

function highlightApi(): { Ctor: HighlightCtor; registry: HighlightRegistry } | null {
  const g = globalThis as unknown as { CSS?: { highlights?: HighlightRegistry }; Highlight?: HighlightCtor };
  if (g.CSS?.highlights && typeof g.Highlight === "function") {
    return { Ctor: g.Highlight, registry: g.CSS.highlights };
  }
  return null;
}

export const supportsHighlightApi = () => highlightApi() !== null;

function bubbleEl(root: HTMLElement | null, mid: number, anyRole = false): HTMLElement | null {
  return root?.querySelector<HTMLElement>(anyRole ? `[data-mid="${mid}"]` : `[data-mid="${mid}"][data-role="agent"]`) ?? null;
}

function firstTextNode(el: HTMLElement | null): Text | null {
  if (!el) return null;
  if (el.firstChild?.nodeType === Node.TEXT_NODE) return el.firstChild as Text;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  return walker.nextNode() as Text | null;
}

function makeTextRange(root: HTMLElement | null, mid: number, start: number, end: number): Range | null {
  const node = firstTextNode(bubbleEl(root, mid));
  if (!node) return null;
  const len = node.data.length;
  const s = Math.max(0, Math.min(start, len));
  const e = Math.max(s, Math.min(end, len));
  if (e <= s) return null;
  try {
    const r = document.createRange();
    r.setStart(node, s);
    r.setEnd(node, e);
    return r;
  } catch {
    return null;
  }
}

export function clearHighlights() {
  const hl = highlightApi();
  if (!hl) return;
  hl.registry.delete("annot");
  hl.registry.delete("annot-active");
}

export function paintHighlights(
  root: HTMLElement | null,
  annotations: Annotation[],
  active: { mid: number; start: number; end: number } | null = null,
): boolean {
  const hl = highlightApi();
  if (!hl) return false;
  const savedRanges: Range[] = [];
  if (root) {
    for (const ann of annotations) {
      for (const edit of ann.edits) {
        if (edit.message_id === null) continue;
        const r = makeTextRange(root, edit.message_id, edit.start, edit.end);
        if (r) savedRanges.push(r);
      }
    }
  }
  if (savedRanges.length) hl.registry.set("annot", new hl.Ctor(...savedRanges));
  else hl.registry.delete("annot");

  const activeRange = root && active ? makeTextRange(root, active.mid, active.start, active.end) : null;
  if (activeRange) hl.registry.set("annot-active", new hl.Ctor(activeRange));
  else hl.registry.delete("annot-active");
  return true;
}

// ---------------------------------------------------------------- 轮次归组（与后端 resolve_turn 同口径）

function isNonAgentDialog(m: Message): boolean {
  if (m.role === "customer" || m.role === "human") return true;
  return m.role === "system" && m.kind === "event" && m.meta?.event === "handoff";
}

export function resolveTurnBubbles(msgs: Message[], mid: number): { turnKey: string; bubbles: Message[] } {
  const target = msgs.find((m) => m.id === mid);
  if (!target || target.role !== "agent" || target.kind !== "text") {
    return { turnKey: "", bubbles: [] };
  }
  const tid = typeof target.meta?.turn_id === "string" ? target.meta.turn_id.trim() : "";
  if (tid) {
    const bubbles = msgs.filter((m) => m.role === "agent" && m.kind === "text" && m.meta?.turn_id === tid);
    return { turnKey: tid, bubbles: bubbles.length ? bubbles : [target] };
  }
  const idx = msgs.findIndex((m) => m.id === mid);
  const isBoundary = (m: Message) =>
    isNonAgentDialog(m) || (m.role === "agent" && typeof m.meta?.turn_id === "string" && !!m.meta.turn_id.trim());

  let start = idx;
  while (start > 0 && !isBoundary(msgs[start - 1])) start--;
  let end = idx;
  while (end + 1 < msgs.length && !isBoundary(msgs[end + 1])) end++;

  const bubbles = msgs
    .slice(start, end + 1)
    .filter((m) => m.role === "agent" && m.kind === "text" && !m.meta?.turn_id);
  const list = bubbles.length ? bubbles : [target];
  return { turnKey: `legacy:${list[0].id}`, bubbles: list };
}

// ---------------------------------------------------------------- 状态 Hook：useAnnotations

export function useAnnotations(cid: string) {
  const conn = useDeviceConn();
  const client = useClient();
  const readOnly = !!conn && conn.status.phase === "online" && !conn.scopes.includes("operate");
  const [list, setList] = useState<Annotation[]>([]);
  const seq = useRef(0);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const reload = useCallback(async () => {
    if (!conn) return;
    const cur = ++seq.current;
    const generation = conn.generation;
    try {
      const data = await client.annotations(cid);
      if (cur === seq.current && generation === conn.generation) setList(data);
    } catch {
      /* 加载失败静默保留当前列表 */
    }
  }, [cid, conn, client]);

  useEffect(() => {
    setList([]);
    if (!conn) return;
    void reload();
    const off = conn.events.onReconnect(reload);
    return () => {
      seq.current++;
      off();
    };
  }, [reload, conn]);

  // 写操作只走当前设备；只读会话在本地拒绝，避免向远端发出注定 403 的请求
  const guard = useCallback(() => {
    if (readOnlyRef.current) throw new ApiError(403, "只读访问");
    return conn?.generation;
  }, [conn]);
  const stale = useCallback((generation: number | undefined) => !!conn && conn.generation !== generation, [conn]);

  useEffect(
    () =>
      conn?.events.onEvent((e) => {
        if (e.type !== "annotation" || e.contact_id !== cid) return;
        if (e.deleted !== undefined) {
          setList((prev) => prev.filter((a) => a.id !== e.deleted));
        } else if (e.annotation) {
          const next = e.annotation;
          setList((prev) => {
            const idx = prev.findIndex((a) => a.id === next.id || a.turn_key === next.turn_key);
            if (idx < 0) return [...prev, next];
            const copy = [...prev];
            copy[idx] = next;
            return copy;
          });
        }
      }),
    [cid, conn],
  );

  const byMessageId = useMemo(() => {
    const map = new Map<number, Annotation>();
    for (const ann of list) {
      for (const mid of ann.message_ids) map.set(mid, ann);
    }
    return map;
  }, [list]);

  const save = useCallback(
    async (mid: number, body: { edits: AnnotationEdit[]; comment: string; tool_feedback?: ToolFeedbackItem[]; revision?: number }) => {
      const generation = guard();
      const saved = await client.saveAnnotation(cid, mid, body);
      if (stale(generation)) return saved;
      setList((prev) => {
        const idx = prev.findIndex((a) => a.id === saved.id || a.turn_key === saved.turn_key);
        if (idx < 0) return [...prev, saved];
        const copy = [...prev];
        copy[idx] = saved;
        return copy;
      });
      return saved;
    },
    [cid, client, guard, stale],
  );

  const patch = useCallback(
    async (aid: number, body: { comment?: string; chosen_bubbles?: string[]; tool_feedback?: ToolFeedbackItem[]; revision?: number }) => {
      const generation = guard();
      const saved = await client.patchAnnotation(aid, body);
      if (stale(generation)) return saved;
      setList((prev) => {
        const idx = prev.findIndex((a) => a.id === saved.id || a.turn_key === saved.turn_key);
        if (idx < 0) return [...prev, saved];
        const copy = [...prev];
        copy[idx] = saved;
        return copy;
      });
      return saved;
    },
    [client, guard, stale],
  );

  const remove = useCallback(async (aid: number) => {
    const generation = guard();
    await client.deleteAnnotation(aid);
    if (stale(generation)) return;
    setList((prev) => prev.filter((a) => a.id !== aid));
  }, [client, guard, stale]);

  return { list, byMessageId, reload, save, patch, remove, readOnly };
}

// ---------------------------------------------------------------- 选区与点击高亮 Hook：useBubbleSelection

/** 学习入口：代替回答（人写/改回复文本）| 指出错误（只纠错，不改回复文本） */
export type AnnotationEntry = "rewrite" | "critique";

/** 只指出了错误、没有真人改写回复文本的标注；不进入黄金对比例子 */
export function isCritiqueOnly(ann: Annotation): boolean {
  if (ann.sample?.chosen_human_written === true) return false;
  if (ann.sample?.chosen_human_written === false) return true;
  if (ann.sample?.entry_mode === "critique_only") return true;
  if (ann.sample?.entry_mode === "human_reply" || ann.sample?.entry_mode === "human_rewrite") return false;
  if (ann.source === "draft_edit" && Number(ann.sample?.retry_count ?? 0) > 0) return true;
  return !ann.has_rewrite && ann.source !== "human_reply";
}

export type AnnotationAnchor =
  | {
      mode: "span";
      mid: number;
      start: number;
      end: number;
      quote: string;
      existingEdit?: AnnotationSpanEdit;
      fallbackRect?: DOMRect;
      initialMode?: AnnotationEntry;
    }
  | {
      mode: "turn";
      mid: number;
      fallbackRect?: DOMRect;
      initialMode?: AnnotationEntry;
    }
  | {
      mode: "draft_edit";
      mid: number;
      annotationId: number;
      fallbackRect?: DOMRect;
      initialMode?: AnnotationEntry;
    };

function closestBubble(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : node?.parentElement ?? null;
  return el?.closest<HTMLElement>("[data-mid]") ?? null;
}

function caretOffsetInBubble(x: number, y: number, bubble: HTMLElement): number | null {
  const textNode = firstTextNode(bubble);
  if (!textNode) return null;
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos && pos.offsetNode === textNode) return pos.offset;
  }
  if (typeof doc.caretRangeFromPoint === "function") {
    const r = doc.caretRangeFromPoint(x, y);
    if (r && r.startContainer === textNode) return r.startOffset;
  }
  return null;
}

function textOffsetInBubble(bubble: HTMLElement, container: Node, offset: number): number | null {
  const textNode = firstTextNode(bubble);
  if (!textNode) return null;
  if (container === textNode) return Math.max(0, Math.min(offset, textNode.data.length));
  if (container === bubble) return offset === 0 ? 0 : textNode.data.length;
  return null;
}

export function useBubbleSelection(
  threadRef: RefObject<HTMLElement | null>,
  opts: {
    msgs: Message[];
    byMessageId: Map<number, Annotation>;
    open: boolean;
    mobile: boolean;
    onAnchor: (anchor: AnnotationAnchor) => void;
  },
) {
  const [mobilePending, setMobilePending] = useState<AnnotationAnchor | null>(null);
  const latest = useRef(opts);
  latest.current = opts;

  useEffect(() => {
    if (opts.open) setMobilePending(null);
  }, [opts.open]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const resolveSelection = (): AnnotationAnchor | null => {
      const root = threadRef.current;
      const { msgs, byMessageId, open } = latest.current;
      if (!root || open) return null;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
      if (!sel.toString().trim()) return null;

      const range = sel.getRangeAt(0);
      if (!root.contains(range.commonAncestorContainer)) return null;

      const startB = closestBubble(range.startContainer);
      const endB = closestBubble(range.endContainer);
      if (!startB || !endB) return null;
      if (startB.dataset.role !== "agent" || endB.dataset.role !== "agent") return null;

      const intersecting = [...root.querySelectorAll<HTMLElement>("[data-mid]")].filter((el) => {
        try {
          return range.intersectsNode(el);
        } catch {
          return false;
        }
      });
      if (!intersecting.length || intersecting.some((el) => el.dataset.role !== "agent")) return null;

      const startMid = Number(startB.dataset.mid);
      const endMid = Number(endB.dataset.mid);
      if (!Number.isFinite(startMid) || !Number.isFinite(endMid)) return null;

      const rect = range.getBoundingClientRect();

      if (startMid === endMid) {
        const s = textOffsetInBubble(startB, range.startContainer, range.startOffset);
        const e = textOffsetInBubble(startB, range.endContainer, range.endOffset);
        if (s === null || e === null) return null;
        const start = Math.min(s, e);
        const end = Math.max(s, e);
        if (end <= start) return null;

        const existing = byMessageId.get(startMid);
        if (existing && existing.edits.some((ed) => ed.message_id === null)) {
          return { mode: "turn", mid: startMid, fallbackRect: rect };
        }
        const overlap = existing?.edits.find(
          (ed): ed is AnnotationSpanEdit =>
            ed.message_id === startMid && ed.start < end && start < ed.end,
        );
        if (overlap) {
          return {
            mode: "span",
            mid: startMid,
            start: overlap.start,
            end: overlap.end,
            quote: overlap.quote,
            existingEdit: overlap,
            fallbackRect: rect,
          };
        }
        const textNode = firstTextNode(startB);
        const quote = textNode ? textNode.data.slice(start, end) : sel.toString();
        if (!quote.trim()) return null;
        return { mode: "span", mid: startMid, start, end, quote, fallbackRect: rect };
      }

      // 跨多个 AI 气泡：必须在同一轮才降级为 turn 模式，跨轮不弹窗
      const turn = resolveTurnBubbles(msgs, startMid);
      const turnIds = new Set(turn.bubbles.map((b) => b.id));
      const allSameTurn = intersecting.every((el) => turnIds.has(Number(el.dataset.mid)));
      if (!allSameTurn) return null;
      return { mode: "turn", mid: startMid, fallbackRect: rect };
    };

    let pointerDown = false;

    const scheduleResolve = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!latest.current.mobile && pointerDown) return;
        const anchor = resolveSelection();
        if (latest.current.mobile) {
          setMobilePending(anchor);
          return;
        }
        if (anchor) {
          window.getSelection()?.removeAllRanges();
          latest.current.onAnchor(anchor);
        }
      }, 120);
    };

    const onSelectionChange = () => {
      if (!latest.current.mobile && pointerDown) return;
      scheduleResolve();
    };

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.pointerType === "touch") return;
      pointerDown = true;
      clearTimeout(timer);
    };

    const onPointerUp = (ev: PointerEvent) => {
      if (ev.pointerType === "touch" || !pointerDown) return;
      pointerDown = false;
      scheduleResolve();
    };

    const onPointerCancel = () => {
      pointerDown = false;
    };

    const onClick = (ev: MouseEvent) => {
      const root = threadRef.current;
      if (!root || latest.current.open) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      const target = ev.target instanceof Element ? ev.target.closest<HTMLElement>('[data-mid][data-role="agent"]') : null;
      if (!target || !root.contains(target)) return;
      const mid = Number(target.dataset.mid);
      const ann = latest.current.byMessageId.get(mid);
      if (!ann) return;

      const offsetIdx = caretOffsetInBubble(ev.clientX, ev.clientY, target);
      if (offsetIdx === null) return;
      const hit = ann.edits.find(
        (ed): ed is AnnotationSpanEdit =>
          ed.message_id === mid && offsetIdx >= ed.start && offsetIdx <= ed.end,
      );
      if (!hit) return;
      const r = makeTextRange(root, mid, hit.start, hit.end);
      latest.current.onAnchor({
        mode: "span",
        mid,
        start: hit.start,
        end: hit.end,
        quote: hit.quote,
        existingEdit: hit,
        fallbackRect: r?.getBoundingClientRect() ?? target.getBoundingClientRect(),
      });
    };

    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerUp);
    document.addEventListener("pointercancel", onPointerCancel);
    const rootEl = threadRef.current;
    rootEl?.addEventListener("click", onClick);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerCancel);
      rootEl?.removeEventListener("click", onClick);
    };
  }, [threadRef]);

  return {
    mobilePending,
    clearMobilePending: () => setMobilePending(null),
  };
}

// ---------------------------------------------------------------- 自动增高 textarea

function AutoTextarea({
  value,
  onChange,
  onKeyDown,
  maxRows = 6,
  minRows = 1,
  placeholder,
  ariaLabel,
  autoFocus,
  readOnly,
  className,
}: {
  value: string;
  readOnly?: boolean;
  onChange: (v: string) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  maxRows?: number;
  minRows?: number;
  placeholder?: string;
  ariaLabel: string;
  autoFocus?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const maxPx = maxRows * 22 + 14;
    el.style.height = `${Math.min(el.scrollHeight, maxPx)}px`;
  }, [value, maxRows]);
  useEffect(() => {
    if (autoFocus) {
      const el = ref.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }
  }, [autoFocus]);
  return (
    <textarea
      ref={ref}
      rows={minRows}
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      placeholder={placeholder}
      aria-label={ariaLabel}
      className={cx(
        "block w-full resize-none rounded-md border border-line bg-panel px-2.5 py-1.5 text-[14px] leading-[22px] text-fg placeholder:text-faint outline-none transition-colors focus:border-primary/50 focus-visible:outline-none",
        className,
      )}
    />
  );
}

// ---------------------------------------------------------------- 悬浮批注窗：<AnnotationPopover>

function applySpanEditsToBubbles(bubbles: Message[], ann?: Annotation): string[] {
  if (!ann) return bubbles.map((b) => b.text);
  const turnEdit = ann.edits.find((e) => e.message_id === null);
  if (turnEdit && turnEdit.message_id === null) return [...turnEdit.bubbles];
  return bubbles.map((b) => {
    const spans = ann.edits
      .filter((e): e is AnnotationSpanEdit => e.message_id === b.id)
      .sort((a, c) => a.start - c.start);
    if (!spans.length) return b.text;
    let out = "";
    let pos = 0;
    for (const sp of spans) {
      out += b.text.slice(pos, sp.start);
      out += sp.replacement === null ? sp.quote : sp.replacement;
      pos = sp.end;
    }
    return out + b.text.slice(pos);
  });
}

export function AnnotationPopover({
  anchor,
  threadRef,
  msgs,
  annotation,
  aiPending,
  mobile,
  onSave,
  onPatch,
  onDelete,
  onReload,
  onClose,
  readOnly,
}: {
  readOnly?: boolean;
  anchor: AnnotationAnchor | null;
  threadRef: RefObject<HTMLElement | null>;
  msgs: Message[];
  annotation?: Annotation;
  aiPending: boolean;
  mobile: boolean;
  onSave: (mid: number, body: { edits: AnnotationEdit[]; comment: string; tool_feedback?: ToolFeedbackItem[]; revision?: number }) => Promise<Annotation>;
  onPatch?: (aid: number, body: { comment?: string; chosen_bubbles?: string[]; tool_feedback?: ToolFeedbackItem[]; revision?: number }) => Promise<Annotation>;
  onDelete: (aid: number) => Promise<void>;
  onReload: () => Promise<void>;
  onClose: () => void;
}) {
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const turn = useMemo(
    () => (anchor && anchor.mode !== "draft_edit" ? resolveTurnBubbles(msgs, anchor.mid) : { turnKey: "", bubbles: [] }),
    [anchor, msgs],
  );
  const latestAgentId = useMemo(() => {
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === "agent" && msgs[i].kind === "text") return msgs[i].id;
    }
    return null;
  }, [msgs]);
  const turnBusy = anchor?.mode !== "draft_edit" && aiPending && turn.bubbles.some((b) => b.id === latestAgentId);

  const liveExistingEdit = useMemo(() => {
    if (!anchor || anchor.mode !== "span") return undefined;
    if (!annotation) return anchor.existingEdit;
    return annotation.edits.find(
      (e): e is AnnotationSpanEdit =>
        e.message_id === anchor.mid && e.start === anchor.start && e.end === anchor.end,
    );
  }, [anchor, annotation]);

  // 初始值与当前草稿
  const initState = useMemo(() => {
    if (!anchor) return { text: "", bubbles: [] as string[], comment: "" };
    if (anchor.mode === "draft_edit") {
      const turnEdit = annotation?.edits.find((e) => e.message_id === null);
      const chosenFromEdit = turnEdit && turnEdit.message_id === null ? [...turnEdit.bubbles] : [];
      const chosenFromSample = annotation?.sample.chosen
        ? annotation.sample.chosen.split("<sep>").map((s) => s.trim()).filter(Boolean)
        : [];
      const fallbackMsg = msgs.find((m) => m.id === anchor.mid)?.text;
      const bubbles = chosenFromEdit.length ? chosenFromEdit : chosenFromSample.length ? chosenFromSample : fallbackMsg ? [fallbackMsg] : [""];
      return {
        text: "",
        bubbles,
        comment: annotation?.comment ?? "",
      };
    }
    if (anchor.mode === "span") {
      const ex = liveExistingEdit;
      return {
        text: ex ? (ex.replacement ?? anchor.quote) : anchor.quote,
        bubbles: [] as string[],
        comment: ex?.comment ?? "",
      };
    }
    const turnEdit = annotation?.edits.find((e) => e.message_id === null);
    return {
      text: "",
      bubbles: applySpanEditsToBubbles(turn.bubbles, annotation),
      comment: annotation?.comment || (turnEdit && turnEdit.message_id === null ? turnEdit.comment ?? "" : ""),
    };
  }, [anchor, annotation, liveExistingEdit, turn.bubbles, msgs]);

  const [spanText, setSpanText] = useState(initState.text);
  const [turnBubbles, setTurnBubbles] = useState<string[]>(initState.bubbles);
  const [comment, setComment] = useState(initState.comment);

  const defaultEntry: AnnotationEntry = (() => {
    if (!anchor) return "rewrite";
    if (anchor.initialMode) return anchor.initialMode;
    if (anchor.mode === "span") return liveExistingEdit && liveExistingEdit.replacement === null ? "critique" : "rewrite";
    return annotation && isCritiqueOnly(annotation) ? "critique" : "rewrite";
  })();
  const [entry, setEntry] = useState<AnnotationEntry>(defaultEntry);

  const targetKey = anchor
    ? anchor.mode === "span"
      ? `s:${anchor.mid}:${anchor.start}:${anchor.end}`
      : anchor.mode === "draft_edit"
        ? `d:${anchor.annotationId}`
        : `t:${anchor.mid}`
    : "";
  const revKey = annotation?.revision ?? 0;

  useEffect(() => {
    setErr(null);
    setSaving(false);
  }, [targetKey]);

  // 换目标或从另一入口打开时切到对应模式；同一目标内的草稿保留
  useEffect(() => {
    setEntry(defaultEntry);
  }, [targetKey, anchor?.initialMode]);

  useEffect(() => {
    setSpanText(initState.text);
    setTurnBubbles(initState.bubbles);
    setComment(initState.comment);
  }, [targetKey, revKey]);

  const dirty = useMemo(() => {
    if (!anchor) return false;
    if (anchor.mode === "span") {
      return spanText !== initState.text || comment !== initState.comment;
    }
    return (
      comment !== initState.comment ||
      turnBubbles.length !== initState.bubbles.length ||
      turnBubbles.some((b, i) => b !== initState.bubbles[i])
    );
  }, [anchor, spanText, turnBubbles, comment, initState]);

  const origBubbles = useMemo(() => {
    if (anchor?.mode === "draft_edit") {
      const rej = annotation?.sample.rejected ?? "";
      return rej ? rej.split("<sep>").map((s) => s.trim()).filter(Boolean) : [];
    }
    return turn.bubbles.map((b) => b.text);
  }, [anchor?.mode, annotation?.sample.rejected, turn.bubbles]);
  const cleanedTurnBubbles = useMemo(() => turnBubbles.map((b) => b.trim()).filter(Boolean), [turnBubbles]);

  const bubblesChanged = useMemo(() => {
    if (!anchor || anchor.mode === "span") return false;
    const initCleaned = initState.bubbles.map((b) => b.trim()).filter(Boolean);
    return (
      cleanedTurnBubbles.join("<sep>").replace(/\s+/g, "") !==
      initCleaned.join("<sep>").replace(/\s+/g, "")
    );
  }, [anchor, cleanedTurnBubbles, initState.bubbles]);

  const hasRewrite = useMemo(() => {
    if (!anchor) return false;
    if (anchor.mode === "span") return spanText.replace(/\s+/g, "") !== anchor.quote.replace(/\s+/g, "");
    const a = cleanedTurnBubbles.join("<sep>").replace(/\s+/g, "");
    const b = origBubbles.join("<sep>").replace(/\s+/g, "");
    return cleanedTurnBubbles.length > 0 && a !== b;
  }, [anchor, spanText, cleanedTurnBubbles, origBubbles]);

  const existingToolFeedback = annotation?.tool_feedback ?? [];
  // 草稿审批记录里的 chosen 可能是 AI 重试稿；只有真人改过的才算代替回答
  const draftHumanRewrite = Boolean(annotation?.has_rewrite) && !!annotation && !isCritiqueOnly(annotation);
  const rewriteReady = anchor?.mode === "draft_edit" ? (bubblesChanged ? hasRewrite : draftHumanRewrite) : hasRewrite;
  const critiqueReady = comment.trim().length > 0 || (anchor?.mode !== "span" && existingToolFeedback.length > 0);
  const canSave = !readOnly && !saving && !turnBusy && (entry === "rewrite" ? rewriteReady : critiqueReady);
  // 指出错误会去掉此前代替的回答，但保留已有的划词批注（草稿审批记录不动 chosen）
  const dropsRewrite =
    entry === "critique" &&
    !!anchor &&
    (anchor.mode === "span"
      ? !!liveExistingEdit && liveExistingEdit.replacement !== null
      : anchor.mode === "turn" &&
        Boolean(annotation?.edits.some((e) => e.message_id === null || e.replacement !== null)));
  const canDelete = !readOnly && Boolean(
    anchor && (anchor.mode === "span" ? liveExistingEdit && annotation : annotation),
  );

  const closeAndFocus = useCallback(() => {
    const mid = anchor?.mid;
    onClose();
    if (mid !== undefined) {
      requestAnimationFrame(() => {
        threadRef.current?.querySelector<HTMLElement>(`[data-annot-trigger="${mid}"]`)?.focus();
      });
    }
  }, [anchor?.mid, onClose, threadRef]);

  // 桌面定位：@floating-ui/dom virtual element + flip / shift / autoUpdate
  useEffect(() => {
    if (!anchor || mobile) {
      setPos(null);
      return;
    }
    const pop = popRef.current;
    if (!pop) return;
    const anyRole = anchor.mode === "draft_edit";
    const contextEl = bubbleEl(threadRef.current, anchor.mid, anyRole) ?? threadRef.current ?? undefined;
    const fallback = anchor.fallbackRect ?? contextEl?.getBoundingClientRect() ?? new DOMRect(16, 16, 0, 0);

    const virtualEl: VirtualElement = {
      contextElement: contextEl,
      getBoundingClientRect() {
        const root = threadRef.current;
        if (anchor.mode === "span") {
          const r = makeTextRange(root, anchor.mid, anchor.start, anchor.end);
          const rect = r?.getBoundingClientRect();
          if (rect && (rect.width > 0 || rect.height > 0)) return rect;
        }
        const b = bubbleEl(root, anchor.mid, anyRole);
        if (b) return b.getBoundingClientRect();
        return fallback;
      },
    };

    const update = () => {
      void computePosition(virtualEl, pop, {
        strategy: "fixed",
        placement: "bottom-start",
        middleware: [
          offset(8),
          flip({ padding: 12 }),
          shift({ padding: 12, crossAxis: true }),
        ],
      }).then(({ x, y }) => setPos({ x, y }));
    };

    return autoUpdate(virtualEl, pop, update, {
      ancestorScroll: true,
      ancestorResize: true,
      elementResize: true,
    });
  }, [anchor, mobile, threadRef]);

  // Esc 关闭；未改动时点击外部关闭，已改动时点外部保持打开
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!anchor) return;
    const onDown = (e: PointerEvent) => {
      if (dirtyRef.current) return;
      if (popRef.current?.contains(e.target as Node)) return;
      const trg = (e.target as Element | null)?.closest?.("[data-annot-trigger]");
      if (trg) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeAndFocus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [anchor, onClose, closeAndFocus]);

  if (!anchor) return null;

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    setErr(null);
    const revision = annotation ? annotation.revision : 0;
    try {
      if (anchor.mode === "draft_edit") {
        if (!annotation || !onPatch) return;
        // 指出错误绝不传 chosen_bubbles，避免把 AI 重试稿标成真人改写
        await onPatch(annotation.id, {
          ...(entry === "rewrite" && bubblesChanged && hasRewrite ? { chosen_bubbles: cleanedTurnBubbles } : {}),
          comment: comment.trim(),
          revision: annotation.revision,
        });
      } else if (anchor.mode === "span") {
        const otherSpans = (annotation?.edits ?? []).filter(
          (e): e is AnnotationSpanEdit =>
            e.message_id !== null &&
            !(
              liveExistingEdit &&
              e.message_id === liveExistingEdit.message_id &&
              e.start === liveExistingEdit.start &&
              e.end === liveExistingEdit.end
            ),
        );
        const spanEntry: AnnotationSpanEdit = {
          message_id: anchor.mid,
          start: anchor.start,
          end: anchor.end,
          quote: anchor.quote,
          replacement: entry === "rewrite" ? spanText : null,
          comment: comment.trim() || null,
        };
        await onSave(anchor.mid, {
          edits: [...otherSpans, spanEntry],
          comment: annotation?.comment ?? "",
          tool_feedback: existingToolFeedback,
          revision,
        });
      } else if (entry === "rewrite") {
        await onSave(anchor.mid, {
          edits: [{ message_id: null, bubbles: cleanedTurnBubbles, comment: null }],
          comment: comment.trim(),
          tool_feedback: existingToolFeedback,
          revision,
        });
      } else {
        const hasTurnComment = comment.trim().length > 0;
        const preservedCritiqueSpans: AnnotationSpanEdit[] = (annotation?.edits ?? [])
          .filter((e): e is AnnotationSpanEdit => e.message_id !== null && (hasTurnComment || Boolean(e.comment?.trim())))
          .map((e) => ({ ...e, replacement: null }));
        await onSave(anchor.mid, {
          edits: preservedCritiqueSpans,
          comment: comment.trim(),
          tool_feedback: existingToolFeedback,
          revision,
        });
      }
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && !e.detail.includes("还在回复")) {
        setErr("标注已被更新，已重新加载");
        void onReload();
      } else {
        setErr(errText(e));
      }
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!annotation || saving) return;
    setSaving(true);
    setErr(null);
    try {
      if (anchor.mode === "span" && liveExistingEdit) {
        const remaining = annotation.edits.filter(
          (e) =>
            e.message_id !== null &&
            !(
              e.message_id === liveExistingEdit.message_id &&
              e.start === liveExistingEdit.start &&
              e.end === liveExistingEdit.end
            ),
        );
        if (remaining.length > 0 || annotation.comment.trim() || existingToolFeedback.length > 0) {
          await onSave(anchor.mid, {
            edits: remaining,
            comment: annotation.comment,
            tool_feedback: existingToolFeedback,
            revision: annotation.revision,
          });
          onClose();
          return;
        }
      }
      await onDelete(annotation.id);
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setErr("标注已被更新，已重新加载");
        void onReload();
      } else {
        setErr(errText(e));
      }
    } finally {
      setSaving(false);
    }
  };

  const onFormKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const content = (
    <div
      ref={popRef}
      role="dialog"
      aria-label="标注回复"
      onKeyDown={onFormKeyDown}
      style={
        mobile
          ? undefined
          : {
              position: "fixed",
              left: pos ? `${Math.round(pos.x)}px` : "-9999px",
              top: pos ? `${Math.round(pos.y)}px` : "-9999px",
            }
      }
      className={cx(
        "z-50 border border-line bg-panel text-fg shadow-pop",
        mobile
          ? "anim-in fixed inset-x-0 bottom-0 max-h-[80vh] overflow-y-auto rounded-t-xl border-x-0 border-b-0 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3"
          : "w-[320px] max-w-[calc(100vw-32px)] rounded-lg p-3",
      )}
    >
      <div className="space-y-2.5">
        <div className="seg w-full" role="tablist" aria-label="标注方式">
          {([["rewrite", "代替回答"], ["critique", "指出错误"]] as const).map(([key, text]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={entry === key}
              onClick={() => setEntry(key)}
              className={cx("seg-item flex-1 justify-center", entry === key && "seg-on")}
            >
              {text}
            </button>
          ))}
        </div>
        {anchor.mode === "draft_edit" && annotation?.sample.rejected && (
          <div>
            <span className="mb-1 block text-2xs text-faint">AI 初稿</span>
            <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words border-l border-line pl-2.5 text-[13px] leading-5 text-muted">
              {annotation.sample.rejected.replace(/<sep>/g, "\n")}
            </p>
          </div>
        )}
        {entry === "critique" && anchor.mode === "span" && (
          <div>
            <span className="mb-1 block text-2xs text-faint">原文</span>
            <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words border-l border-line pl-2.5 text-[13px] leading-5 text-muted">
              {anchor.quote}
            </p>
          </div>
        )}
        {existingToolFeedback.length > 0 && (
          <div className="space-y-1">
            <span className="block text-2xs text-faint">工具标错</span>
            <ul className="space-y-0.5 border-l border-line pl-2.5">
              {existingToolFeedback.map((tf, i) => (
                <li key={`${tf.step_index}-${tf.tool_name}-${i}`} className="break-words text-2xs text-muted" title={tf.tool_name}>
                  <span className="text-fg">{toolLabel(tf.tool_name)}</span>
                  <span className="text-faint"> · </span>
                  <span className="text-warn">{tf.reason}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {entry === "rewrite" && (
          <div>
            <label className="mb-1 block text-2xs text-faint">{anchor.mode === "span" ? "改成" : "回复"}</label>
            {anchor.mode === "span" ? (
              <AutoTextarea
                value={spanText}
                onChange={setSpanText}
                maxRows={6}
                ariaLabel="改成"
                autoFocus={!readOnly}
                readOnly={readOnly}
              />
            ) : (
              <div className="space-y-1.5">
                {turnBubbles.map((text, idx) => (
                  <div key={idx} className="relative flex items-start gap-1">
                    <AutoTextarea
                      value={text}
                      onChange={(v) => setTurnBubbles((prev) => prev.map((x, i) => (i === idx ? v : x)))}
                      maxRows={6}
                      ariaLabel={`第 ${idx + 1} 条气泡`}
                      autoFocus={idx === 0 && !readOnly}
                      readOnly={readOnly}
                    />
                    {turnBubbles.length > 1 && !readOnly && (
                      <button
                        type="button"
                        className="icon-btn mt-0.5 h-7 w-7 shrink-0"
                        aria-label={`删除第 ${idx + 1} 条气泡`}
                        onClick={() => setTurnBubbles((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
                {!readOnly && (
                  <button
                    type="button"
                    className="text-action -ml-1.5"
                    onClick={() => setTurnBubbles((prev) => [...prev, ""])}
                  >
                    <Plus className="h-3 w-3" />
                    分段
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <div>
          {entry === "rewrite" ? (
            <>
              <label className="mb-1 block text-2xs text-faint">说明（选填）</label>
              <AutoTextarea
                key="note"
                value={comment}
                onChange={setComment}
                maxRows={3}
                minRows={1}
                ariaLabel="说明（选填）"
                readOnly={readOnly}
              />
            </>
          ) : (
            <AutoTextarea
              key="critique"
              value={comment}
              onChange={setComment}
              maxRows={6}
              minRows={2}
              placeholder="指出哪里错了…"
              ariaLabel="指出错误"
              autoFocus={!readOnly}
              readOnly={readOnly}
            />
          )}
        </div>

        {dropsRewrite && !readOnly && <p className="text-2xs text-warn">保存后将移除已代替的回答</p>}
        {turnBusy && (
          <p role="alert" className="text-2xs text-warn">
            AI 还在回复
          </p>
        )}
        {err && (
          <p role="alert" className="text-2xs text-danger">
            {err}
          </p>
        )}

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div>
            {canDelete && (
              <button
                type="button"
                className="btn-ghost h-7 px-1.5 text-2xs text-danger hover:bg-danger-soft hover:text-danger"
                disabled={saving}
                onClick={() => void remove()}
              >
                删除标注
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <button type="button" className="btn-ghost h-7 px-2 text-2xs" disabled={saving} onClick={closeAndFocus}>
              {readOnly ? "关闭" : "取消"}
            </button>
            {!readOnly && (
              <button
                type="button"
                className="btn-primary h-7 px-2.5 text-2xs"
                disabled={!canSave}
                onClick={() => void submit()}
              >
                {saving && <Spinner className="h-3 w-3" />}
                保存
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}

// ---------------------------------------------------------------- 多格式 DPO 导出选择器

const DPO_FORMAT_OPTIONS: { value: DpoFormat; label: string }[] = [
  { value: "trl", label: "TRL" },
  { value: "llamafactory", label: "LLaMA-Factory" },
  { value: "mlx", label: "MLX" },
];

const DPO_SOURCE_OPTIONS: { value: "" | DpoSourceFilter; label: string }[] = [
  { value: "", label: "全部来源" },
  { value: "draft_edit", label: "人机交互审批" },
  { value: "review", label: "历史标注" },
];

export function DpoExportControl({ agentId }: { agentId: string }) {
  const [format, setFormat] = useState<DpoFormat>("trl");
  const [source, setSource] = useState<"" | DpoSourceFilter>("");
  const [includeTools, setIncludeTools] = useState(false);
  const [menu, setMenu] = useState<null | "source" | "format">(null);
  const sourceLabel = DPO_SOURCE_OPTIONS.find((o) => o.value === source)?.label ?? "全部来源";
  const formatLabel = DPO_FORMAT_OPTIONS.find((o) => o.value === format)?.label ?? "TRL";
  const conn = useDeviceConn();
  const client = useClient();
  // 读取票据让设备快照订阅生效：远端 media 票据刷新后重新生成下载链接
  void conn?.media.param();
  const url = client.dpoExportUrl({
    format,
    ...(source ? { source } : {}),
    ...(includeTools ? { include_tools: 1 } : {}),
    ...(agentId ? { agent_id: agentId } : {}),
  });
  const filename = `dpo-${agentId}-${source || "all"}${includeTools ? "-tools" : ""}-${format}.jsonl`;

  const onDownload = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (isMock()) {
      e.preventDefault();
      const blob = new Blob([""], { type: "application/x-ndjson" });
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(href);
      return;
    }
    const download = platform().download;
    if (download) {
      e.preventDefault();
      download(url, filename);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative">
        <button
          type="button"
          className="select-trigger"
          aria-haspopup="menu"
          aria-expanded={menu === "source"}
          aria-label={`DPO 数据来源：${sourceLabel}`}
          onClick={() => setMenu((m) => (m === "source" ? null : "source"))}
        >
          {sourceLabel}
          <ChevronDown className="h-3.5 w-3.5 text-faint" aria-hidden />
        </button>
        <Popover open={menu === "source"} onClose={() => setMenu(null)} className="left-0 top-full mt-1 w-40">
          {DPO_SOURCE_OPTIONS.map((opt) => (
            <button
              key={opt.value || "all"}
              type="button"
              role="menuitemradio"
              aria-checked={source === opt.value}
              tabIndex={-1}
              className="popover-action"
              onClick={() => { setSource(opt.value); setMenu(null); }}
            >
              <span className="flex-1">{opt.label}</span>
              {source === opt.value && <Check className="h-3.5 w-3.5 text-primary" aria-hidden />}
            </button>
          ))}
        </Popover>
      </div>
      <div className="relative">
        <button
          type="button"
          className="select-trigger"
          aria-haspopup="menu"
          aria-expanded={menu === "format"}
          aria-label={`DPO 导出格式：${formatLabel}`}
          onClick={() => setMenu((m) => (m === "format" ? null : "format"))}
        >
          {formatLabel}
          <ChevronDown className="h-3.5 w-3.5 text-faint" aria-hidden />
        </button>
        <Popover open={menu === "format"} onClose={() => setMenu(null)} className="left-0 top-full mt-1 w-40">
          {DPO_FORMAT_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="menuitemradio"
              aria-checked={format === opt.value}
              tabIndex={-1}
              className="popover-action"
              onClick={() => { setFormat(opt.value); setMenu(null); }}
            >
              <span className="flex-1">{opt.label}</span>
              {format === opt.value && <Check className="h-3.5 w-3.5 text-primary" aria-hidden />}
            </button>
          ))}
        </Popover>
      </div>
      <button
        type="button"
        role="checkbox"
        aria-checked={includeTools}
        onClick={() => setIncludeTools((v) => !v)}
        className="inline-flex h-8 items-center gap-2 rounded-md px-1.5 text-[13px] text-muted transition-colors hover:text-fg"
      >
        <span className={cx("tick transition-colors", includeTools && "tick-on")} aria-hidden>
          {includeTools && <Check className="h-3 w-3" strokeWidth={3} />}
        </span>
        含工具轨迹
      </button>
      <a className="btn-outline" href={url} download={filename} onClick={onDownload}>
        <Download className="h-3.5 w-3.5" aria-hidden />
        导出 JSONL
      </a>
    </div>
  );
}
