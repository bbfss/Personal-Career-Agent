import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  FolderOpen,
  GripVertical,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import {
  platform,
  type DesktopPermissionGuide,
  type DesktopPermissionItem,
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
      toast("无法打开系统设置，请手动前往系统偏好设置", "error");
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
      toast("无法直接打开系统设置，请手动打开", "error");
    } finally {
      setBusyAction(null);
    }
  }, []);

  const revealApp = useCallback(async () => {
    const cur = platform();
    if (!cur.revealDesktopApp) return;
    const res = await cur.revealDesktopApp().catch(() => ({ ok: false }));
    if (!res.ok) toast("当前为开发运行模式，打包安装包后支持在访达定位应用", "error");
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
      toast("重启失败，请手动退出后重新打开 ServiceAgent", "error");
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
    revealApp,
    startDragApp,
    relaunchApp,
    closeHelper,
  };
}

function statusPill(item: DesktopPermissionItem, needsRestart: boolean) {
  if (item.status === "granted") {
    if (item.key === "screen_recording" && needsRestart) {
      return { label: "已开启 · 待重启", cls: "bg-primary-soft text-primary-ink" };
    }
    return { label: "已就绪", cls: "bg-ok-soft text-ok" };
  }
  if (item.status === "attention") {
    return { label: item.required ? "建议确认" : "未检测到", cls: "bg-warn-soft text-warn" };
  }
  return { label: "待开启", cls: "bg-warn-soft text-warn" };
}

export function DesktopPermissionPanel({
  guide,
  compact = false,
  busyAction = null,
  onRefresh,
  onOpenHelper,
  onOpenSettings,
  onRevealApp,
  onStartDragApp,
  onRelaunch,
  onOpenFullModal,
}: {
  guide: DesktopPermissionGuide;
  compact?: boolean;
  busyAction?: string | null;
  onRefresh: (force?: boolean) => Promise<unknown> | void;
  onOpenHelper: (target?: DesktopPermissionTarget) => Promise<unknown> | void;
  onOpenSettings: (target: DesktopPermissionTarget) => Promise<unknown> | void;
  onRevealApp?: () => Promise<unknown> | void;
  onStartDragApp?: () => void;
  onRelaunch?: () => Promise<unknown> | void;
  onOpenFullModal?: () => void;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const isMac = guide.platform === "darwin";
  const firstMissing = guide.items.find((i) => i.required && i.status !== "granted");

  // 合并 Linux 多项共用的同一条安装命令，避免界面重复贴出两遍
  const sharedCommand = useMemo(() => {
    const cmds = guide.items.map((i) => i.command).filter((c): c is string => Boolean(c));
    return cmds.length > 0 ? cmds[0] : "";
  }, [guide.items]);

  const copyCommand = async (cmd: string) => {
    try {
      await platform().clipboard.writeText(cmd);
      toast("已复制安装命令，请在终端粘贴执行后点击「重新检测」", "ok");
    } catch {
      toast("复制失败，请手动选中命令复制", "error");
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh(true);
    } finally {
      setRefreshing(false);
    }
  };

  const title = isMac
    ? !guide.ready
      ? "需要开启「ServiceAgent」macOS 系统权限"
      : guide.needsRestart
        ? "系统权限已开启，重启后立即生效"
        : "macOS 系统权限已全部就绪"
    : guide.platform === "win32"
      ? guide.ready
        ? "Windows 运行环境与权限已就绪"
        : "Windows 运行环境检查"
      : guide.ready
        ? "Linux 无障碍与桌面依赖已就绪"
        : "需要准备 Linux 无障碍与窗口依赖";

  return (
    <div
      className={cx(
        "flex w-full flex-col gap-3 rounded-lg border p-3.5 text-left",
        !guide.ready
          ? "border-warn/35 bg-warn-soft/50"
          : guide.needsRestart
            ? "border-primary/30 bg-primary-soft/40"
            : "border-ok/30 bg-ok-soft/45",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          {!guide.ready ? (
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />
          ) : guide.needsRestart ? (
            <RotateCw className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
          ) : (
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-fg">
              <span>{title}</span>
              <span className="rounded bg-panel/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted ring-1 ring-line">
                {platformDisplayName(guide.platform)}
              </span>
            </div>
            <p className="mt-0.5 text-2xs leading-relaxed text-muted">{guide.summary}</p>
          </div>
        </div>
        {compact && onOpenFullModal && (
          <button type="button" className="btn-ghost shrink-0 text-2xs" onClick={onOpenFullModal}>
            详细引导
          </button>
        )}
      </div>

      {/* macOS 核心一步到位引导：点击直接跳到对应系统设置 + 右侧弹出置顶拖拽框 */}
      {isMac && !guide.ready && (
        <div className="flex flex-col gap-2.5 rounded-lg border border-primary/25 bg-panel p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-medium text-fg">
                {guide.helperOpen ? "拖拽悬浮框已在屏幕右侧置顶显示" : "推荐：直达系统设置 + 弹出置顶拖拽框"}
              </div>
              <p className="mt-0.5 text-2xs text-muted">
                点击按钮会自动跳到对应设置页并在旁侧浮出 ServiceAgent 图标，直接拖进左侧授权列表松手即可。
              </p>
            </div>
            <button
              type="button"
              className="btn-primary shrink-0"
              disabled={busyAction !== null}
              onClick={() => void onOpenHelper(firstMissing?.settingsTarget ?? "accessibility")}
            >
              {busyAction && busyAction !== "relaunch" ? <Spinner /> : <ExternalLink className="h-3.5 w-3.5" />}
              {guide.helperOpen ? "重新定位拖拽浮框" : "去系统设置开启权限（弹出拖拽框）"}
            </button>
          </div>

          {!compact && guide.canDragApp && onStartDragApp && (
            <div
              draggable
              role="button"
              tabIndex={0}
              aria-label="按住拖拽 ServiceAgent.app 到 macOS 系统设置授权列表"
              onDragStart={(e) => {
                e.preventDefault();
                onStartDragApp();
              }}
              className="flex cursor-grab items-center justify-between gap-3 rounded-lg border border-dashed border-primary/50 bg-primary-soft/35 px-3 py-2.5 transition-colors hover:bg-primary-soft/60 active:cursor-grabbing"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <GripVertical className="h-4 w-4 shrink-0 text-primary" aria-hidden />
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-fg">ServiceAgent.app</div>
                  <div className="truncate text-2xs text-muted">也可直接按住此卡片，拖进系统设置的授权列表</div>
                </div>
              </div>
              <span className="shrink-0 rounded-md bg-panel px-2 py-0.5 text-[11px] font-medium text-primary-ink ring-1 ring-primary/25">
                按住拖拽
              </span>
            </div>
          )}
        </div>
      )}

      {/* 权限 / 依赖清单 */}
      <ul className="flex flex-col gap-2">
        {guide.items.map((item) => {
          const pill = statusPill(item, guide.needsRestart);
          const done = item.status === "granted";
          return (
            <li
              key={item.key}
              className="flex flex-col gap-1.5 rounded-md border border-line bg-panel px-3 py-2.5 text-2xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {done ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-ok" aria-hidden />
                  ) : (
                    <AlertTriangle className="h-4 w-4 shrink-0 text-warn" aria-hidden />
                  )}
                  <span className="font-medium text-fg">{item.title}</span>
                  <span className={cx("rounded px-1.5 py-0.5 text-[10px] font-medium", pill.cls)}>
                    {pill.label}
                  </span>
                </div>
                {item.settingsTarget && (
                  <button
                    type="button"
                    className={done ? "btn-ghost h-7 px-2 text-2xs" : "btn-outline h-7 px-2.5 text-2xs"}
                    disabled={busyAction !== null}
                    onClick={() => {
                      if (guide.supportsFloatingHelper) {
                        void onOpenHelper(item.settingsTarget);
                      } else {
                        void onOpenSettings(item.settingsTarget!);
                      }
                    }}
                  >
                    <ExternalLink className="h-3 w-3" />
                    {item.actionLabel || "打开设置"}
                  </button>
                )}
              </div>
              <p className="pl-6 text-muted">{item.description}</p>
              {!compact && item.hint && (
                <p className="pl-6 text-[11px] text-faint">{item.hint}</p>
              )}
            </li>
          );
        })}
      </ul>

      {/* Linux 一键复制安装命令 */}
      {sharedCommand && (
        <div className="flex flex-col gap-1.5 rounded-md border border-line bg-panel p-2.5 text-2xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-fg">在终端执行以下命令安装缺少的组件：</span>
            <button
              type="button"
              className="btn-outline h-7 px-2.5 text-2xs"
              onClick={() => void copyCommand(sharedCommand)}
            >
              <Copy className="h-3 w-3" />
              复制安装命令
            </button>
          </div>
          <pre
            className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-sunken px-2.5 py-2 font-mono text-[11px] text-fg"
            translate="no"
          >
            {sharedCommand}
          </pre>
        </div>
      )}

      {/* 底部操作栏：重启生效 / 访达定位 / 重新检测 */}
      <div className="flex flex-wrap items-center gap-2">
        {guide.needsRestart && onRelaunch && (
          <button
            type="button"
            className="btn-primary"
            disabled={busyAction === "relaunch"}
            onClick={() => void onRelaunch()}
          >
            {busyAction === "relaunch" ? <Spinner /> : <RotateCw className="h-3.5 w-3.5" />}
            立即重启 ServiceAgent 使权限生效
          </button>
        )}
        <button
          type="button"
          className="btn-outline"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw className={cx("h-3.5 w-3.5", refreshing && "animate-spin")} />
          {guide.ready ? "重新检测" : "我已开启，重新检测"}
        </button>
        {isMac && guide.appPath && onRevealApp && (
          <button type="button" className="btn-ghost" onClick={() => void onRevealApp()}>
            <FolderOpen className="h-3.5 w-3.5" />
            在访达中显示应用
          </button>
        )}
      </div>
    </div>
  );
}

/** 桌面端启动权限引导弹窗：启动时自动检测 macOS / Windows / Linux 权限与依赖，并支持随时从设置或托盘重新打开 */
export function PermissionOnboardingModal() {
  const [open, setOpen] = useState(false);
  const [sessionDismissed, setSessionDismissed] = useState(false);
  const perm = useDesktopPermissionGuide({ poll: open });
  const autoChecked = useRef(false);

  // 允许从设置页或系统托盘主动唤起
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

  // 启动时按平台与授权状态自动决定是否展示引导
  useEffect(() => {
    if (!perm.available || !perm.guide || autoChecked.current) return;
    autoChecked.current = true;
    const storage = platform().storage;
    const seen = storage.get(PERM_ONBOARDING_SEEN_KEY) === "1";
    const dismissedForever = storage.get(PERM_ONBOARDING_DISMISSED_KEY) === "1";
    if (shouldAutoOpenPermissionOnboarding(perm.guide, { seen, dismissedForever, sessionDismissed })) {
      setOpen(true);
    } else if (perm.guide.ready && !perm.guide.needsRestart && !seen) {
      storage.set(PERM_ONBOARDING_SEEN_KEY, "1");
    }
  }, [perm.available, perm.guide, sessionDismissed]);

  // 如果原本在会话中已关闭，但用户刚授予了录屏权限触发 needsRestart，再次温和提醒重启
  useEffect(() => {
    if (perm.guide?.needsRestart && !sessionDismissed) {
      setOpen(true);
    }
  }, [perm.guide?.needsRestart, sessionDismissed]);

  if (!perm.available || !perm.guide) return null;

  const guide = perm.guide;
  const markSeen = () => {
    platform().storage.set(PERM_ONBOARDING_SEEN_KEY, "1");
  };

  const dismissThisSession = () => {
    if (guide.ready && !guide.needsRestart) markSeen();
    setSessionDismissed(true);
    setOpen(false);
    void perm.closeHelper();
  };

  const dismissForever = () => {
    markSeen();
    platform().storage.set(PERM_ONBOARDING_DISMISSED_KEY, "1");
    setSessionDismissed(true);
    setOpen(false);
    void perm.closeHelper();
    toast("已关闭启动权限提醒，可随时在「设置 → 通用」中重新打开", "ok");
  };

  const finish = () => {
    markSeen();
    setSessionDismissed(true);
    setOpen(false);
    void perm.closeHelper();
  };

  const modalTitle =
    guide.platform === "darwin"
      ? "开始前准备：macOS 系统权限引导"
      : guide.platform === "win32"
        ? "开始前准备：Windows 环境与权限检查"
        : "开始前准备：Linux 无障碍与依赖检查";

  return (
    <Modal open={open} onClose={dismissThisSession} title={modalTitle} width={540}>
      <div className="flex flex-col gap-4">
        <DesktopPermissionPanel
          guide={guide}
          busyAction={perm.busyAction}
          onRefresh={perm.refresh}
          onOpenHelper={perm.openHelper}
          onOpenSettings={perm.openSettings}
          onRevealApp={perm.revealApp}
          onStartDragApp={perm.startDragApp}
          onRelaunch={async () => {
            markSeen();
            await perm.relaunchApp();
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
          {!guide.ready ? (
            <button type="button" className="btn-ghost text-2xs text-muted" onClick={dismissForever}>
              暂不使用本机微信，不再提示
            </button>
          ) : (
            <span className="text-2xs text-faint">可随时在「设置 → 通用」或托盘菜单再次检查</span>
          )}
          <div className="flex items-center gap-2">
            {guide.ready && !guide.needsRestart ? (
              <button type="button" className="btn-primary" onClick={finish}>
                完成，开始使用
              </button>
            ) : (
              <button type="button" className="btn-outline" onClick={dismissThisSession}>
                稍后再说
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
