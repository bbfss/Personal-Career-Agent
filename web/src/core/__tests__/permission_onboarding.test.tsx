// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { GateErrorBoundary, GateScreen } from "../../Gate";
import {
  DesktopPermissionPanel,
  openPermissionOnboardingModal,
  PERM_ONBOARDING_DISMISSED_KEY,
  PERM_ONBOARDING_SEEN_KEY,
  permissionAutoOpenReady,
  PermissionOnboardingModal,
  shouldAutoOpenPermissionOnboarding,
} from "../../components/PermissionOnboarding";
import {
  platform,
  setPlatform,
  type DesktopPermissionGuide,
  type DesktopPermissionTarget,
  type Platform,
} from "../platform";

function makePlatform(over: Partial<Platform> = {}): Platform {
  const mem = new Map<string, string>();
  return {
    storage: {
      get: (k) => mem.get(k) ?? null,
      set: (k, v) => void mem.set(k, v),
      remove: (k) => void mem.delete(k),
    },
    openEventStream: () => null,
    clipboard: { writeText: vi.fn(async () => {}) },
    isForeground: () => true,
    onForeground: () => () => {},
    ...over,
  };
}

// 旧版桌面端返回的长标题：前端应统一显示为短名称 + 极短用途
function macGuide(over: Partial<DesktopPermissionGuide> = {}): DesktopPermissionGuide {
  return {
    platform: "darwin",
    ready: false,
    needsRestart: false,
    appPath: "/Applications/ServiceAgent.app",
    canDragApp: true,
    supportsFloatingHelper: true,
    helperOpen: false,
    summary: "点击直达系统设置，拖入应用即可",
    items: [
      {
        key: "accessibility",
        title: "辅助功能（控制键盘与点击）",
        description: "用于安全切换目标微信会话并发送回复，不会读取系统密码或其他应用数据。",
        required: true,
        status: "missing",
        actionLabel: "前往设置",
        settingsTarget: "accessibility",
      },
      {
        key: "screen_recording",
        title: "录屏与系统录音（防发错联系人校验）",
        description: "仅在本地通过系统 OCR 核验当前微信会话标题，确保回复绝对不会发错人。",
        required: true,
        status: "missing",
        actionLabel: "前往设置",
        settingsTarget: "screen_recording",
      },
    ],
    ...over,
  };
}

function winGuide(over: Partial<DesktopPermissionGuide> = {}): DesktopPermissionGuide {
  return {
    platform: "win32",
    ready: true,
    needsRestart: false,
    appPath: "C:\\Program Files\\ServiceAgent\\ServiceAgent.exe",
    canDragApp: false,
    supportsFloatingHelper: false,
    helperOpen: false,
    summary: "请与微信以同等权限运行",
    items: [
      {
        key: "uia_automation",
        title: "UI 自动化",
        description: "读取微信界面",
        required: true,
        status: "granted",
        actionLabel: "系统设置",
        settingsTarget: "windows_accessibility",
        hint: "请与微信以同等权限运行",
      },
      {
        key: "wechat_installed",
        title: "桌面微信",
        description: "已安装 · Weixin.exe",
        required: false,
        status: "granted",
        actionLabel: "系统设置",
        settingsTarget: "windows_apps",
      },
    ],
    ...over,
  };
}

const LINUX_CMD = "sudo apt update && sudo apt install -y python3-pyatspi xdotool xclip";
function linuxGuide(over: Partial<DesktopPermissionGuide> = {}): DesktopPermissionGuide {
  return {
    platform: "linux",
    ready: false,
    needsRestart: false,
    appPath: null,
    canDragApp: false,
    supportsFloatingHelper: false,
    helperOpen: false,
    summary: "安装缺少的组件后重新检测",
    items: [
      { key: "display_session", title: "图形会话", description: "X11", required: true, status: "granted" },
      {
        key: "atspi_accessibility",
        title: "AT-SPI2",
        description: "缺少 python3-pyatspi",
        required: true,
        status: "missing",
        actionLabel: "系统设置",
        settingsTarget: "linux_accessibility",
        command: LINUX_CMD,
      },
      { key: "x11_tools", title: "xdotool · xclip", description: "缺少 xdotool、xclip", required: true, status: "missing", command: LINUX_CMD },
    ],
    ...over,
  };
}

const origPlatform = platform();
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  setPlatform(origPlatform);
});

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const buttons = (scope: ParentNode) => [...scope.querySelectorAll<HTMLButtonElement>("button")];
const btn = (scope: ParentNode, text: string) => buttons(scope).find((b) => b.textContent?.trim() === text || b.getAttribute("aria-label") === text);

describe("shouldAutoOpenPermissionOnboarding", () => {
  it("opens on macOS/Linux when missing permissions, stays silent when already ready, and prioritizes needsRestart", () => {
    expect(shouldAutoOpenPermissionOnboarding(null, { seen: false, dismissedForever: false, sessionDismissed: false })).toBe(false);
    expect(shouldAutoOpenPermissionOnboarding(macGuide(), { seen: false, dismissedForever: false, sessionDismissed: false })).toBe(true);
    expect(shouldAutoOpenPermissionOnboarding(macGuide(), { seen: false, dismissedForever: true, sessionDismissed: false })).toBe(false);
    expect(shouldAutoOpenPermissionOnboarding(macGuide({ ready: true }), { seen: false, dismissedForever: false, sessionDismissed: false })).toBe(false);
    expect(shouldAutoOpenPermissionOnboarding(macGuide({ ready: true, needsRestart: true }), { seen: true, dismissedForever: true, sessionDismissed: false })).toBe(true);
    expect(shouldAutoOpenPermissionOnboarding(winGuide(), { seen: false, dismissedForever: false, sessionDismissed: false })).toBe(true);
    expect(shouldAutoOpenPermissionOnboarding(winGuide(), { seen: true, dismissedForever: false, sessionDismissed: false })).toBe(false);
    expect(shouldAutoOpenPermissionOnboarding(linuxGuide(), { seen: true, dismissedForever: false, sessionDismissed: false })).toBe(true);
  });
});

describe("permissionAutoOpenReady (only after signing in and entering the workspace)", () => {
  const base = { remoteOnly: true, signedIn: true, placeholder: false, unknownDevice: false, hostPhase: "online", session: "ok" };
  it("remote-control mode requires an account and a real workspace page", () => {
    expect(permissionAutoOpenReady(base)).toBe(true);
    expect(permissionAutoOpenReady({ ...base, signedIn: false })).toBe(false);
    expect(permissionAutoOpenReady({ ...base, placeholder: true })).toBe(false);
    expect(permissionAutoOpenReady({ ...base, unknownDevice: true })).toBe(false);
  });
  it("local agent mode waits for the local service and the account probe", () => {
    const local = { ...base, remoteOnly: false, signedIn: false };
    expect(permissionAutoOpenReady(local)).toBe(true); // 本机模式账号可选
    expect(permissionAutoOpenReady({ ...local, session: "unknown" })).toBe(false);
    expect(permissionAutoOpenReady({ ...local, hostPhase: "connecting" })).toBe(false);
    expect(permissionAutoOpenReady({ ...local, session: "unauthorized" })).toBe(true);
  });
});

describe("PermissionOnboardingModal", () => {
  it("renders nothing in browser mode (non-desktop)", async () => {
    setPlatform(makePlatform({ isDesktop: false }));
    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });
    expect(dialog()).toBeNull();
  });

  it("does not auto-open before the workspace is ready, opens once ready (after the transition delay), and manual open is never gated", async () => {
    setPlatform(makePlatform({ isDesktop: true, getDesktopPermissionGuide: vi.fn(async () => macGuide()) }));
    await act(async () => {
      root.render(<PermissionOnboardingModal ready={false} autoOpenDelayMs={30} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(dialog()).toBeNull();

    // 登录 / 进入工作台后：过渡后才弹出
    await act(async () => {
      root.render(<PermissionOnboardingModal ready autoOpenDelayMs={30} />);
    });
    expect(dialog()).toBeNull();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain("开启系统权限");
  });

  it("can still be opened manually from settings / tray while auto-open is gated", async () => {
    setPlatform(makePlatform({ isDesktop: true, getDesktopPermissionGuide: vi.fn(async () => macGuide()) }));
    await act(async () => {
      root.render(<PermissionOnboardingModal ready={false} />);
    });
    expect(dialog()).toBeNull();
    await act(async () => {
      openPermissionOnboardingModal();
    });
    expect(dialog()).not.toBeNull();
  });

  it("macOS: minimal rows jump straight to settings + floating drag helper, short footnote, relaunch and persistent dismiss", async () => {
    const guideListeners = new Set<(g: DesktopPermissionGuide) => void>();
    let currentGuide = macGuide();
    const emitGuide = (next: DesktopPermissionGuide) => {
      currentGuide = next;
      for (const fn of guideListeners) fn(next);
    };
    const openDesktopPermissionHelper = vi.fn(async (_target?: DesktopPermissionTarget) => {
      const next = { ...currentGuide, helperOpen: true };
      emitGuide(next);
      return next;
    });
    const requestDesktopPermission = vi.fn(async (target: DesktopPermissionTarget) => ({
      nativePrompted: true,
      openedSettings: false,
      granted: false,
      guide: currentGuide,
      requested: target,
    }));
    const closeDesktopPermissionHelper = vi.fn(async () => {});
    const relaunchDesktopApp = vi.fn(async () => {});

    const p = makePlatform({
      isDesktop: true,
      getDesktopPermissionGuide: vi.fn(async () => currentGuide),
      openDesktopPermissionHelper,
      requestDesktopPermission,
      closeDesktopPermissionHelper,
      relaunchDesktopApp,
      onDesktopPermissionGuide: (cb) => {
        guideListeners.add(cb);
        return () => { guideListeners.delete(cb); };
      },
    });
    setPlatform(p);

    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });

    const dlg = dialog()!;
    expect(dlg).not.toBeNull();
    const text = dlg.textContent ?? "";
    expect(text).toContain("开启系统权限");
    expect(text).toContain("辅助功能");
    expect(text).toContain("录屏与系统录音");
    // 去冗余备注与解释性长文案（与登录页极简风格保持一致）
    expect(text).not.toContain("控制微信收发");
    expect(text).not.toContain("校验当前会话");
    expect(text).not.toContain("点「授权」后按系统提示允许");
    expect(text).not.toContain("旧条目");
    expect(text).not.toContain("防发错联系人校验");
    expect(text).not.toContain("不会读取系统密码");
    expect(dlg.querySelector(".bg-warn-soft, [class*='bg-warn-soft']")).toBeNull();
    expect(dlg.querySelector('[draggable="true"]')).toBeNull();

    // 点击任一未授权整行：先触发系统授权（可弹窗的项直接弹系统提示），浮条保留为兜底。
    // 旧版桌面端带回的长标签（如「前往设置」）在行内一律显示统一的「授权」
    const screenRow = buttons(dlg).find((b) => b.textContent?.includes("录屏与系统录音"))!;
    expect(screenRow.textContent).not.toContain("前往设置");
    await click(screenRow);
    expect(requestDesktopPermission).toHaveBeenLastCalledWith("screen_recording");
    // 底部单一主按钮：授权首个未授权项
    await click(btn(dlg, "授权")!);
    expect(requestDesktopPermission).toHaveBeenLastCalledWith("accessibility");

    // 不再提示：持久化并关闭，同时收起浮框
    await click(btn(dlg, "不再提示")!);
    expect(p.storage.get(PERM_ONBOARDING_DISMISSED_KEY)).toBe("1");
    expect(closeDesktopPermissionHelper).toHaveBeenCalled();
    expect(dialog()).toBeNull();

    // 仍可从设置 / 托盘手动打开
    await act(async () => {
      openPermissionOnboardingModal();
    });
    expect(dialog()).not.toBeNull();

    // 两项均已开启但需重启：单一主按钮「重启生效」
    await act(async () => {
      emitGuide(macGuide({ ready: true, needsRestart: true, items: macGuide().items.map((i) => ({ ...i, status: "granted" as const })) }));
    });
    const relaunchDlg = dialog()!;
    expect(relaunchDlg.textContent).toContain("已开启，重启一次即可生效");
    expect(relaunchDlg.textContent).toContain("待重启");
    expect(relaunchDlg.textContent).not.toContain("已有旧条目");
    await click(btn(relaunchDlg, "重启生效")!);
    expect(relaunchDesktopApp).toHaveBeenCalledTimes(1);
    expect(p.storage.get(PERM_ONBOARDING_SEEN_KEY)).toBe("1");
  });

  it("Windows: two short rows, one-line parity note, direct settings link, done", async () => {
    const openDesktopPermissionSettings = vi.fn(async () => ({ opened: true }));
    const p = makePlatform({
      isDesktop: true,
      getDesktopPermissionGuide: vi.fn(async () => winGuide()),
      openDesktopPermissionSettings,
    });
    setPlatform(p);

    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });

    const dlg = dialog()!;
    expect(dlg.textContent).toContain("运行环境检查");
    expect(dlg.textContent).toContain("UI 自动化");
    expect(dlg.textContent).toContain("桌面微信");
    expect(dlg.textContent).toContain("请与微信以同等权限运行");
    expect(dlg.textContent).not.toContain("不再提示");

    await click(btn(dlg, "UI 自动化 系统设置")!);
    expect(openDesktopPermissionSettings).toHaveBeenCalledWith("windows_accessibility");

    await click(btn(dlg, "完成")!);
    expect(p.storage.get(PERM_ONBOARDING_SEEN_KEY)).toBe("1");
    expect(dialog()).toBeNull();
  });

  it("Linux: three short rows, single compact copyable command and live re-check", async () => {
    const writeText = vi.fn(async () => {});
    const openDesktopPermissionSettings = vi.fn(async () => ({ opened: true }));
    let current = linuxGuide();
    const getDesktopPermissionGuide = vi.fn(async (force?: boolean) => {
      if (force) {
        current = linuxGuide({ ready: true, items: linuxGuide().items.map((i) => ({ ...i, status: "granted" as const, command: undefined })) });
      }
      return current;
    });
    setPlatform(makePlatform({ isDesktop: true, clipboard: { writeText }, getDesktopPermissionGuide, openDesktopPermissionSettings }));

    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });

    const dlg = dialog()!;
    expect(dlg.textContent).toContain("运行环境检查");
    expect(dlg.textContent).toContain("图形会话");
    expect(dlg.textContent).toContain("AT-SPI2");
    expect(dlg.textContent).toContain("xdotool · xclip");
    expect(dlg.textContent).toContain("缺少 xdotool、xclip");
    // 多项共用的安装命令只出现一次
    const codes = dlg.querySelectorAll("code");
    expect(codes.length).toBe(1);
    expect(codes[0].textContent).toBe(LINUX_CMD);

    await click(btn(dlg, "复制")!);
    expect(writeText).toHaveBeenCalledWith(LINUX_CMD);

    await click(btn(dlg, "AT-SPI2 系统设置")!);
    expect(openDesktopPermissionSettings).toHaveBeenCalledWith("linux_accessibility");

    await click(btn(dlg, "重新检测")!);
    expect(getDesktopPermissionGuide).toHaveBeenCalledWith(true);
    expect(dlg.querySelectorAll("code").length).toBe(0);
    expect(btn(dlg, "完成")).toBeTruthy();
  });
});

describe("PermissionOnboardingModal · macOS 顺序授权", () => {
  // 真实桌面端返回的 actionLabel 就是「授权」
  const withLabels = (g: DesktopPermissionGuide): DesktopPermissionGuide => ({
    ...g,
    items: g.items.map((i) => ({ ...i, actionLabel: "授权" })),
  });

  it("授权成功后自动推进到下一项，不再靠浮条拖动；全部完成即就绪", async () => {
    const guideListeners = new Set<(g: DesktopPermissionGuide) => void>();
    let currentGuide = withLabels(
      macGuide({
        items: macGuide().items.map((i) =>
          i.key === "accessibility" ? { ...i, status: "missing" as const } : { ...i, status: "granted" as const },
        ),
      }),
    );
    const emitGuide = (next: DesktopPermissionGuide) => {
      currentGuide = next;
      for (const fn of guideListeners) fn(next);
    };
    const requestDesktopPermission = vi.fn(async (target: DesktopPermissionTarget) => {
      // 模拟用户在系统「允许/不允许」弹窗里点了允许：当前项随即变为已授权，其余保持原状
      emitGuide(
        withLabels({
          ...currentGuide,
          ready: true,
          items: currentGuide.items.map((i) => (i.settingsTarget === target ? { ...i, status: "granted" as const } : i)),
        }),
      );
      return { nativePrompted: true, openedSettings: false, granted: true, guide: currentGuide, requested: target };
    });
    setPlatform(
      makePlatform({
        isDesktop: true,
        getDesktopPermissionGuide: vi.fn(async () => currentGuide),
        requestDesktopPermission,
        onDesktopPermissionGuide: (cb) => {
          guideListeners.add(cb);
          return () => { guideListeners.delete(cb); };
        },
      }),
    );

    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });
    const dlg = dialog()!;
    expect(dlg.textContent).toContain("辅助功能");
    await click(btn(dlg, "授权")!);
    expect(requestDesktopPermission).toHaveBeenCalledTimes(1);
    expect(requestDesktopPermission).toHaveBeenLastCalledWith("accessibility");
    // 全部就绪：主按钮变成完成，不再请求任何权限
    await act(async () => {});
    expect(btn(dialog()!, "完成")).toBeTruthy();
    expect(requestDesktopPermission).toHaveBeenCalledTimes(1);
  });

  it("被拒绝（status 仍为 missing）不自动跳转，避免反复弹系统提示", async () => {
    const requestDesktopPermission = vi.fn(async (target: DesktopPermissionTarget) => ({
      nativePrompted: true,
      openedSettings: true,
      granted: false,
      guide: macGuide({ items: macGuide().items.map((i) => ({ ...i, actionLabel: "授权" })) }),
      requested: target,
    }));
    setPlatform(makePlatform({ isDesktop: true, getDesktopPermissionGuide: vi.fn(async () => macGuide({ items: macGuide().items.map((i) => ({ ...i, actionLabel: "授权" })) })), requestDesktopPermission }));
    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });
    await click(btn(dialog()!, "授权")!);
    await act(async () => {});
    expect(requestDesktopPermission).toHaveBeenCalledTimes(1);
    expect(requestDesktopPermission).toHaveBeenLastCalledWith("accessibility");
  });

  it("旧桌面端没有 requestDesktopPermission：整行退化为浮条兜底", async () => {
    const openDesktopPermissionHelper = vi.fn(async () => macGuide({ helperOpen: true }));
    setPlatform(makePlatform({ isDesktop: true, getDesktopPermissionGuide: vi.fn(async () => macGuide()), openDesktopPermissionHelper }));
    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });
    await click(buttons(dialog()!).find((b) => b.textContent?.includes("辅助功能"))!);
    expect(openDesktopPermissionHelper).toHaveBeenCalledWith("accessibility");
  });

  it("单步闭环：辅助功能授权完成后不自动抢跳下一项，待用户再点「授权」才跳转录屏", async () => {
    const guideListeners = new Set<(g: DesktopPermissionGuide) => void>();
    let currentGuide = withLabels(macGuide({ helperOpen: false }));
    const emitGuide = (next: DesktopPermissionGuide) => {
      currentGuide = next;
      for (const fn of guideListeners) fn(next);
    };
    const requestDesktopPermission = vi.fn(async (target: DesktopPermissionTarget) => {
      // 主进程打开系统设置后同步弹出底部拖框浮条（helperOpen: true）
      const opened = withLabels({ ...currentGuide, helperOpen: true });
      emitGuide(opened);
      return { nativePrompted: true, openedSettings: true, granted: false, guide: opened, requested: target };
    });
    setPlatform(
      makePlatform({
        isDesktop: true,
        getDesktopPermissionGuide: vi.fn(async () => currentGuide),
        requestDesktopPermission,
        onDesktopPermissionGuide: (cb) => {
          guideListeners.add(cb);
          return () => { guideListeners.delete(cb); };
        },
      }),
    );

    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });
    await click(btn(dialog()!, "授权")!);
    expect(requestDesktopPermission).toHaveBeenCalledTimes(1);
    expect(requestDesktopPermission).toHaveBeenLastCalledWith("accessibility");

    // 用户拖入完成辅助功能授权，主进程关闭浮条（helperOpen: false）并回到主窗口；前端不自动连跳录屏
    await act(async () => {
      emitGuide(
        withLabels({
          ...currentGuide,
          helperOpen: false,
          items: currentGuide.items.map((i) =>
            i.key === "accessibility" ? { ...i, status: "granted" as const } : i,
          ),
        }),
      );
    });
    expect(requestDesktopPermission).toHaveBeenCalledTimes(1);

    // 用户再点一次主按钮「授权」：此时自动对准下一项「录屏与系统录音」
    await click(btn(dialog()!, "授权")!);
    expect(requestDesktopPermission).toHaveBeenCalledTimes(2);
    expect(requestDesktopPermission).toHaveBeenLastCalledWith("screen_recording");
  });

  it("GateScreen 开机权限页从异步空状态加载出 guide 时不触发 Hooks 顺序崩溃", async () => {
    let resolveGuide!: (g: DesktopPermissionGuide) => void;
    const pending = new Promise<DesktopPermissionGuide>((resolve) => {
      resolveGuide = resolve;
    });
    const requestDesktopPermission = vi.fn(async (target: DesktopPermissionTarget) => ({
      nativePrompted: true,
      openedSettings: true,
      granted: false,
      guide: withLabels(macGuide({ helperOpen: true })),
      requested: target,
    }));
    setPlatform(
      makePlatform({
        isDesktop: true,
        getDesktopPermissionGuide: vi.fn(() => pending),
        requestDesktopPermission,
      }),
    );

    await act(async () => {
      root.render(
        <GateErrorBoundary>
          <GateScreen gate={{ s: "desktop-permissions" }} mode="local" email="test@example.com" />
        </GateErrorBoundary>,
      );
    });
    expect(host.textContent).toContain("开启系统权限");

    await act(async () => {
      resolveGuide(withLabels(macGuide()));
      await pending;
    });
    expect(host.textContent).not.toContain("加载失败");
    expect(host.textContent).toContain("辅助功能");
    expect(btn(host, "授权")).toBeTruthy();
  });
});

describe("DesktopPermissionPanel compact (channel page)", () => {
  it("renders a terse header with progress, row-level jump and a quiet link to the full guide", async () => {
    setPlatform(makePlatform({ isDesktop: true }));
    const onOpenHelper = vi.fn();
    const onOpenFullModal = vi.fn();
    const guide = macGuide({ items: macGuide().items.map((i) => (i.key === "screen_recording" ? { ...i, status: "granted" as const } : i)) });
    await act(async () => {
      root.render(
        <DesktopPermissionPanel compact guide={guide} onRefresh={vi.fn()} onOpenHelper={onOpenHelper} onOpenSettings={vi.fn()} onOpenFullModal={onOpenFullModal} />,
      );
    });
    expect(host.textContent).toContain("开启系统权限");
    expect(host.textContent).toContain("1/2");
    expect(host.textContent).toContain("已开启");
    await click(buttons(host).find((b) => b.textContent?.includes("辅助功能"))!);
    expect(onOpenHelper).toHaveBeenCalledWith("accessibility");
    await click(btn(host, "引导")!);
    expect(onOpenFullModal).toHaveBeenCalled();
  });
});
