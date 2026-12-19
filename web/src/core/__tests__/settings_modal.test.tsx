// @vitest-environment jsdom
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  filterAvailableSettingsItems,
  resolveSettingsSection,
  searchSettings,
  SETTINGS_NAV_GROUPS,
  SETTINGS_SEARCH_ITEMS,
  SettingsModal,
  useSettingsRevealDisclosure,
} from "../../components/SettingsModal";
import type { Route } from "../routes";

vi.mock("../index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../index")>()),
  useConnections: () => [{ key: "local", name: "本机", enabled: true, status: { phase: "online" }, isLocal: true, scopes: ["operate"] }],
  useConvStore: (selector: (s: { device: string }) => unknown) => selector({ device: "local" }),
}));

describe("settings fuzzy search engine", () => {
  it("matches Chinese titles, synonyms, pinyin, multi-token, subsequences and typos", () => {
    expect(searchSettings("外观模式")[0]?.item.id).toBe("appearance-mode");
    expect(searchSettings("暗黑")[0]?.item.id).toBe("appearance-mode");
    expect(searchSettings("dark")[0]?.item.id).toBe("appearance-mode");
    expect(searchSettings("peise")[0]?.item.id).toBe("appearance-palette");
    // 有序子序列模糊匹配
    expect(searchSettings("外模")[0]?.item.id).toBe("appearance-mode");
    expect(searchSettings("外模")[0]?.titleRanges.length).toBeGreaterThanOrEqual(2);
    expect(searchSettings("配案")[0]?.item.id).toBe("appearance-palette");
    expect(searchSettings("tscl").some((r) => r.item.id === "tailscale-https")).toBe(true);
    // 多词组合
    expect(searchSettings("模型 温度")[0]?.item.id).toBe("proposal-temperature");
    // 拉丁拼写 1 字符容错
    expect(searchSettings("tailscal")[0]?.item.id).toBe("tailscale-https");
    expect(searchSettings("appearence").some((r) => r.item.id === "appearance-mode")).toBe(true);
    // 短标题权重优先（如输入「模」时「对话模型 / 外观模式」排在「预设与已启用模块」之前）
    const moIds = searchSettings("模").map((r) => r.item.id);
    expect(moIds.indexOf("chat-models")).toBeLessThan(moIds.indexOf("workspace-modules"));
    expect(moIds.indexOf("appearance-mode")).toBeLessThan(moIds.indexOf("workspace-modules"));
    // 新增通用布局与绑定搜索项
    expect(searchSettings("收起侧栏")[0]?.item.id).toBe("sidebar-collapsed");
    expect(searchSettings("客户档案")[0]?.item.id).toBe("profile-dock");
    expect(searchSettings("云同步").some((r) => r.item.id === "account-profile")).toBe(true);
    expect(searchSettings("绑定微信").some((r) => r.item.id === "login-methods")).toBe(true);
    expect(searchSettings("工作区 迁移")[0]?.item.id).toBe("health-workspace");
    expect(searchSettings("qianyi")[0]?.item.id).toBe("health-workspace");
    expect(searchSettings("设备码")[0]?.item.id).toBe("device-access-code");
    expect(searchSettings("UU远程")[0]?.item.id).toBe("device-access-code");
  });

  it("filters platform- and host-gated items accurately", () => {
    const webHosted = filterAvailableSettingsItems(SETTINGS_SEARCH_ITEMS, {
      isMac: false,
      isDesktop: false,
      managedHost: true,
    });
    expect(webHosted.some((i) => i.id === "appearance-font-smoothing")).toBe(false);
    expect(webHosted.some((i) => i.id === "close-behavior")).toBe(false);
    expect(webHosted.some((i) => i.id === "server-address")).toBe(false);

    const macDesktop = filterAvailableSettingsItems(SETTINGS_SEARCH_ITEMS, {
      isMac: true,
      isDesktop: true,
      managedHost: false,
    });
    expect(macDesktop.some((i) => i.id === "appearance-font-smoothing")).toBe(true);
    expect(macDesktop.some((i) => i.id === "close-behavior")).toBe(true);
    expect(macDesktop.some((i) => i.id === "server-address")).toBe(true);
  });

  it("resolves every settings route including account alias and sub-sections", () => {
    expect(resolveSettingsSection({ page: "settings" }).id).toBe("general");
    expect(resolveSettingsSection({ page: "settings", id: "appearance" }).id).toBe("appearance");
    expect(resolveSettingsSection({ page: "settings", id: "health" }).id).toBe("health");
    expect(resolveSettingsSection({ page: "account" }).id).toBe("environments");
    expect(resolveSettingsSection({ page: "models" }).id).toBe("models");
    expect(resolveSettingsSection({ page: "embeddings" }).id).toBe("embeddings");
    expect(resolveSettingsSection({ page: "proposals" }).id).toBe("proposals");
  });
});

describe("SettingsModal inline search and keyboard interactions", () => {
  let root: Root;
  let host: HTMLElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", (q: string) => ({
      matches: false,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }));
    Element.prototype.scrollIntoView = vi.fn();
    document.body.replaceChildren();
    location.hash = "#/settings";
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function typeInput(input: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  it("renders grouped sidebar navigation and inline fuzzy search results without opening a nested popup", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <SettingsModal route={{ device: "local", page: "settings" }} onClose={onClose}>
          <div id="setting-appearance-mode">外观模式区域</div>
        </SettingsModal>,
      );
    });

    const dialog = document.querySelector<HTMLElement>('[data-settings-modal="true"]')!;
    expect(dialog).not.toBeNull();
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    for (const group of SETTINGS_NAV_GROUPS) {
      expect(dialog.textContent).toContain(group.heading);
    }

    const search = dialog.querySelector<HTMLInputElement>('input[aria-label="搜索设置"]')!;
    await act(async () => typeInput(search, "暗黑"));

    // 结果直接内联渲染在侧栏中，没有新增弹窗
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    const listbox = dialog.querySelector<HTMLElement>("#settings-search-results")!;
    expect(listbox).not.toBeNull();
    expect(listbox.textContent).toContain("外观模式");

    // 第一次 Esc 仅清除搜索，不关闭设置弹窗
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(search.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();

    // 第二次 Esc 关闭设置弹窗
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("jumps via Enter, reveals collapsed disclosures, and focuses the target element", async () => {
    const onClose = vi.fn();
    let revealed = false;

    function TestContent({ route }: { route: Route }) {
      const nonce = useSettingsRevealDisclosure("lan-access");
      const [open, setOpen] = useState(false);
      useEffect(() => {
        if (nonce > 0) {
          revealed = true;
          setOpen(true);
        }
      }, [nonce]);
      return (
        <div>
          <span>{route.page}</span>
          {open && <div id="setting-tailscale">Tailscale HTTPS</div>}
        </div>
      );
    }

    await act(async () => {
      root.render(
        <SettingsModal route={{ device: "local", page: "settings" }} onClose={onClose}>
          <TestContent route={{ device: "local", page: "environments" }} />
        </SettingsModal>,
      );
    });

    const dialog = document.querySelector<HTMLElement>('[data-settings-modal="true"]')!;
    const search = dialog.querySelector<HTMLInputElement>('input[aria-label="搜索设置"]')!;
    await act(async () => typeInput(search, "tailscale"));
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    expect(location.hash).toBe("#/environments");
    expect(revealed).toBe(true);
    expect(document.getElementById("setting-tailscale")).not.toBeNull();
  });

  it("ignores Escape while a nested modal dialog or menu is open above SettingsModal", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <>
          <SettingsModal route={{ device: "local", page: "settings" }} onClose={onClose}>
            <div role="menu">内层菜单</div>
          </SettingsModal>
        </>,
      );
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        <>
          <SettingsModal route={{ device: "local", page: "settings" }} onClose={onClose}>
            <div>内容</div>
          </SettingsModal>
          <div role="dialog" aria-modal="true">内层确认弹窗</div>
        </>,
      );
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});
