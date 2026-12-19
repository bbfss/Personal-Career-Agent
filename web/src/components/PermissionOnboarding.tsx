import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, Check, Copy, RefreshCw } from "lucide-react";
import {
  platform,
  type DesktopPermissionGuide,
  type DesktopPermissionItem,
  type DesktopPermissionKey,
  type DesktopPermissionTarget,
} from "../core";
import { cx, Modal, Spinner, toast } from "../ui";

const OPEN_ONBOARDING_EVENT = "pca:open-permission-onboarding";
export const PERM_ONBOARDING_DISMISSED_KEY = "pca.perm_onboarding.dismissed_v1";
export const PERM_ONBOARDING_SEEN_KEY = "pca.perm_onboarding.seen_v1";

export function openPermissionOnboardingModal() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(OPEN_ONBOARDING_EVENT));
  }
}

export function platformDisplayName(raw: string): string {
  const s = (raw || "").toLowerCase();
  if (s.includes("darwin") || s.includes("mac")) return "macOS";
  if (s.includes("win")) return "Windows";
  if (s.includes("linux")) return "Linux";
  return raw || "桌面端";
}

/**
 * 工作台是否已「正式就绪」、可以自动弹出权限引导：
 * - 遥控模式（本机不跑服务端）：必须已登录，且已离开加载 / 空设备占位，落在可用页面；
 * - 本机模式：本机服务在线，且账号探测已结束（不在启动检查中途弹出）。
 */
export function permissionAutoOpenReady(i: {
  remoteOnly: boolean;
  signedIn: boolean;
  /** 遥控模式设备页仍在显示加载或「还没有可连接的 AI 服务端」 */
  placeholder: boolean;
  unknownDevice: boolean;
  hostPhase: string;
  session: string;
}): boolean {
  if (i.remoteOnly) return i.signedIn && !i.placeholder && !i.unknownDevice;
  return i.hostPhase === "online" && i.session !== "unknown";
}

export function shouldAutoOpenPermissionOnboarding(
  guide: DesktopPermissionGuide | null,
  opts: { seen: boolean; dismissedForever: boolean; sessionDismissed: boolean },
): boolean {
  if (!guide || opts.sessionDismissed) return false;
  if (guide.needsRestart) return true;
  if (opts.dismissedForever) return false;
  if (!guide.ready) return true;
  if (!opts.seen && guide.platform === "win32") return true;
  return false;
}

export function useDesktopPermissionGuide(opts?: { poll?: boolean }) {
  const poll = Boolean(opts?.poll);
  const p = platform();
  const available = Boolean(p.isDesktop && p.getDesktopPermissionGuide);
  const [guide, setGuide] = useState<DesktopPermissionGuide | null>(null);
  const [loading, setLoading] = useState(available);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const refresh = useCallback(async (force = false) => {
    const cur = platform();
    if (!cur.isDesktop || !cur.getDesktopPermissionGuide) return null;
    try {
      const next = await cur.getDesktopPermissionGuide(force);
      setGuide(next);
      return next;
    } catch {
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!available) {
      setLoading(false);
      return;
    }
    let alive = true;
    const cur = platform();
    void cur.getDesktopPermissionGuide?.(false).then((next) => {
      if (alive) {
        setGuide(next);
        setLoading(false);
      }
    }).catch(() => {
      if (alive) setLoading(false);
    });
    const off = cur.onDesktopPermissionGuide?.((next) => {
      if (alive) {
        setGuide(next);
        setLoading(false);
      }
    });
    const onFocus = () => {
      void cur.getDesktopPermissionGuide?.(false).then((next) => {
        if (alive && next) setGuide(next);
      }).catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      off?.();
      window.removeEventListener("focus", onFocus);
    };
  }, [available]);

  const shouldPoll = available && poll && Boolean(!guide || !guide.ready || guide.helperOpen);
  useEffect(() => {
    if (!shouldPoll) return;
    const timer = setInterval(() => {
      void refresh(false);
    }, 1500);
    return () => clearInterval(timer);
  }, [shouldPoll, refresh]);

  const openHelper = useCallback(async (target?: DesktopPermissionTarget) => {
    const cur = platform();
    setBusyAction(target || "helper");
    try {
      if (cur.openDesktopPermissionHelper) {
        const next = await cur.openDesktopPermissionHelper(target);
        setGuide(next);
        return next;
      }
      if (target && cur.openDesktopPermissionSettings) {
        const res = await cur.openDesktopPermissionSettings(target);
        if (!res.opened && res.message) toast(res.message, "error");
        return await refresh(true);
      }
      return null;
    } catch {
      toast("无法打开系统设置，请手动前往", "error");
      return null;
    } finally {
      setBusyAction(null);
    }
  }, [refresh]);

  const openSettings = useCallback(async (target: DesktopPermissionTarget) => {
    const cur = platform();
    if (!cur.openDesktopPermissionSettings) return;
    setBusyAction(target);
    try {
      const res = await cur.openDesktopPermissionSettings(target);
      if (!res.opened && res.message) {
        toast(res.message, "error");
      }
    } catch {
      toast("无法打开系统设置，请手动前往", "error");
    } finally {
      setBusyAction(null);
    }
  }, []);

  /**
   * 点「授权」：
   * - 新桌面端：先请求系统（macOS 辅助功能弹系统提示、录屏完成首次登记），再把返回的 guide 回写；
   * - 旧桌面端：退化为直达系统设置 + 底部浮条。
   */
  const requestPermission = useCallback(async (target: DesktopPermissionTarget) => {
    const cur = platform();
    if (cur.requestDesktopPermission) {
      setBusyAction(target);
      try {
        const res = await cur.requestDesktopPermission(target);
        if (res.guide) setGuide(res.guide);
        return res.guide;
      } catch {
        toast("无法触发系统授权，请手动前往设置", "error");
        return null;
      } finally {
        setBusyAction(null);
      }
    }
    return openHelper(target);
  }, [openHelper]);

  const revealApp = useCallback(async () => {
    const cur = platform();
    if (!cur.revealDesktopApp) return;
    const res = await cur.revealDesktopApp().catch(() => ({ ok: false }));
    if (!res.ok) toast("开发模式下无法定位应用", "error");
  }, []);

  const startDragApp = useCallback(() => {
    platform().startDesktopAppDrag?.();
  }, []);

  const relaunchApp = useCallback(async () => {
    const cur = platform();
    if (!cur.relaunchDesktopApp) return;
    setBusyAction("relaunch");
    try {
      await cur.relaunchDesktopApp();
    } catch {
      setBusyAction(null);
      toast("重启失败，请手动退出后重新打开", "error");
    }
  }, []);

  const closeHelper = useCallback(async () => {
    await platform().closeDesktopPermissionHelper?.().catch(() => {});
  }, []);

  return {
    available,
    guide,
    loading,
    busyAction,
    refresh,
    openHelper,
    openSettings,
    requestPermission,
    revealApp,
    startDragApp,
    relaunchApp,
    closeHelper,
  };
}

// ---------------------------------------------------------------- 文案：短名称 + 4~6 字用途

/** 各项权限的短名称与极短用途；旧版桌面端返回长标题时也以此为准 */
const ITEM_COPY: Record<DesktopPermissionKey, { name: string; use: string }> = {
  accessibility: { name: "辅助功能", use: "控制微信收发" },
  screen_recording: { name: "录屏与系统录音", use: "校验当前会话" },
  automation: { name: "自动化", use: "控制微信与系统界面" },
  uia_automation: { name: "UI 自动化", use: "读取微信界面" },
  wechat_installed: { name: "桌面微信", use: "本机收发消息" },
  display_session: { name: "图形会话", use: "X11 · XWayland" },
  atspi_accessibility: { name: "AT-SPI2", use: "读取微信界面" },
  x11_tools: { name: "xdotool · xclip", use: "切换窗口与粘贴" },
};

export function permissionItemName(item: DesktopPermissionItem) {
  return ITEM_COPY[item.key]?.name ?? item.title;
}
/** 已就绪显示固定用途；未就绪时若宿主给了极短原因（如「缺少 xclip」「未检测到」）就直接显示原因 */
export function permissionItemUse(item: DesktopPermissionItem) {
  const fixed = ITEM_COPY[item.key]?.use;
  if (item.status !== "granted" && item.description && item.description.length <= 24 && /^(缺少|未检测|需要)/.test(item.description)) return item.description;
  return fixed ?? item.description;
}

export function permissionTitle(guide: DesktopPermissionGuide) {
  return guide.platform === "darwin" ? "开启系统权限" : "运行环境检查";
}

/** 标题下的一行引导；正常待授权态不叠解释文案，仅在需要重启或 Linux 安装命令时提示 */
export function permissionLead(guide: DesktopPermissionGuide) {
  if (guide.needsRestart) return "已开启，重启一次即可生效";
  if (guide.ready) return "";
  if (guide.platform === "darwin" || guide.platform === "win32") return "";
  return "安装缺少的组件后重新检测";
}

export const firstMissingTarget = (guide: DesktopPermissionGuide) =>
  guide.items.find((i) => i.required && i.status !== "granted" && i.settingsTarget)?.settingsTarget;

// ---------------------------------------------------------------- 复用列表

/**
 * 权限 / 依赖清单。完整弹窗与渠道页共用：
 * - 未授权项整行可点：macOS 走「授权」——可弹窗的项直接触发系统提示，其余打开设置（并保留底部浮条兜底）；
 * - compact 时额外带一行标题（渠道页不另起弹窗标题）。
 */
export function DesktopPermissionPanel({
  guide,
  compact = false,
  busyAction = null,
  onRefresh,
  onOpenHelper,
  onRequest,
  onOpenSettings,
  onRelaunch,
  onOpenFullModal,
}: {
  guide: DesktopPermissionGuide;
  compact?: boolean;
  busyAction?: string | null;
  onRefresh: (force?: boolean) => Promise<unknown> | void;
  onOpenHelper: (target?: DesktopPermissionTarget) => Promise<unknown> | void;
  /** 点「授权」：触发系统提示，必要时再打开设置 */
  onRequest?: (target: DesktopPermissionTarget) => Promise<unknown> | void;
  onOpenSettings: (target: DesktopPermissionTarget) => Promise<unknown> | void;
  /** 兼容旧调用：拖拽与访达定位已移入置顶浮框 */
  onRevealApp?: () => Promise<unknown> | void;
  onStartDragApp?: () => void;
  onRelaunch?: () => Promise<unknown> | void;
  onOpenFullModal?: () => void;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const isMac = guide.platform === "darwin";
  const isWin = guide.platform === "win32";
  const isLinux = !isMac && !isWin;

  // Linux 多项共用同一条安装命令，只显示一次
  const command = useMemo(
    () => guide.items.find((i) => i.command && i.status !== "granted")?.command ?? "",
    [guide.items],
  );

  const copyCommand = async () => {
    try {
      await platform().clipboard.writeText(command);
      toast("已复制，粘贴到终端执行", "ok");
    } catch {
      toast("复制失败，请手动选中复制", "error");
    }
  };

  const recheck = async () => {
    setRefreshing(true);
    try {
      await onRefresh(true);
    } finally {
      setRefreshing(false);
    }
  };

  // macOS：点一次就触发系统授权（可弹窗的项直接弹系统提示），浮条作为兜底保留
  const go = (target: DesktopPermissionTarget) => {
    if (!guide.supportsFloatingHelper) {
      void onOpenSettings(target);
      return;
    }
    void (onRequest ?? onOpenHelper)(target);
  };

  const grantedCount = guide.items.filter((i) => i.status === "granted").length;

  return (
    <div className="flex w-full flex-col gap-2.5 text-left">
      {compact && (
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="text-[13px] font-medium text-fg">{permissionTitle(guide)}</span>
            <span className="font-mono text-2xs tabular-nums text-faint">{grantedCount}/{guide.items.length}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {guide.needsRestart && onRelaunch ? (
              <button type="button" className="btn-primary h-7 px-2.5 text-2xs" disabled={busyAction === "relaunch"} onClick={() => void onRelaunch()}>
                {busyAction === "relaunch" ? <Spinner /> : "重启生效"}
              </button>
            ) : (
              <button type="button" className="text-action" disabled={refreshing} onClick={() => void recheck()}>
                <RefreshCw className={cx("h-3 w-3", refreshing && "animate-spin")} aria-hidden />
                重新检测
              </button>
            )}
            {onOpenFullModal && (
              <button type="button" className="text-action" onClick={onOpenFullModal}>引导</button>
            )}
          </div>
        </div>
      )}

      <ul className="overflow-hidden rounded-xl border border-line/70 bg-panel [&>li+li]:border-t [&>li+li]:border-line/60">
        {guide.items.map((item, idx) => (
          <PermissionRow
            key={item.key}
            item={item}
            index={idx + 1}
            platformKind={isMac ? "mac" : isWin ? "win" : "linux"}
            needsRestart={guide.needsRestart}
            busy={!!item.settingsTarget && busyAction === item.settingsTarget}
            disabled={busyAction !== null}
            onGo={go}
          />
        ))}
      </ul>

      {isLinux && command && (
        <div className="flex items-center gap-1 rounded-md bg-sunken py-1 pl-2.5 pr-1">
          <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-fg [scrollbar-width:none]" translate="no" title={command}>
            {command}
          </code>
          <button type="button" className="btn-ghost h-7 shrink-0 px-2 text-2xs" onClick={() => void copyCommand()}>
            <Copy className="h-3 w-3" aria-hidden />
            复制
          </button>
        </div>
      )}

      {isWin && <p className="text-[11px] text-faint">请与微信以同等权限运行</p>}
    </div>
  );
}

function PermissionRow({
  item,
  index,
  platformKind,
  needsRestart,
  busy,
  disabled,
  onGo,
}: {
  item: DesktopPermissionItem;
  index: number;
  platformKind: "mac" | "win" | "linux";
  needsRestart: boolean;
  busy: boolean;
  disabled: boolean;
  onGo: (target: DesktopPermissionTarget) => void;
}) {
  const done = item.status === "granted";
  const pendingRestart = done && needsRestart && item.key === "screen_recording";
  const name = permissionItemName(item);
  // macOS 权限名已自明，不再在行内堆叠解释性备注；Windows / Linux 保留缺包或检测结果等状态信息
  const use = platformKind === "mac" ? "" : permissionItemUse(item);

  const mark = (
    <span
      aria-hidden
      className={cx(
        "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10.5px] font-medium tabular-nums",
        done ? "bg-ok-soft text-ok" : "border border-line text-muted",
      )}
    >
      {done ? <Check className="h-3 w-3" strokeWidth={2.5} /> : index}
    </span>
  );
  const text = (
    <span className="flex min-w-0 flex-1 items-baseline gap-2">
      <span className="shrink-0 text-sm font-medium text-fg">{name}</span>
      {use && <span className="truncate text-2xs text-faint">{use}</span>}
    </span>
  );

  // macOS 未授权：整行「授权」，自动跳转系统设置并同步弹出底部拖框浮条；Windows / Linux：右侧直达系统设置
  const target = item.settingsTarget;
  const rowClickable = platformKind === "mac" && !done && !!target;
  if (rowClickable) {
    return (
      <li>
        <button
          type="button"
          disabled={disabled}
          onClick={() => onGo(target!)}
          className="group flex min-h-11 w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-hover disabled:opacity-60"
        >
          {mark}
          {text}
          <span className="flex shrink-0 items-center gap-1 text-2xs font-medium text-primary-ink">
            {busy ? <Spinner /> : null}
            授权
            <ArrowRight className="h-3 w-3 transition-transform group-hover:translate-x-0.5" aria-hidden />
          </span>
        </button>
      </li>
    );
  }

  return (
    <li className="flex min-h-11 items-center gap-3 px-3.5 py-2.5">
      {mark}
      {text}
      {platformKind === "mac" ? (
        <span className={cx("shrink-0 text-2xs", pendingRestart ? "text-primary-ink" : "text-ok")}>{pendingRestart ? "待重启" : "已开启"}</span>
      ) : target && (platformKind === "win" || !done) ? (
        <button
          type="button"
          className="text-action shrink-0"
          disabled={disabled}
          onClick={() => onGo(target)}
          aria-label={`${name} 系统设置`}
        >
          系统设置
          <ArrowUpRight className="h-3 w-3" aria-hidden />
        </button>
      ) : done ? (
        <span className="shrink-0 text-2xs text-ok">已就绪</span>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------- 启动引导弹窗

/**
 * 桌面端启动权限引导。
 * - `ready`：工作台正式就绪（已登录 / 本机服务在线）后才允许自动弹出；手动打开不受限。
 * - `autoOpenDelayMs`：就绪后稍作过渡再弹，避免和工作台首帧抢视线。
 */
export function PermissionOnboardingModal({ ready = true, autoOpenDelayMs = 0 }: { ready?: boolean; autoOpenDelayMs?: number } = {}) {
  const [open, setOpen] = useState(false);
  const [sessionDismissed, setSessionDismissed] = useState(false);
  const [armed, setArmed] = useState(false);
  const [autoChecked, setAutoChecked] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const perm = useDesktopPermissionGuide({ poll: open });
  // 正在等待用户处理系统提示（如自动化的「允许/不允许」）的一项：授权后向前推进一次，避免同一项反复弹提示
  const [awaitingTarget, setAwaitingTarget] = useState<DesktopPermissionTarget | null>(null);
  const advancedFrom = useRef<DesktopPermissionTarget | null>(null);

  // 就绪后再「上膛」；就绪前离开（如退出登录）会取消计时
  useEffect(() => {
    if (!ready || armed) return;
    if (autoOpenDelayMs <= 0) {
      setArmed(true);
      return;
    }
    const t = setTimeout(() => setArmed(true), autoOpenDelayMs);
    return () => clearTimeout(t);
  }, [ready, armed, autoOpenDelayMs]);

  // 允许从设置页、渠道页或系统托盘主动唤起，不受自动弹出门控限制
  useEffect(() => {
    const onOpen = () => {
      setSessionDismissed(false);
      setOpen(true);
      void perm.refresh(true);
    };
    window.addEventListener(OPEN_ONBOARDING_EVENT, onOpen);
    const offIpc = platform().onOpenDesktopPermissionOnboarding?.(onOpen);
    return () => {
      window.removeEventListener(OPEN_ONBOARDING_EVENT, onOpen);
      offIpc?.();
    };
  }, [perm.refresh]);

  // 启动时按平台与授权状态决定是否展示引导（只判定一次）
  useEffect(() => {
    if (!armed || !perm.available || !perm.guide || autoChecked) return;
    setAutoChecked(true);
    const storage = platform().storage;
    const seen = storage.get(PERM_ONBOARDING_SEEN_KEY) === "1";
    const dismissedForever = storage.get(PERM_ONBOARDING_DISMISSED_KEY) === "1";
    if (shouldAutoOpenPermissionOnboarding(perm.guide, { seen, dismissedForever, sessionDismissed })) {
      setOpen(true);
    } else if (perm.guide.ready && !perm.guide.needsRestart && !seen) {
      storage.set(PERM_ONBOARDING_SEEN_KEY, "1");
    }
  }, [armed, perm.available, perm.guide, sessionDismissed, autoChecked]);

  // 刚授予录屏权限需要重启：温和地再提醒一次
  useEffect(() => {
    if (armed && perm.guide?.needsRestart && !sessionDismissed) setOpen(true);
  }, [armed, perm.guide?.needsRestart, sessionDismissed]);

  // 等待系统提示的那一项刚变为已授权：推进到下一项未授权目标（若底部浮条已开启，由主进程自动切到下一项设置栏目，避免重复跳转）
  useEffect(() => {
    if (!perm.guide || !awaitingTarget || perm.guide.helperOpen || advancedFrom.current === awaitingTarget) return;
    const cur = perm.guide.items.find((i) => i.settingsTarget === awaitingTarget);
    if (!cur || cur.status !== "granted") return;
    advancedFrom.current = awaitingTarget;
    setAwaitingTarget(null);
    const next = perm.guide.items.find((i) => i.required && i.status !== "granted" && i.settingsTarget);
    if (next?.settingsTarget) void requestTarget(next.settingsTarget);
  }, [perm.guide, awaitingTarget]);

  const requestTarget = useCallback(async (target: DesktopPermissionTarget) => {
    advancedFrom.current = null;
    setAwaitingTarget(target);
    return perm.requestPermission(target);
  }, [perm.requestPermission]);

  if (!perm.available || !perm.guide) return null;

  const guide = perm.guide;
  const isMac = guide.platform === "darwin";
  const markSeen = () => platform().storage.set(PERM_ONBOARDING_SEEN_KEY, "1");
  const close = () => {
    setSessionDismissed(true);
    setOpen(false);
    void perm.closeHelper();
  };
  const later = () => {
    if (guide.ready && !guide.needsRestart) markSeen();
    close();
  };
  const dismissForever = () => {
    markSeen();
    platform().storage.set(PERM_ONBOARDING_DISMISSED_KEY, "1");
    close();
    toast("可在「设置 → 通用」重新打开", "ok");
  };
  const finish = () => {
    markSeen();
    close();
  };
  const relaunch = async () => {
    markSeen();
    await perm.relaunchApp();
  };

  const recheck = async () => {
    setRechecking(true);
    try {
      await perm.refresh(true);
    } finally {
      setRechecking(false);
    }
  };

  const target = firstMissingTarget(guide);
  const lead = permissionLead(guide);

  let primary: { label: string; onClick: () => void; busy?: boolean } | null = null;
  if (guide.needsRestart) primary = { label: "重启生效", onClick: () => void relaunch(), busy: perm.busyAction === "relaunch" };
  else if (guide.ready) primary = { label: "完成", onClick: finish };
  else if (isMac && target) primary = { label: "授权", onClick: () => void requestTarget(target), busy: perm.busyAction !== null && perm.busyAction !== "relaunch" };
  else if (!isMac) primary = { label: "重新检测", onClick: () => void recheck(), busy: rechecking };

  return (
    <Modal open={open} onClose={later} title={permissionTitle(guide)} description={lead || undefined} width={400}>
      <div className="flex flex-col gap-3">
        <DesktopPermissionPanel
          guide={guide}
          busyAction={perm.busyAction}
          onRefresh={perm.refresh}
          onOpenHelper={perm.openHelper}
          onRequest={requestTarget}
          onOpenSettings={perm.openSettings}
          onRelaunch={relaunch}
        />
        {primary && (
          <button
            type="button"
            className="btn-primary h-11 w-full justify-center rounded-xl text-sm font-medium"
            data-autofocus
            disabled={primary.busy}
            onClick={primary.onClick}
          >
            {primary.busy ? <Spinner /> : primary.label}
          </button>
        )}
        <div className="flex items-center justify-between gap-2 pt-0.5">
          {!guide.ready ? (
            <button type="button" className="text-action" onClick={dismissForever}>不再提示</button>
          ) : <span />}
          {!(guide.ready && !guide.needsRestart) && (
            <button type="button" className="text-action" onClick={later}>稍后</button>
          )}
        </div>
      </div>
    </Modal>
  );
}
