// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Tools from "../../pages/Tools";
import type { ChannelAccount } from "../types";

const driver = {
  id: "wechat-channel", channel_type: "wechat", name: "微信", implemented: true,
  account_count: 3, config_schema: [{ name: "base_url", label: "MimicWX 服务地址", type: "string", required: true }],
  capabilities: { qr_login: true }, configured_instances: [{ id: "wx-new", name: "微信实例 2" }],
};
const account = (id: string, name: string, status: ChannelAccount["status"]): ChannelAccount => ({
  id, name, driver: driver.id, driver_name: driver.name, channel_type: "wechat", icon: "",
  enabled: status !== "disabled", builtin: false, status, config_schema: [], config: {}, auth: "none",
  capabilities: driver.capabilities as ChannelAccount["capabilities"], webhook_path: null, error: null,
  login_state: { status, updated_at: 0 },
});
const connected = account("wx-a", "主账号", "connected");
const disabled = account("wx-b", "备用账号", "disabled");
const disconnected = account("wx-c", "测试账号", "disconnected");
const created = account("wx-new", "新账号", "qr_pending");
const client = {
  createChannel: vi.fn(), enableChannel: vi.fn(), disableChannel: vi.fn(), deleteChannel: vi.fn(),
  channelLoginChallenge: vi.fn(), channelLoginAction: vi.fn(), loginChannel: vi.fn(), base: () => "", absUrl: (url: string) => url,
};
const conn = {
  key: "peer", name: "VPS", enabled: true, canOperate: true, platform: "linux", scopes: ["operate"],
  status: { phase: "online" }, client, generation: 1, media: { param: () => null },
};
const reload = vi.fn();
let accounts: ChannelAccount[];
let configuredInstances = driver.configured_instances;
let canInstall = false;
vi.mock("../index", async (importOriginal) => ({
  ...await importOriginal<typeof import("../index")>(),
  useDeviceKey: () => conn.key, useDeviceConn: () => conn, useClient: () => client,
  useConnections: () => [conn], useDeviceAgents: () => ({}), useConn: () => conn,
}));
vi.mock("../../management", () => ({ useChannels: () => ({ accounts, drivers: [{ ...driver, configured_instances: configuredInstances, can_install: canInstall }], reload }) }));

let root: Root;
let main: HTMLElement;
const render = (routeId?: string) => act(async () => { root.render(<Tools section="channels" routeId={routeId} />); });
const click = (button: HTMLButtonElement) => act(async () => { button.click(); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  document.body.replaceChildren();
  location.hash = "";
  main = document.body.appendChild(document.createElement("main"));
  root = createRoot(main);
  accounts = [connected, disabled, disconnected];
  configuredInstances = driver.configured_instances;
  canInstall = false;
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("uses status buttons and confirms deletion on the selected host", async () => {
  await render();
  for (const [id, status] of [["wx-a", "enabled"], ["wx-b", "off"], ["wx-c", "disconnected"]]) {
    const card = main.querySelector(`a[href="#/d/peer/channels/${id}"]`)?.closest("li");
    expect(card?.classList.contains(`channel-card-${status}`)).toBe(true);
  }
  expect(main.querySelector('[role="switch"]')).toBeNull();
  await click(main.querySelector('[aria-label="已连接，点击停用 主账号"]')!);
  await click(main.querySelector('[aria-label="已停用，点击启用 备用账号"]')!);
  expect(client.disableChannel).toHaveBeenCalledWith("wx-a");
  expect(client.enableChannel).toHaveBeenCalledWith("wx-b");
  await click(main.querySelector('[aria-label="删除 测试账号"]')!);
  expect(client.deleteChannel).not.toHaveBeenCalled();
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === "确认删除");
  await click(confirm!);
  expect(client.deleteChannel).toHaveBeenCalledWith("wx-c");
});

it("opens the scan dialog for a newly created remote channel and renders its QR", async () => {
  client.createChannel.mockImplementation(async () => {
    accounts = [...accounts, created];
    return created;
  });
  client.channelLoginChallenge.mockResolvedValue({ qr_payload: "http://weixin.qq.com/x/mock" });
  await render();
  await click(main.querySelector("header .btn-primary")!);
  const form = document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
  expect(form.textContent).toContain("VPS");
  expect(form.textContent).toContain("微信实例 2");
  expect(form.querySelector('[name="base_url"]')).toBeNull();
  const name = form.querySelector<HTMLInputElement>('input[name="name"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, created.name);
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(client.createChannel).toHaveBeenCalledWith({ driver: driver.id, name: created.name, enabled: true, configured_instance: "wx-new" });
  expect(location.hash).toBe("#/d/peer/channels/wx-new");
  await render(created.id);
  expect(client.channelLoginChallenge).toHaveBeenCalledWith("wx-new");
  expect(document.querySelector('[role="dialog"] [aria-label="微信登录二维码"]')).not.toBeNull();
});


it("explains an unprovisioned host and reserves manual addresses for the manual setup mode", async () => {
  configuredInstances = [];
  await render();
  await click(main.querySelector("header .btn-primary")!);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("这台设备尚未准备好微信自动安装");
  expect(dialog.querySelector('input[name="base_url"]')).toBeNull();
  expect(dialog.querySelector<HTMLButtonElement>(".btn-primary")?.disabled).toBe(true);
  expect(dialog.querySelector('a[href="#/d/peer/channels/wx-a"]')).not.toBeNull();
  const manual = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "手动配置实例");
  await click(manual!);
  expect(dialog.querySelector('input[name="base_url"]')).not.toBeNull();
});

it("requests automatic installation by name and confirms cancellation from the scan dialog", async () => {
  canInstall = true;
  configuredInstances = [];
  client.createChannel.mockImplementation(async () => {
    const managed = { ...created, managed_instance: true };
    accounts = [...accounts, managed];
    return managed;
  });
  client.channelLoginChallenge.mockResolvedValue({ qr_payload: "http://weixin.qq.com/x/mock" });
  await render();
  await click(main.querySelector("header .btn-primary")!);
  const form = document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
  expect(form.querySelector('input[name="base_url"]')).toBeNull();
  const name = form.querySelector<HTMLInputElement>('input[name="name"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, created.name);
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(form.textContent).not.toContain("创建后立即启用");
  expect(form.querySelector<HTMLButtonElement>(".btn-primary")?.textContent).toBe("安装并扫码登录");
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(client.createChannel).toHaveBeenCalledWith({ driver: driver.id, name: created.name, enabled: true, managed_instance: true });
  await render(created.id);
  const modalButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find((button) => button.textContent === label)!;
  await click(modalButton("取消安装"));
  expect(client.deleteChannel).not.toHaveBeenCalled();
  await click(modalButton("确认删除"));
  expect(client.deleteChannel).toHaveBeenCalledWith(created.id);
});

const managed = { ...account("wx-m", "托管微信", "connecting"), managed_instance: true };
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const dialogButton = (label: string) => [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const openLogin = async (acc: ChannelAccount = managed) => {
  accounts = [...accounts, acc];
  await render(acc.id);
  const login = [...main.querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent === "扫码登录")!;
  await click(login);
};

describe("managed WeChat login dialog", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => {
    expect(document.body.textContent).not.toContain("微信登录窗口");
    vi.useRealTimers();
  });

  it("keeps polling while a connecting instance is still starting", async () => {
    client.channelLoginChallenge.mockResolvedValue({ stage: "starting", status: "connecting" });
    await openLogin();
    expect(dialog().textContent).toContain("安装微信");
    expect(dialog().querySelector('[role="status"]')?.textContent).toBe("正在启动微信实例…");
    const calls = client.channelLoginChallenge.mock.calls.length;
    await advance(2000);
    expect(client.channelLoginChallenge.mock.calls.length).toBe(calls + 1);
    expect(client.channelLoginChallenge).toHaveBeenLastCalledWith("wx-m");
    expect(dialogButton("取消安装")).toBeDefined();
  });

  it("renders the QR, then the phone confirmation step", async () => {
    client.channelLoginChallenge
      .mockResolvedValueOnce({ stage: "qr_ready", qr_payload: "http://weixin.qq.com/x/mock" })
      .mockResolvedValue({ stage: "confirm_on_phone" });
    await openLogin();
    expect(dialog().querySelector('[aria-label="微信登录二维码"]')).not.toBeNull();
    await advance(2500);
    expect(dialog().querySelector('[aria-label="微信登录二维码"]')).toBeNull();
    expect(dialog().textContent).toContain("已扫码，请在手机微信确认登录");
  });

  it("refreshes an expired QR", async () => {
    client.channelLoginChallenge.mockResolvedValue({ stage: "qr_expired", actions: ["refresh_qr"] });
    client.channelLoginAction.mockResolvedValue({ stage: "qr_ready", qr_payload: "http://weixin.qq.com/x/new" });
    await openLogin();
    expect(dialog().textContent).toContain("二维码已过期");
    await click(dialogButton("刷新二维码")!);
    expect(client.channelLoginAction).toHaveBeenCalledWith("wx-m", "refresh_qr");
    expect(dialog().querySelector('[aria-label="微信登录二维码"]')).not.toBeNull();
  });

  it("offers quick login for a remembered account", async () => {
    client.channelLoginChallenge.mockResolvedValue({ stage: "quick_login", nickname: "小王", actions: ["quick_login", "switch_to_qr"] });
    client.channelLoginAction.mockResolvedValue({ stage: "confirm_on_phone" });
    await openLogin();
    expect(dialog().textContent).toContain("登录「小王」");
    expect(dialogButton("换个账号扫码")).toBeDefined();
    await click(dialogButton("在手机上确认")!);
    expect(client.channelLoginAction).toHaveBeenCalledWith("wx-m", "quick_login");
  });

  it("shows WeChat's rejection text and rescans", async () => {
    const notice = "当前登录环境异常，为了你的账号安全，暂时不能登录。";
    client.channelLoginChallenge.mockResolvedValue({ stage: "risk_notice", notice, actions: ["dismiss_notice", "switch_to_qr"] });
    client.channelLoginAction.mockResolvedValue({ stage: "qr_ready", qr_payload: "http://weixin.qq.com/x/new" });
    await openLogin();
    expect(dialog().textContent).toContain("登录被微信拒绝");
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(notice);
    expect(dialogButton("我知道了")).toBeUndefined();
    await click(dialogButton("重新扫码")!);
    expect(client.channelLoginAction).toHaveBeenCalledWith("wx-m", "switch_to_qr");
  });

  it("reloads the account while syncing and once connected", async () => {
    client.channelLoginChallenge
      .mockResolvedValueOnce({ stage: "syncing", status: "connecting" })
      .mockResolvedValue({ stage: "connected", status: "connected" });
    await openLogin();
    expect(dialog().textContent).toContain("已登录，正在连接消息数据库…");
    expect(dialogButton("取消安装")).toBeUndefined();
    const reloads = reload.mock.calls.length;
    await advance(2500);
    expect(reload.mock.calls.length).toBeGreaterThan(reloads);
    expect(dialog().querySelector('[role="status"]')?.textContent).toBe("微信已连接");
    const calls = client.channelLoginChallenge.mock.calls.length;
    await advance(5000);
    expect(client.channelLoginChallenge.mock.calls.length).toBe(calls);
    await click(dialogButton("完成")!);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("ignores a stale poll that resolves after a newer login action", async () => {
    let resolveStalePoll!: (val: { stage: "qr_expired"; actions: ["refresh_qr"] }) => void;
    client.channelLoginChallenge
      .mockResolvedValueOnce({ stage: "qr_expired", actions: ["refresh_qr"] })
      .mockImplementationOnce(() => new Promise((r) => { resolveStalePoll = r; }));
    client.channelLoginAction.mockResolvedValueOnce({ stage: "qr_ready", qr_payload: "http://weixin.qq.com/x/fresh" });
    await openLogin();
    await advance(5000);
    await click(dialogButton("刷新二维码")!);
    expect(dialog().querySelector('[aria-label="微信登录二维码"]')).not.toBeNull();
    await act(async () => {
      resolveStalePoll({ stage: "qr_expired", actions: ["refresh_qr"] });
      await Promise.resolve();
    });
    expect(dialog().querySelector('[aria-label="微信登录二维码"]')).not.toBeNull();
  });
  it("pauses polling during an in-flight action so polls cannot drop the action result", async () => {
    let resolveAction!: (val: { stage: "qr_ready"; qr_payload: string }) => void;
    client.channelLoginChallenge.mockResolvedValue({ stage: "qr_expired", actions: ["refresh_qr"] });
    client.channelLoginAction.mockImplementationOnce(() => new Promise((r) => { resolveAction = r; }));
    await openLogin();
    const pollsBefore = client.channelLoginChallenge.mock.calls.length;
    await click(dialogButton("刷新二维码")!);
    await advance(5000);
    expect(client.channelLoginChallenge.mock.calls.length).toBe(pollsBefore);
    await act(async () => {
      resolveAction({ stage: "qr_ready", qr_payload: "http://weixin.qq.com/x/after-action" });
      await Promise.resolve();
    });
    expect(dialog().querySelector('[aria-label="微信登录二维码"]')).not.toBeNull();
  });
});

it("shows the desktop login window link only when novnc_url is configured", async () => {
  const preconfigured = { ...account("wx-novnc", "预配置微信", "qr_pending"), config: { novnc_url: "https://novnc.example.com/vnc.html" } };
  client.channelLoginChallenge.mockResolvedValue({ stage: "unavailable", message: "等待微信显示二维码…" });
  await openLogin(preconfigured);
  const link = dialog().querySelector<HTMLAnchorElement>('a[href="https://novnc.example.com/vnc.html"]');
  expect(link?.textContent).toBe("打开微信登录窗口");
});
