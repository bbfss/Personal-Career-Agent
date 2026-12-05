// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import {
  openPermissionOnboardingModal,
  PERM_ONBOARDING_DISMISSED_KEY,
  PERM_ONBOARDING_SEEN_KEY,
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

function macGuide(over: Partial<DesktopPermissionGuide> = {}): DesktopPermissionGuide {
  return {
    platform: "darwin",
    ready: false,
    needsRestart: false,
    appPath: "/Applications/ServiceAgent.app",
    canDragApp: true,
    supportsFloatingHelper: true,
    helperOpen: false,
    summary: "只需把右侧置顶浮框里的 ServiceAgent 图标拖进系统设置列表，即可一步完成授权。",
    items: [
      {
        key: "accessibility",
        title: "辅助功能（控制键盘与点击）",
        description: "用于安全切换目标微信会话并发送回复。",
        required: true,
        status: "missing",
        actionLabel: "前往辅助功能设置",
        settingsTarget: "accessibility",
        hint: "若列表里已有旧的 ServiceAgent，先选中点左下角「-」移除再拖入。",
      },
      {
        key: "screen_recording",
        title: "录屏与系统录音（防发错联系人校验）",
        description: "仅用于本地 OCR 核验当前微信会话标题。",
        required: true,
        status: "missing",
        actionLabel: "前往录屏权限设置",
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
    summary: "Windows 无需手动拖拽授权，确认微信与 ServiceAgent 同权限运行即可直接连接。",
    items: [
      {
        key: "uia_automation",
        title: "Windows 无障碍与 UI 自动化（UIA）",
        description: "已内置 Windows 官方 UIA 自动化组件，无需手动弹窗授权。",
        required: true,
        status: "granted",
        actionLabel: "打开 Windows 辅助功能设置",
        settingsTarget: "windows_accessibility",
        hint: "请让 ServiceAgent 与桌面微信保持相同权限级别运行。",
      },
      {
        key: "wechat_installed",
        title: "本机官方桌面版微信",
        description: "已检测到微信客户端（Weixin.exe）。",
        required: false,
        status: "granted",
        actionLabel: "查看已安装应用",
        settingsTarget: "windows_apps",
      },
    ],
    ...over,
  };
}

function linuxGuide(over: Partial<DesktopPermissionGuide> = {}): DesktopPermissionGuide {
  const cmd = "sudo apt update && sudo apt install -y python3-pyatspi xdotool xclip";
  return {
    platform: "linux",
    ready: false,
    needsRestart: false,
    appPath: null,
    canDragApp: false,
    supportsFloatingHelper: false,
    helperOpen: false,
    summary: "请先安装缺少的无障碍依赖与窗口工具，安装后点击「重新检测」即可立即生效。",
    items: [
      {
        key: "display_session",
        title: "桌面图形会话（X11 / XWayland）",
        description: "已检测到标准 X11 桌面会话。",
        required: true,
        status: "granted",
      },
      {
        key: "atspi_accessibility",
        title: "AT-SPI2 无障碍服务（python3-pyatspi）",
        description: "缺少 python3-pyatspi。",
        required: true,
        status: "missing",
        actionLabel: "打开系统无障碍设置",
        settingsTarget: "linux_accessibility",
        command: cmd,
      },
      {
        key: "x11_tools",
        title: "窗口与剪贴板工具（xdotool / xclip）",
        description: "缺少 xdotool、xclip。",
        required: true,
        status: "missing",
        command: cmd,
      },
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

describe("PermissionOnboardingModal", () => {
  it("renders nothing in browser mode (non-desktop)", async () => {
    setPlatform(makePlatform({ isDesktop: false }));
    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("drives macOS floating drag-to-grant helper, inline drag, reveal, live status update, relaunch, and persistent dismiss", async () => {
    const guideListeners = new Set<(g: DesktopPermissionGuide) => void>();
    const openListeners = new Set<() => void>();
    let currentGuide = macGuide();
    const emitGuide = (next: DesktopPermissionGuide) => {
      currentGuide = next;
      for (const fn of guideListeners) fn(next);
    };

    const getDesktopPermissionGuide = vi.fn(async () => currentGuide);
    const openDesktopPermissionHelper = vi.fn(async (_target?: DesktopPermissionTarget) => {
      const next = { ...currentGuide, helperOpen: true };
      emitGuide(next);
      return next;
    });
    const closeDesktopPermissionHelper = vi.fn(async () => {});
    const revealDesktopApp = vi.fn(async () => ({ ok: true }));
    const startDesktopAppDrag = vi.fn();
    const relaunchDesktopApp = vi.fn(async () => {});

    const p = makePlatform({
      isDesktop: true,
      getDesktopPermissionGuide,
      openDesktopPermissionHelper,
      closeDesktopPermissionHelper,
      revealDesktopApp,
      startDesktopAppDrag,
      relaunchDesktopApp,
      onDesktopPermissionGuide: (cb) => {
        guideListeners.add(cb);
        return () => { guideListeners.delete(cb); };
      },
      onOpenDesktopPermissionOnboarding: (cb) => {
        openListeners.add(cb);
        return () => { openListeners.delete(cb); };
      },
    });
    setPlatform(p);

    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });

    const dlg = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dlg).not.toBeNull();
    expect(dlg.textContent).toContain("开始前准备：macOS 系统权限引导");
    expect(dlg.textContent).toContain("辅助功能（控制键盘与点击）");
    expect(dlg.textContent).toContain("录屏与系统录音（防发错联系人校验）");

    // Clicking primary button launches System Settings + floating drag helper
    const helperBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("去系统设置开启权限（弹出拖拽框）"),
    )!;
    await click(helperBtn);
    expect(openDesktopPermissionHelper).toHaveBeenCalledWith("accessibility");

    // Inline drag card triggers native startDrag
    const dragCard = dlg.querySelector<HTMLElement>('[draggable="true"]')!;
    expect(dragCard).not.toBeNull();
    await act(async () => {
      dragCard.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
    });
    expect(startDesktopAppDrag).toHaveBeenCalledTimes(1);

    // Reveal in Finder fallback button
    const revealBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("在访达中显示应用"),
    )!;
    await click(revealBtn);
    expect(revealDesktopApp).toHaveBeenCalledTimes(1);

    // Dismiss forever persists flag and closes modal
    const dismissBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("暂不使用本机微信，不再提示"),
    )!;
    await click(dismissBtn);
    expect(p.storage.get(PERM_ONBOARDING_DISMISSED_KEY)).toBe("1");
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Can still be reopened manually from Settings or Tray
    await act(async () => {
      openPermissionOnboardingModal();
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // Live grant of both permissions with needsRestart shows 1-click relaunch button
    await act(async () => {
      emitGuide(
        macGuide({
          ready: true,
          needsRestart: true,
          items: macGuide().items.map((item) => ({ ...item, status: "granted" as const })),
        }),
      );
    });
    const relaunchDlg = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const relaunchBtn = [...relaunchDlg.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("立即重启 ServiceAgent 使权限生效"),
    )!;
    expect(relaunchBtn).toBeTruthy();
    await click(relaunchBtn);
    expect(relaunchDesktopApp).toHaveBeenCalledTimes(1);
    expect(p.storage.get(PERM_ONBOARDING_SEEN_KEY)).toBe("1");
  });

  it("shows Windows first-run readiness & privilege parity check and opens Windows accessibility settings", async () => {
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

    const dlg = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dlg.textContent).toContain("开始前准备：Windows 环境与权限检查");
    expect(dlg.textContent).toContain("Windows 无障碍与 UI 自动化（UIA）");
    expect(dlg.textContent).toContain("保持相同权限级别");

    const settingsBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("打开 Windows 辅助功能设置"),
    )!;
    await click(settingsBtn);
    expect(openDesktopPermissionSettings).toHaveBeenCalledWith("windows_accessibility");

    const doneBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("完成，开始使用"),
    )!;
    await click(doneBtn);
    expect(p.storage.get(PERM_ONBOARDING_SEEN_KEY)).toBe("1");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("shows Linux missing AT-SPI2/X11 dependencies with single deduplicated copyable command and live re-check", async () => {
    const writeText = vi.fn(async () => {});
    const openDesktopPermissionSettings = vi.fn(async () => ({ opened: true }));
    let current = linuxGuide();
    const getDesktopPermissionGuide = vi.fn(async (force?: boolean) => {
      if (force) {
        current = linuxGuide({
          ready: true,
          summary: "Linux 无障碍与桌面工具均已就绪。",
          items: linuxGuide().items.map((item) => ({ ...item, status: "granted" as const, command: undefined })),
        });
      }
      return current;
    });

    setPlatform(
      makePlatform({
        isDesktop: true,
        clipboard: { writeText },
        getDesktopPermissionGuide,
        openDesktopPermissionSettings,
      }),
    );

    await act(async () => {
      root.render(<PermissionOnboardingModal />);
    });

    const dlg = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dlg.textContent).toContain("开始前准备：Linux 无障碍与依赖检查");
    // Shared install command should appear once, not duplicated per item
    expect(dlg.querySelectorAll("pre").length).toBe(1);

    const copyBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("复制安装命令"),
    )!;
    await click(copyBtn);
    expect(writeText).toHaveBeenCalledWith("sudo apt update && sudo apt install -y python3-pyatspi xdotool xclip");

    const linuxSettingsBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("打开系统无障碍设置"),
    )!;
    await click(linuxSettingsBtn);
    expect(openDesktopPermissionSettings).toHaveBeenCalledWith("linux_accessibility");

    const recheckBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("我已开启，重新检测"),
    )!;
    await click(recheckBtn);
    expect(getDesktopPermissionGuide).toHaveBeenCalledWith(true);
    expect(dlg.textContent).toContain("完成，开始使用");
  });
});
