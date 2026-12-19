// 更新：侧栏与手机「更多」入口、更新弹窗。状态与提交逻辑在 core/updates.ts
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, ChevronRight, CircleArrowUp, Copy, Globe, Monitor, RefreshCw, TriangleAlert } from "lucide-react";
import {
  acknowledgeUpdates, checkUpdates, errText, hasReplyDrafts, platform, reloadWeb, retryDevice, retryUpdate, triggerUpdates, updateAll, updateDevice, useUpdates,
  type DeviceUpdateRow, type DeviceUpdateState, type UpdateGroup, type UpdatesView, type WebBuildState,
} from "../core";
import { cx, DeviceIcon, guardLeave, Modal, Spinner, toast, useMedia } from "../ui";

// ---------------------------------------------------------------- 入口

const ICON_LABEL = {
  idle: () => "检查更新",
  checking: () => "正在检查更新",
  available: (v: UpdatesView) => `${v.available} 项可更新`,
  updating: (v: UpdatesView) => `正在更新，已结束 ${v.finished}/${v.total}`,
  failed: () => "更新失败，查看详情",
} as const;
const SPIN = "animate-spin motion-reduce:animate-none";
const CIRCUMFERENCE = 2 * Math.PI * 6;

function UpdateGlyph({ view }: { view: UpdatesView }) {
  const props = { "aria-hidden": true, className: "h-4 w-4 shrink-0", strokeWidth: 1.75 } as const;
  switch (view.icon) {
    case "checking": return <RefreshCw {...props} className={cx(props.className, SPIN)} />;
    case "available": return <CircleArrowUp {...props} className={cx(props.className, "text-primary")} />;
    case "failed": return <TriangleAlert {...props} className={cx(props.className, "text-danger")} />;
    case "updating": {
      const done = Math.max(0.15, view.total ? view.finished / view.total : 0) * CIRCUMFERENCE;
      return <svg aria-hidden viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2} className={cx("h-4 w-4 shrink-0 text-primary [animation-duration:1.6s]", SPIN)}>
        <circle cx={8} cy={8} r={6} opacity={0.25} />
        <circle cx={8} cy={8} r={6} strokeLinecap="round" strokeDasharray={`${done} ${CIRCUMFERENCE}`} />
      </svg>;
    }
    default: return <RefreshCw {...props} />;
  }
}
const trigger = (open: () => void) => void triggerUpdates(open, () => toast("已是最新版本", "ok"));

/** 侧栏底部图标，与「设置」同一行，收起侧栏时竖排 */
export function UpdateButton({ collapsed, onOpen }: { collapsed: boolean; onOpen: () => void }) {
  const view = useUpdates();
  const label = ICON_LABEL[view.icon](view);
  const highlight = view.icon === "available" || view.icon === "updating";
  return (
    <button
      type="button"
      className={cx(
        "nav-link nav-collapsed relative",
        !collapsed && "h-7 min-h-0 w-7 shrink-0 rounded-full",
        highlight && "bg-primary/10 text-primary hover:bg-primary/15",
      )}
      aria-label={label}
      title={label}
      onClick={() => trigger(onOpen)}
    >
      <UpdateGlyph view={view} />
      {view.unseenDot && (
        <span
          data-update-dot={view.unseenDot}
          aria-hidden
          className="pointer-events-none absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-danger ring-2 ring-sidebar"
        />
      )}
    </button>
  );
}

/** 手机「更多」菜单项 */
export function UpdateMenuItem({ onOpen, onClick }: { onOpen: () => void; onClick: () => void }) {
  const view = useUpdates();
  return (
    <button type="button" className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { onClick(); trigger(onOpen); }}>
      <UpdateGlyph view={view} />{ICON_LABEL[view.icon](view)}
    </button>
  );
}

/** 手机「更多」按钮上的状态点 */
export function UpdateMoreDot() {
  const view = useUpdates();
  if (!view.unseenDot) return null;
  return <span data-update-dot={view.unseenDot} className="absolute left-[calc(50%+8px)] top-2 h-1.5 w-1.5 rounded-full bg-danger">
    <span className="sr-only">{ICON_LABEL[view.icon](view)}</span>
  </span>;
}

/** 刷新网页：有未发送的回复或未保存的修改时先确认 */
export function RefreshButton({ label, disabled, children }: { label?: string; disabled?: boolean; children: ReactNode }) {
  const [confirm, setConfirm] = useState(false);
  const refresh = () => reloadWeb(guardLeave);
  return <>
    <button type="button" className="btn-outline" aria-label={label} disabled={disabled} onClick={() => { if (hasReplyDrafts()) setConfirm(true); else refresh(); }}>{children}</button>
    <Modal open={confirm} onClose={() => setConfirm(false)} title="放弃未发送的回复？">
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" data-autofocus onClick={() => setConfirm(false)}>取消</button>
        <button type="button" className="btn-danger" onClick={() => { setConfirm(false); refresh(); }}>放弃并刷新</button>
      </div>
    </Modal>
  </>;
}

// ---------------------------------------------------------------- 弹窗

const STATE_TEXT: Record<DeviceUpdateState, string> = {
  queued: "等待提交", submitting: "正在提交", unconfirmed: "结果待确认", preparing: "正在准备", draining: "等待回复发完",
  switching: "正在重启", reconnecting: "等待重新连接", succeeded: "已更新", failed: "更新失败", rolled_back: "更新失败，已恢复原版本",
  rollback_failed: "需登录设备处理", interrupted: "更新中断", lost: "未能重新连接", available: "", reconfirm: "版本有变化，请重新确认",
  manual: "", legacy: "旧版，需手动更新一次", offline: "离线", connecting: "连接中", unauthorized: "授权失效", mismatch: "身份不匹配",
  checking: "检查中", unchecked: "未检查", current: "",
};
const FAILURES = new Set<DeviceUpdateState>(["failed", "rolled_back", "rollback_failed", "interrupted", "lost"]);
const PROGRESS = new Set<DeviceUpdateState>(["queued", "submitting", "unconfirmed", "preparing", "draining", "switching", "reconnecting"]);
const ACTION_TEXT = { update: "更新", restart: "重启", retry: "重试", reconnect: "重试连接" } as const;

const groupOf = (state: WebBuildState): UpdateGroup | null =>
  state === "hidden" ? null : state === "available" ? "action" : state === "unknown" ? "unchecked" : "current";

/** 本轮已结束时的结果，例如「2 台已更新，1 台失败」 */
const resultText = (v: UpdatesView) => [
  `${v.succeeded} 台已更新`, v.failed > 0 && `${v.failed} 台失败`, v.reconfirm > 0 && `${v.reconfirm} 台需重新确认`,
].filter(Boolean).join("，");
function summary(v: UpdatesView): string {
  if (v.updating) return `已完成 ${v.succeeded}/${v.total}`;
  if (v.checking) return "正在检查";
  if (v.finished) return resultText(v);
  if (v.available) return `${v.available} 项可更新`;
  if (v.allCurrent) return "已是最新版本";
  return v.groups.manual.length ? "没有可操作的更新" : "部分项目未检查";
}

function copyCommand(command: string) {
  platform().clipboard.writeText(command).then(() => toast("已复制", "ok"), (e) => toast(errText(e), "error"));
}

function Row({ icon, name, badges, children, trailing }: { icon: ReactNode; name: string; badges?: ReactNode; children?: ReactNode; trailing?: ReactNode }) {
  return (
    <li className="flex min-h-12 items-start gap-3 py-2.5">
      <span className="flex h-5 shrink-0 items-center text-muted">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex min-h-5 items-center gap-1.5">
          <span className="truncate text-[13px] font-medium" title={name}>{name}</span>
          {badges}
        </div>
        {children}
      </div>
      {trailing && <div className="flex min-h-8 shrink-0 items-center gap-1.5 text-2xs text-muted">{trailing}</div>}
    </li>
  );
}
const Detail = ({ tone, children }: { tone?: "danger" | "warn"; children: ReactNode }) =>
  <div className={cx("mt-0.5 break-words text-2xs tabular-nums", tone === "danger" ? "text-danger" : tone === "warn" ? "text-warn" : "text-muted")}>{children}</div>;

/** 版本与改动记录：改动默认折叠 */
function Version({ row }: { row: DeviceUpdateRow }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const version = row.to ? `${row.from ?? "未知版本"} → ${row.to}` : row.from;
  if (!version) return null;
  return <>
    <div className="mt-0.5 flex flex-wrap items-center gap-x-1 text-2xs tabular-nums text-muted">
      {version}
      {row.changes.length > 0 && (
        <button type="button" className="text-action -my-1" aria-expanded={open} aria-controls={id} aria-label={`${row.name} 的 ${row.behind} 项改动`} onClick={() => setOpen(!open)}>
          {row.behind} 项改动<ChevronRight aria-hidden className={cx("h-3 w-3 transition-transform", open && "rotate-90")} />
        </button>
      )}
    </div>
    {row.changes.length > 0 && (
      <ul id={id} hidden={!open} className="my-1.5 space-y-1 border-l border-line pl-2.5">
        {row.changes.map((change) => (
          <li key={change.commit} className="flex gap-2 text-2xs">
            <code className="shrink-0 text-faint">{change.commit.slice(0, 7)}</code>
            <span className="min-w-0 break-words text-muted">{change.subject}</span>
          </li>
        ))}
      </ul>
    )}
  </>;
}

function DeviceRow({ row }: { row: DeviceUpdateRow }) {
  const { state, action, name } = row;
  const failed = FAILURES.has(state);
  const progress = PROGRESS.has(state);
  const text = STATE_TEXT[state];
  const run = () => {
    if (action === "retry") return retryUpdate(row.key);
    if (action === "reconnect") return retryDevice(row.key);
    return updateDevice(row.key);
  };
  return (
    <Row name={name} icon={<DeviceIcon platform={row.platform} className="h-4 w-4" />}
      badges={<>
        {row.isLocal && name !== "本机" && <span className="quiet-badge">本机</span>}
        {row.readOnly && <span className="quiet-badge">只读</span>}
      </>}
      trailing={row.busy ? <><Spinner className="h-3.5 w-3.5 motion-reduce:animate-none" />检查中</>
        : action ? <button type="button" className="btn-outline" aria-label={`${ACTION_TEXT[action]} ${name}`} onClick={() => void run()}>{ACTION_TEXT[action]}</button>
          : row.command ? <button type="button" className="btn-outline" aria-label={`复制 ${name} 的更新命令`} title={row.command} onClick={() => copyCommand(row.command!)}>
            <Copy aria-hidden className="h-3.5 w-3.5" />复制命令
          </button>
            : progress ? <>{state !== "unconfirmed" && <Spinner className="h-3.5 w-3.5 motion-reduce:animate-none" />}{text}</>
              : state === "succeeded" ? <span className="flex items-center gap-1 text-ok"><Check aria-hidden className="h-3.5 w-3.5" />{text}</span>
                : null}>
      <Version row={row} />
      {text && !progress && state !== "succeeded" && !(row.busy && state === "checking") &&
        <Detail tone={failed ? "danger" : state === "reconfirm" ? "warn" : undefined}>{text}</Detail>}
      {row.jobId && <Detail>任务 <span className="select-all break-all font-mono">{row.jobId}</span></Detail>}
      {[...row.reasons, row.notice].map((reason) => reason && <Detail key={reason}>{reason}</Detail>)}
    </Row>
  );
}

/** 网页控制端与桌面端各占一行，跟设备一样按状态归组 */
function ClientRows({ view, group }: { view: UpdatesView; group: UpdateGroup }) {
  const { web, desktop } = view;
  const { appVersion, openExternal } = platform();
  const note = group === "action" ? "有新版本" : group === "unchecked" ? "无法检查" : null;
  return <>
    {groupOf(web) === group && (
      <Row name="网页控制端" icon={<Globe aria-hidden className="h-4 w-4" />}
        trailing={group === "action" && <RefreshButton label="刷新 网页控制端" disabled={view.submitting}>刷新</RefreshButton>}>
        <Detail>{note ?? appVersion}</Detail>
      </Row>
    )}
    {groupOf(desktop.state) === group && (
      <Row name="桌面端" icon={<Monitor aria-hidden className="h-4 w-4" />}
        trailing={desktop.url && <button type="button" className="btn-outline" aria-label={`下载 桌面端 ${desktop.latest}`} onClick={() => openExternal?.(desktop.url!)}>下载</button>}>
        <Detail>{group === "action" ? `${desktop.current} → ${desktop.latest}` : note ?? desktop.current}</Detail>
      </Row>
    )}
  </>;
}

function UpdatesPanel({ view, mobile, onClose }: { view: UpdatesView; mobile: boolean; onClose: () => void }) {
  const { groups } = view;
  const size = (group: UpdateGroup) => groups[group].length + [view.web, view.desktop.state].filter((state) => groupOf(state) === group).length;
  // 没有更新可看时，直接展开未检查的项
  const [expanded, setExpanded] = useState<Partial<Record<UpdateGroup, boolean>>>(() => ({ unchecked: !size("action") && !size("manual") }));
  const panelId = useId();
  const heading = cx("flex items-center gap-1 text-2xs font-medium text-faint", mobile ? "min-h-11 px-4" : "min-h-9");
  const section = (group: UpdateGroup, title?: string, collapsible = false) => {
    const count = size(group);
    if (!count) return null;
    const open = !collapsible || !!expanded[group];
    const id = `${panelId}-${group}`;
    return (
      <section aria-label={title ?? "更新"} className={mobile ? "mt-2" : "border-t border-line first:border-t-0"}>
        {collapsible ? (
          <button type="button" className={cx(heading, "w-full rounded transition-colors hover:text-fg")} aria-expanded={open} aria-controls={id}
            onClick={() => setExpanded((previous) => ({ ...previous, [group]: !open }))}>
            {title} <span className="tabular-nums">{count}</span>
            <ChevronRight aria-hidden className={cx("h-3 w-3 transition-transform", open && "rotate-90")} />
          </button>
        ) : title && <h3 className={heading}>{title}</h3>}
        <ul id={id} hidden={!open} className={cx("divide-y divide-line", mobile && "rounded-xl border border-line bg-panel px-4")}>
          {groups[group].map((row) => <DeviceRow key={row.key} row={row} />)}
          <ClientRows view={view} group={group} />
        </ul>
      </section>
    );
  };
  const impact = view.submitting ? "正在提交，请勿关闭页面" : view.updating || view.applicable ? "重启前会等待回复发完，期间服务短暂离线" : null;
  return (
    <div className={cx("flex min-h-0 flex-col", mobile ? "flex-1 bg-sunken" : "-m-4")}>
      <div className={cx("flex shrink-0 items-center justify-between gap-3", mobile ? "px-8 pt-2" : "px-4 pt-2")}>
        <p role="status" className="min-w-0 text-[13px] text-muted tabular-nums">{summary(view)}</p>
        <button type="button" className="icon-btn shrink-0" aria-label="重新检查" title="重新检查" disabled={view.checking || view.submitting} onClick={() => void checkUpdates()}>
          <RefreshCw aria-hidden className={cx("h-4 w-4", view.checking && SPIN)} strokeWidth={1.75} />
        </button>
      </div>
      <div className={cx("overflow-y-auto overscroll-contain px-4 pb-2", mobile ? "min-h-0 flex-1" : "max-h-[min(56vh,480px)]")}>
        {section("action")}
        {section("manual", "需手动更新")}
        {section("unchecked", "未检查", true)}
        {section("current", "已是最新", true)}
      </div>
      <div className={cx("flex shrink-0 gap-3 border-t border-line px-4 pt-3",
        mobile ? "flex-col bg-panel pb-[max(12px,env(safe-area-inset-bottom))]" : "items-center pb-3")}>
        <p aria-live="polite" className={cx("min-w-0 flex-1 text-2xs", view.submitting ? "text-warn" : "text-muted", !impact && mobile && "hidden")}>{impact}</p>
        <div className="flex shrink-0 gap-2">
          <button type="button" className={cx("btn-outline", mobile && "flex-1")} data-autofocus disabled={view.submitting} onClick={onClose}>关闭</button>
          {view.applicable > 0 && (
            <button type="button" className={cx("btn-primary", mobile && "flex-1")} disabled={view.submitting} onClick={() => void updateAll()}>
              全部更新（{view.applicable}）
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 常驻挂载一次：提交期间阻止关闭页面，弹窗关着时用提示告知结果 */
export function UpdatesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const view = useUpdates();
  const mobile = useMedia("(max-width: 767px)");
  const { submitting, updating } = view;
  useEffect(() => {
    if (!submitting) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [submitting]);
  const wasUpdating = useRef(updating);
  useEffect(() => {
    if (wasUpdating.current && !updating && !open && view.finished) toast(resultText(view), view.failed ? "error" : "ok");
    wasUpdating.current = updating;
  }, [updating, open, view]);
  const close = () => {
    if (submitting) return;
    acknowledgeUpdates();
    onClose();
  };
  return (
    <Modal open={open} onClose={close} title="更新" width={560} fullScreen={mobile}>
      <UpdatesPanel view={view} mobile={mobile} onClose={close} />
    </Modal>
  );
}
