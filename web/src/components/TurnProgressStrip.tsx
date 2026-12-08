import { useEffect, useId, useState } from "react";
import { Activity, Check, ChevronDown, CircleAlert } from "lucide-react";
import type { TurnPhase, TurnProgress } from "../core/types";
import { cx } from "../ui";

// Never render strings supplied by the model, a tool or an unknown/older server.
const labels: Record<TurnPhase, string> = {
  context: "整理会话上下文", composing: "准备回复", knowledge: "查询知识库", skill: "查阅操作指南",
  tool: "调用工作区工具", sending: "正在发送", review: "草稿待审核", delivered: "消息已发出",
  check_delivery: "请核对发送结果", failed: "本轮处理失败",
};

export function TurnProgressStrip({ progress, active, draft }: {
  progress?: TurnProgress | null; active: boolean; draft: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [hidden, setHidden] = useState(false);
  const listId = useId();
  const ttl = progress?.remaining_ms;
  useEffect(() => {
    if (active || typeof ttl !== "number") return;
    const timer = window.setTimeout(() => setHidden(true), Math.min(16000, Math.max(0, ttl)));
    return () => window.clearTimeout(timer);
  }, [ttl, active]);
  const steps = Array.isArray(progress?.steps)
    ? progress.steps.filter(k => typeof k === "string" && Object.prototype.hasOwnProperty.call(labels, k)).slice(-6) : [];
  const current = steps[steps.length - 1];
  if (!active && (!current || hidden || typeof ttl !== "number" || ttl <= 0)) return null;
  const label = current ? labels[current] : draft ? "正在生成草稿" : "正在回复";
  const caution = current === "failed" || current === "check_delivery";
  const Glyph = caution ? CircleAlert : !active ? Check : Activity;
  return (
    <div className="relative z-20 shrink-0 px-3 sm:px-6">
      <div className="mx-auto max-w-[760px] rounded-lg border border-line bg-panel px-3">
        <div className="flex min-h-9 items-center gap-2 text-xs">
          <Glyph aria-hidden className={cx("h-3.5 w-3.5 shrink-0", caution ? "text-warn" : "text-primary-ink")} />
          <span className="shrink-0 font-medium text-muted">AI 进度</span>
          <span role="status" aria-label="AI 当前步骤" aria-live="polite" aria-atomic="true" className="min-w-0 flex-1 text-fg">{label}</span>
          {steps.length > 1 && (
            <button type="button" aria-label={expanded ? "收起本轮步骤" : "展开本轮步骤"} aria-expanded={expanded} aria-controls={listId}
              onClick={() => setExpanded(v => !v)} className="flex h-11 shrink-0 items-center gap-1 rounded px-1 text-muted hover:text-fg sm:h-8">
              <span aria-hidden>步骤</span><ChevronDown aria-hidden className={cx("h-3.5 w-3.5", expanded && "rotate-180")} />
            </button>
          )}
        </div>
        {steps.length > 1 && (
          <ol hidden={!expanded} id={listId} aria-label="本轮最近步骤"
            className="max-h-28 overflow-y-auto border-t border-line py-2 text-2xs text-muted">
            {steps.map((step, i) => <li key={i} className="flex items-start gap-2 py-0.5">
              <span aria-hidden className="tabular-nums text-faint">{i + 1}.</span>
              <span className={i === steps.length - 1 ? "text-fg" : undefined}>{labels[step]}</span>
            </li>)}
          </ol>
        )}
      </div>
    </div>
  );
}
