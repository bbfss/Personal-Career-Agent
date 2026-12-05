// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
        hint: "旧条目先点「-」移除再拖入",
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
    const closeDesktopPermissionHelper = vi.fn(async () => {});
    const relaunchDesktopApp = vi.fn(async () => {});

    const p = makePlatform({
      isDesktop: true,
      getDesktopPermissionGuide: vi.fn(async () => currentGuide),
      openDesktopPermissionHelper,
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
    expect(text).toContain("点击直达系统设置，拖入应用即可");
    expect(text).toContain("辅助功能");
    expect(text).toContain("控制微信收发");
    expect(text).toContain("录屏与系统录音");
    expect(text).toContain("校验当前会话");
    expect(text).toContain("已有旧条目请先点「-」移除再拖入");
    // 去长文案 / 去勋章 / 去告警套娃
    expect(text).not.toContain("防发错联系人校验");
    expect(text).not.toContain("不会读取系统密码");
    expect(dlg.querySelector(".bg-warn-soft, [class*='bg-warn-soft']")).toBeNull();
    expect(dlg.querySelector('[draggable="true"]')).toBeNull();

    // 点击任一未授权整行：直达对应系统设置 + 弹出右侧置顶拖拽浮框
    const screenRow = buttons(dlg).find((b) => b.textContent?.includes("录屏与系统录音"))!;
    expect(screenRow.textContent).toContain("前往设置");
    await click(screenRow);
    expect(openDesktopPermissionHelper).toHaveBeenLastCalledWith("screen_recording");

    // 底部单一主按钮：打开系统设置（首个未授权项）
    await click(btn(dlg, "打开系统设置")!);
    expect(openDesktopPermissionHelper).toHaveBeenLastCalledWith("accessibility");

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
