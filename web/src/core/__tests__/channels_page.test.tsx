// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Tools from "../../pages/Tools";
import { platform, setPlatform, type DesktopWeChatBridgeState } from "../platform";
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
  createChannel: vi.fn(), patchChannel: vi.fn(), enableChannel: vi.fn(), disableChannel: vi.fn(), deleteChannel: vi.fn(),
  channelLoginChallenge: vi.fn(), channelLoginAction: vi.fn(), wechatBridgeLauncher: vi.fn(), wechatBridgeTest: vi.fn(), patchAgent: vi.fn(), loginChannel: vi.fn(), base: () => "", absUrl: (url: string) => url,
};
const conn = {
  key: "peer", name: "VPS", enabled: true, canOperate: true, isProxyRoute: false, platform: "linux", scopes: ["operate"],
  status: { phase: "online" }, client, generation: 1, media: { param: () => null },
};
const reload = vi.fn();
let accounts: ChannelAccount[];
let configuredInstances = driver.configured_instances;
let canInstall = false;
let homeBridgeInfo: Record<string, unknown> | undefined;
let extraDrivers: Record<string, unknown>[] = [];
vi.mock("../index", async (importOriginal) => ({
  ...await importOriginal<typeof import("../index")>(),
  useDeviceKey: () => conn.key, useDeviceConn: () => conn, useClient: () => client,
  useConnections: () => [conn], useDeviceAgents: () => ({}), useConn: () => conn,
}));
vi.mock("../../management", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../management")>(),
  useChannels: () => ({
    accounts,
    drivers: [
      { ...driver, configured_instances: configuredInstances, can_install: canInstall, ...(homeBridgeInfo ? { home_bridge: homeBridgeInfo } : {}) },
      ...extraDrivers,
    ],
    reload,
  }),
}));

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
  homeBridgeInfo = undefined;
  extraDrivers = [];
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
const detailDialog = () => document.querySelector<HTMLElement>('[data-channel-detail-modal="true"]')!;
const subDialog = () => document.querySelector<HTMLElement>('[role="dialog"]:not([data-channel-detail-modal="true"])');
const dialog = () => subDialog()!;
const dialogButton = (label: string) => [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const openLogin = async (acc: ChannelAccount = managed) => {
  accounts = [...accounts, acc];
  await render(acc.id);
  const login = [...detailDialog().querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent === "扫码登录")!;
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
    expect(subDialog()).toBeNull();
    expect(detailDialog()).not.toBeNull();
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

describe("feishu lark-cli", () => {
  const OPEN_URL = "https://open.feishu.cn/page/cli?user_code=MOCK-1234";
  const feishuSchema = [
    { name: "connection_mode", label: "接入方式", type: "string", required: false, options: ["websocket", "webhook", "lark_cli"] },
    { name: "app_id", label: "App ID（WebSocket / Webhook 模式必填）", type: "string", required: false },
    { name: "app_secret", label: "App Secret（WebSocket / Webhook 模式必填）", type: "password", secret: true, required: false },
    { name: "cli_profile", label: "lark-cli Profile", type: "string", required: false },
    { name: "cli_bin", label: "lark-cli 路径（留空默认 PATH 中的 lark-cli）", type: "string", required: false },
    { name: "domain", label: "服务区域", type: "string", required: false, options: ["feishu", "lark"] },
  ];
  const profiles = [
    { name: "飞书bot", app_id: "cli_mock_external", brand: "feishu", active: true, in_use: "external", bound_account: null },
    { name: "pca-feishu-bot", app_id: "cli_mock_pca", brand: "feishu", active: false, in_use: null, bound_account: null },
    { name: "pca-old", app_id: "cli_mock_old", brand: "feishu", active: false, in_use: "account", bound_account: { id: "fs-old", name: "售前" } },
  ];
  const feishuDriver = (available = true) => ({
    id: "feishu", channel_type: "feishu", name: "飞书", icon: "", implemented: true, account_count: 0,
    config_schema: feishuSchema, capabilities: { qr_login: false, webhook: true, long_connection: true },
    lark_cli: { available, profiles: available ? profiles : [], error: null },
  });
  const feishuAccount = (id: string, name: string, config: Record<string, unknown>, status: ChannelAccount["status"] = "needs_auth"): ChannelAccount => ({
    id, name, driver: "feishu", driver_name: "飞书", channel_type: "feishu", icon: "", enabled: true, builtin: false, status,
    config_schema: feishuSchema as ChannelAccount["config_schema"], config, auth: "api_key",
    capabilities: { qr_login: config.cli_profile_owned === true && !config.cli_app_id } as ChannelAccount["capabilities"],
    webhook_path: null, error: null, login_state: { status, updated_at: 0 },
  });
  const owned = feishuAccount("fs-new", "飞书客服", { connection_mode: "lark_cli", cli_profile: "pca-fs-new", cli_profile_owned: true, domain: "feishu" });

  const openAdd = async () => {
    await render();
    const add = [...main.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "添加账号：飞书")!;
    await click(add);
    return document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
  };
  const typeName = (form: HTMLFormElement, value: string) => act(async () => {
    const name = form.querySelector<HTMLInputElement>('input[name="name"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value);
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submitForm = (form: HTMLFormElement) => act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  const radios = (form: HTMLFormElement) => [...form.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="接入方式"] [role="radio"]')];
  const radio = (form: HTMLFormElement, text: string) => radios(form).find((r) => r.textContent?.includes(text))!;
  const button = (root: ParentNode, label: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  const primary = (form: HTMLFormElement) => form.querySelector<HTMLButtonElement>(".btn-primary")!;
  // jsdom 无布局，Floating UI 的 hide() 会在定位 Promise 结算后收起菜单；同步打开并读取/点击选项
  const openOptions = (trigger: HTMLButtonElement) => {
    act(() => { trigger.click(); });
    return [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  };

  beforeEach(() => { extraDrivers = [feishuDriver()]; });

  it("defaults to scan-create and lists local profiles with their usage", async () => {
    const form = await openAdd();
    expect(form.querySelector('input[name="name"]')?.hasAttribute("required")).toBe(true);
    expect(radios(form).map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
    expect(radio(form, "扫码创建")).toBeDefined();
    const external = radio(form, "飞书bot");
    expect(external.textContent).toContain("cli_mock_external");
    expect(external.textContent).toContain("使用中");
    expect(external.disabled).toBe(false);
    const bound = radio(form, "pca-old");
    expect(bound.disabled).toBe(true);
    expect(bound.textContent).toContain("已用于「售前」");
    expect(form.querySelector('[translate="no"]')).not.toBeNull();
    expect(form.textContent).not.toContain("创建后立即启用");
    expect(primary(form).textContent).toBe("创建并扫码");
    expect(form.querySelector('input[name="app_id"]')).toBeNull();
    expect(form.querySelector("select")).toBeNull();
  });

  it("requires confirmation before reusing a profile another local program consumes", async () => {
    client.createChannel.mockResolvedValue(feishuAccount("fs-r", "复用", { connection_mode: "lark_cli", cli_profile: "飞书bot" }, "connected"));
    const form = await openAdd();
    await typeName(form, "复用");
    await click(radio(form, "飞书bot"));
    expect(radio(form, "飞书bot").getAttribute("aria-checked")).toBe("true");
    expect(form.querySelector('[role="alert"]')?.textContent).toBe("该应用的消息已由本机其他程序接收，两边会同时收到并回复");
    expect(primary(form).disabled).toBe(true);
    expect(primary(form).textContent).toBe("添加账号");
    await submitForm(form);
    expect(client.createChannel).not.toHaveBeenCalled();
    const confirm = [...form.querySelectorAll<HTMLLabelElement>(".check-row")].find((l) => l.textContent === "仍然使用")!;
    await click(confirm.querySelector<HTMLInputElement>("input") as unknown as HTMLButtonElement);
    expect(primary(form).disabled).toBe(false);
    await submitForm(form);
    expect(client.createChannel).toHaveBeenCalledWith({ driver: "feishu", name: "复用", enabled: true, config: { connection_mode: "lark_cli", cli_profile: "飞书bot" } });
  });

  it("resets the shared-use confirmation when switching profiles", async () => {
    const form = await openAdd();
    await click(radio(form, "飞书bot"));
    const confirmBox = () => form.querySelector<HTMLInputElement>('input[name="confirm_shared"]');
    await click(confirmBox() as unknown as HTMLButtonElement);
    expect(confirmBox()?.checked).toBe(true);
    await click(radio(form, "pca-feishu-bot"));
    expect(form.querySelector('[role="alert"]')).toBeNull();
    await click(radio(form, "飞书bot"));
    expect(confirmBox()?.checked).toBe(false);
  });

  it("submits scan-create with cli_setup and an optional Lark domain", async () => {
    client.createChannel.mockResolvedValue(owned);
    let form = await openAdd();
    await typeName(form, "飞书客服");
    await submitForm(form);
    expect(client.createChannel).toHaveBeenLastCalledWith({ driver: "feishu", name: "飞书客服", enabled: true, cli_setup: "new", config: { connection_mode: "lark_cli" } });

    await act(async () => root.unmount());
    root = createRoot(main);
    form = await openAdd();
    await typeName(form, "Lark 客服");
    const advanced = form.querySelector<HTMLElement>("details.channel-advanced")!;
    expect(advanced.querySelectorAll('[role="combobox"]').length).toBe(1);
    const lark = openOptions(advanced.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="服务区域"]')!)
      .find((o) => o.textContent?.includes("Lark（国际版）"))!;
    act(() => { lark.click(); });
    await submitForm(form);
    expect(client.createChannel).toHaveBeenLastCalledWith({ driver: "feishu", name: "Lark 客服", enabled: true, cli_setup: "new", config: { connection_mode: "lark_cli", domain: "lark" } });
  });

  it("switches to manual setup with websocket defaults and supports custom-binary lark_cli reuse", async () => {
    client.createChannel.mockResolvedValue(feishuAccount("fs-m", "手动", { connection_mode: "lark_cli", cli_profile: "custom-p", cli_bin: "/opt/bin/lark-cli" }, "connected"));
    const form = await openAdd();
    await click(button(form, "手动配置")!);
    expect(form.querySelector('[role="radiogroup"][aria-label="接入方式"]')).toBeNull();
    expect(form.querySelector('input[name="app_id"]')?.hasAttribute("required")).toBe(true);
    expect(form.querySelector('input[name="app_secret"]')?.hasAttribute("required")).toBe(true);
    expect(form.querySelector('input[name="cli_profile"]')).toBeNull();
    expect(form.querySelector('input[name="cli_bin"]')).toBeNull();
    expect(form.textContent).toContain("创建后立即启用");
    await click(button(form, "返回快捷接入")!);
    expect(radio(form, "扫码创建").getAttribute("aria-checked")).toBe("true");
    await click(button(form, "手动配置")!);
    const modeTrigger = form.querySelector<HTMLButtonElement>('details [role="combobox"]')!;
    const modeOpts = openOptions(modeTrigger);
    expect(modeOpts.some((m) => m.textContent?.includes("Webhook"))).toBe(true);
    const cliOpt = modeOpts.find((m) => m.textContent?.includes("lark-cli"))!;
    expect(cliOpt).toBeDefined();
    act(() => { cliOpt.click(); });
    expect(form.querySelector('input[name="app_id"]')).toBeNull();
    const profInput = form.querySelector<HTMLInputElement>('input[name="cli_profile"]')!;
    const binInput = form.querySelector<HTMLInputElement>('input[name="cli_bin"]')!;
    expect(profInput?.hasAttribute("required")).toBe(true);
    expect(binInput).not.toBeNull();
    await typeName(form, "自定义CLI");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(profInput, "custom-p");
      profInput.dispatchEvent(new Event("input", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(binInput, "/opt/bin/lark-cli");
      binInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submitForm(form);
    expect(client.createChannel).toHaveBeenCalledWith({
      driver: "feishu",
      name: "自定义CLI",
      enabled: true,
      id: undefined,
      config: { connection_mode: "lark_cli", cli_profile: "custom-p", cli_bin: "/opt/bin/lark-cli" },
    });
  });

  it("opens directly in manual mode when lark-cli is unavailable", async () => {
    extraDrivers = [feishuDriver(false)];
    const form = await openAdd();
    expect(form.textContent).toContain("这台设备未安装 lark-cli");
    expect(form.querySelector('[role="radiogroup"][aria-label="接入方式"]')).toBeNull();
    expect(button(form, "返回快捷接入")).toBeUndefined();
    expect(button(form, "手动配置")).toBeUndefined();
    expect(form.querySelector('input[name="app_id"]')?.hasAttribute("required")).toBe(true);
  });

  it("auto-opens the Feishu QR after scan-create with a byte-identical browser link", async () => {
    client.createChannel.mockImplementation(async () => {
      accounts = [...accounts, owned];
      return owned;
    });
    client.channelLoginChallenge.mockResolvedValue({ stage: "qr_ready", qr_payload: OPEN_URL, open_url: OPEN_URL, actions: ["refresh_qr"] });
    const form = await openAdd();
    await typeName(form, owned.name);
    await submitForm(form);
    expect(location.hash).toBe("#/d/peer/channels/fs-new");
    await render(owned.id);
    expect(client.channelLoginChallenge).toHaveBeenCalledWith("fs-new");
    const modal = dialog();
    expect(modal.textContent).toContain("扫码创建飞书应用");
    expect(modal.querySelector('[aria-label="飞书创建应用二维码"]')).not.toBeNull();
    const link = [...modal.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent === "在浏览器中打开")!;
    expect(link.getAttribute("href")).toBe(OPEN_URL);
    expect(link.rel).toBe("noopener noreferrer");
    expect(button(modal, "取消配置")).toBeDefined();
    expect(button(modal, "取消安装")).toBeUndefined();
  });

  it.each([
    ["mismatched qr_payload", { qr_payload: "https://open.feishu.cn/page/cli?user_code=OTHER", open_url: OPEN_URL }],
    ["non-Feishu host", { qr_payload: "https://evil.example.com/page/cli?x=1", open_url: "https://evil.example.com/page/cli?x=1" }],
    ["http scheme", { qr_payload: "http://open.feishu.cn/page/cli?x=1", open_url: "http://open.feishu.cn/page/cli?x=1" }],
    ["missing open_url", { qr_payload: OPEN_URL }],
  ])("renders no QR and no link for %s", async (_label, payload) => {
    client.channelLoginChallenge.mockResolvedValue({ stage: "qr_ready", ...payload });
    accounts = [...accounts, owned];
    await render(owned.id);
    await click([...detailDialog().querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent === "扫码登录")!);
    const modal = dialog();
    expect(modal.querySelector('[aria-label="飞书创建应用二维码"]')).toBeNull();
    expect(modal.querySelector("svg[aria-label], canvas, img")).toBeNull();
    expect(modal.querySelector("a")).toBeNull();
    expect(modal.querySelector('[role="status"]')?.textContent).toBe("配置链接无效，请刷新重试");
  });

  it("refreshes an expired Feishu QR", async () => {
    client.channelLoginChallenge.mockResolvedValue({ stage: "qr_expired", actions: ["refresh_qr"], message: "二维码已失效，请刷新重新扫码" });
    client.channelLoginAction.mockResolvedValue({ stage: "qr_ready", qr_payload: OPEN_URL, open_url: OPEN_URL });
    accounts = [...accounts, owned];
    await render(owned.id);
    await click([...detailDialog().querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent === "扫码登录")!);
    const modal = dialog();
    expect(modal.querySelector('[role="status"]')?.textContent).toBe("二维码已失效");
    await click(button(modal, "刷新二维码")!);
    expect(client.channelLoginAction).toHaveBeenCalledWith("fs-new", "refresh_qr");
    expect(modal.querySelector('[aria-label="飞书创建应用二维码"]')).not.toBeNull();
  });

  it("shows unavailable message with a retry action", async () => {
    client.channelLoginChallenge.mockResolvedValue({ stage: "unavailable", message: "飞书应用创建未写入本地配置，请重试", actions: ["refresh_qr"] });
    accounts = [...accounts, owned];
    await render(owned.id);
    await click([...detailDialog().querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent === "扫码登录")!);
    const modal = dialog();
    expect(modal.querySelector('[role="status"]')?.textContent).toBe("飞书应用创建未写入本地配置，请重试");
    await click(button(modal, "重试")!);
    expect(client.channelLoginAction).toHaveBeenCalledWith("fs-new", "refresh_qr");
  });

  it("explains which lark-cli profile is removed when deleting an owned account", async () => {
    accounts = [...accounts, owned];
    await render();
    await click(main.querySelector<HTMLButtonElement>('[aria-label="删除 飞书客服"]')!);
    const text = document.querySelector('[role="dialog"]')!.textContent!;
    expect(text).toContain("移除本机 lark-cli 配置「pca-fs-new」");
    expect(text).toContain("飞书开放平台上的应用不会删除");
  });

  it("keeps the default delete copy for a reused profile", async () => {
    accounts = [...accounts, feishuAccount("fs-r", "复用", { connection_mode: "lark_cli", cli_profile: "飞书bot" }, "connected")];
    await render();
    await click(main.querySelector<HTMLButtonElement>('[aria-label="删除 复用"]')!);
    const text = document.querySelector('[role="dialog"]')!.textContent!;
    expect(text).toContain("删除后将断开连接并清理该账号的登录状态，历史会话会保留。");
    expect(text).not.toContain("lark-cli");
  });

  it("shows owned profiles read-only and reused profiles as a select in the detail page", async () => {
    accounts = [...accounts, { ...owned, config: { ...owned.config, cli_app_id: "cli_done" }, status: "connected" },
      feishuAccount("fs-r", "复用", { connection_mode: "lark_cli", cli_profile: "gone-profile" }, "connected")];
    await render("fs-new");
    let form = detailDialog().querySelector<HTMLFormElement>("form")!;
    expect(form.querySelector('[translate="no"].font-mono')?.textContent).toBe("pca-fs-new");
    expect(form.querySelector('input[name="app_id"]')).toBeNull();
    expect(form.querySelector('[role="combobox"][aria-label="lark-cli Profile"]')).toBeNull();
    await render("fs-r");
    form = detailDialog().querySelector<HTMLFormElement>("form")!;
    expect(form.querySelector('input[name="app_secret"]')).toBeNull();
    const trigger = form.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="lark-cli Profile"]')!;
    expect(trigger.textContent).toContain("gone-profile（未找到）");
    const options = openOptions(trigger).map((o) => o.textContent);
    expect(options).toContain("飞书bot（使用中）");
  });

  it("hides lark-cli fields for websocket accounts", async () => {
    accounts = [...accounts, feishuAccount("fs-ws", "长连接", { connection_mode: "websocket", app_id: "cli_ws", app_secret: "***" }, "connected")];
    await render("fs-ws");
    const form = detailDialog().querySelector<HTMLFormElement>("form")!;
    expect(form.querySelector('[name="cli_profile"]')).toBeNull();
    expect(form.querySelector('[name="cli_bin"]')).toBeNull();
    expect(form.querySelector('input[name="app_id"]')).not.toBeNull();
  });

  it("hides webhook URL and logout button on a pending owned lark-cli account", async () => {
    const pending = { ...owned, status: "qr_pending" as const, webhook_path: "/api/channels/fs-new/webhook" };
    accounts = [...accounts, pending];
    await render(pending.id);
    expect(detailDialog().textContent).not.toContain("回调地址");
    expect(detailDialog().textContent).not.toContain("/api/channels/fs-new/webhook");
    expect(button(detailDialog(), "退出登录")).toBeUndefined();
  });

  it("keeps polling through syncing to connected after qr_login flips to false", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const syncingAccount: ChannelAccount = {
        ...owned,
        status: "connecting",
        config: { ...owned.config, cli_app_id: "cli_done" },
        capabilities: { ...owned.capabilities, qr_login: false },
      };
      client.channelLoginChallenge
        .mockResolvedValueOnce({ stage: "syncing", status: "connecting", message: "应用已创建，正在连接飞书…" })
        .mockResolvedValueOnce({ stage: "connected", status: "connected" });
      accounts = [...accounts, owned];
      await render(owned.id);
      await click([...detailDialog().querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent === "扫码登录")!);
      expect(dialog()?.textContent).toContain("应用已创建，正在连接飞书…");
      // Simulate reload() updating the account after cli_app_id is persisted (qr_login -> false)
      accounts = accounts.map((a) => (a.id === owned.id ? syncingAccount : a));
      await render(owned.id);
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(client.channelLoginChallenge).toHaveBeenCalledTimes(2);
      expect(dialog().querySelector('[role="status"]')?.textContent).toBe("飞书已连接");
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves qr_ready and keeps polling when cli_app_id arrives before a syncing poll, surfacing consumer errors", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const boundConnecting: ChannelAccount = {
        ...owned,
        status: "connecting",
        config: { ...owned.config, cli_app_id: "cli_done" },
        capabilities: { ...owned.capabilities, qr_login: false },
      };
      client.channelLoginChallenge
        .mockResolvedValueOnce({ stage: "qr_ready", qr_payload: OPEN_URL, open_url: OPEN_URL, status: "qr_pending" })
        .mockResolvedValueOnce({ stage: "unavailable", status: "error", message: "未发布事件订阅" });
      accounts = [...accounts, owned];
      await render(owned.id);
      await click([...detailDialog().querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent === "扫码登录")!);
      expect(dialog().querySelector('[aria-label="飞书创建应用二维码"]')).not.toBeNull();
      // Account SSE update clears qr_login and persists cli_app_id while last challenge is still qr_ready
      accounts = accounts.map((a) => (a.id === owned.id ? boundConnecting : a));
      await render(owned.id);
      expect(dialog().querySelector('[aria-label="飞书创建应用二维码"]')).toBeNull();
      expect(dialog().querySelector('[role="status"]')?.textContent).toContain("正在连接飞书");
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(client.channelLoginChallenge).toHaveBeenCalledTimes(2);
      expect(dialog().querySelector('[role="status"]')?.textContent).toBe("未发布事件订阅");
      expect(button(dialog(), "重试")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows free-text cli_profile input when custom cli_bin is configured", async () => {
    accounts = [...accounts, feishuAccount("fs-custom", "自定义CLI", {
      connection_mode: "lark_cli", cli_profile: "custom-p", cli_bin: "/opt/bin/lark-cli",
    }, "connected")];
    await render("fs-custom");
    const input = detailDialog().querySelector<HTMLInputElement>('input[name="cli_profile"]');
    expect(input).not.toBeNull();
    expect(input?.value).toBe("custom-p");
  });
});

describe("wechat home_bridge", () => {
  const WECHAT_FULL_SCHEMA = [
    { name: "connection_mode", label: "接入方式", type: "string", required: false, options: ["home_bridge", "mimicwx"] },
    { name: "base_url", label: "MimicWX 服务地址", type: "string", required: false },
    { name: "api_token", label: "API Token", type: "string", secret: true, required: false },
    { name: "novnc_url", label: "noVNC 扫码地址", type: "string", required: false },
    { name: "bridge_token", label: "桥接令牌", type: "string", secret: true, required: false },
    { name: "bound_bridge_id", label: "绑定桥接设备 ID", type: "string", required: false },
    { name: "bound_bridge_host", label: "绑定设备名称", type: "string", required: false },
    { name: "bridge_public_url", label: "桥接接入服务端地址", type: "string", required: false },
    { name: "min_reply_delay_sec", label: "最小拟人回复延迟（秒）", type: "number", required: false },
    { name: "max_reply_delay_sec", label: "最大拟人回复延迟（秒）", type: "number", required: false },
    { name: "max_msgs_per_minute", label: "每分钟发送上限", type: "integer", required: false },
    { name: "max_msgs_per_hour", label: "每小时发送上限", type: "integer", required: false },
    { name: "quiet_hours", label: "静默时段", type: "string", required: false },
    { name: "allow_groups", label: "允许接收群聊消息", type: "boolean", required: false },
  ];

  const bridgeAccount = (overrides: Partial<ChannelAccount> = {}): ChannelAccount => ({
    ...account("wx-home-1", "Mac mini 主微信", "needs_auth"),
    config_schema: WECHAT_FULL_SCHEMA,
    config: {
      connection_mode: "home_bridge",
      bridge_token: "***",
      bound_bridge_id: "mac-mini-01",
      bound_bridge_host: "Mac-mini",
      max_msgs_per_minute: 8,
      max_msgs_per_hour: 60,
    },
    bridge_status: {
      mode: "home_bridge",
      connected: true,
      bridge_id: "mac-mini-01",
      host: "Mac-mini",
      platform: "darwin-arm64",
      gui_backend: "macos-ax",
      wechat_status: "logged_in",
      wechat_account: "黄十七",
      wechat_version: "4.1.2",
      last_heartbeat_at: 1700000000,
      bound_bridge_id: "mac-mini-01",
      bound_bridge_host: "Mac-mini",
      msgs_last_minute: 2,
      msgs_last_hour: 15,
      max_msgs_per_minute: 8,
      max_msgs_per_hour: 60,
      quiet_hours: "00:00-07:00",
      in_quiet_hours: false,
    },
    ...overrides,
  });

  const makeChallenge = (overrides: Record<string, unknown> = {}) => {
    const { bridge: bridgeOverrides, ...rest } = overrides;
    return {
      stage: "waiting_bridge",
      status: "needs_auth",
      message: "请在你常用的 Mac / Windows 电脑打开官方微信，并运行下方桥接命令",
      actions: ["rotate_token", "unbind_bridge"],
      ...rest,
      bridge: {
        mode: "home_bridge",
        connected: false,
        bridge_id: "",
        host: "",
        platform: "",
        gui_backend: "",
        wechat_status: "offline",
        wechat_account: "",
        wechat_version: "",
        last_heartbeat_at: 0,
        bound_bridge_id: "mac-mini-01",
        bound_bridge_host: "Mac-mini",
        msgs_last_minute: 0,
        msgs_last_hour: 0,
        max_msgs_per_minute: 8,
        max_msgs_per_hour: 60,
        quiet_hours: "",
        in_quiet_hours: false,
        account_id: "wx-home-1",
        token: "tok_secret_123456",
        server_url: "http://100.66.156.60:8787",
        server_url_is_placeholder: false,
        suggested_server_urls: ["http://100.66.156.60:8787"],
        command_unix: "PCA_BRIDGE_TOKEN='tok_secret_123456' python3 scripts/wechat_gui_bridge.py --server 'http://100.66.156.60:8787' --account 'wx-home-1' --save",
        command_win: "$env:PCA_BRIDGE_TOKEN='tok_secret_123456'; python scripts\\wechat_gui_bridge.py --server 'http://100.66.156.60:8787' --account 'wx-home-1' --save",
        ...(bridgeOverrides as Record<string, unknown> | undefined),
      },
    };
  };

  beforeEach(() => {
    homeBridgeInfo = {
      supported: true,
      default_server_url: "http://100.66.156.60:8787",
      bridges: [
        { id: "home_bridge", name: "连接我电脑上的微信（推荐 · 不易封号）", risk_level: "low" },
        { id: "mimicwx", name: "云端微信容器 / MimicWX", risk_level: "elevated" },
      ],
    };
  });

  it("defaults to home_bridge when supported, lets user switch to manual MimicWX, and submits home_bridge cleanly", async () => {
    const newAcct = bridgeAccount({ status: "needs_auth" });
    client.createChannel.mockImplementation(async () => {
      accounts = [...accounts, newAcct];
      return newAcct;
    });
    client.channelLoginChallenge.mockResolvedValue(makeChallenge());
    await render();
    await click(main.querySelector("header .btn-primary")!);
    const form = document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
    expect(form.textContent).toContain("连接我电脑上的微信（推荐 · 不易封号）");
    expect(form.querySelector('input[name="base_url"]')).toBeNull();
    expect(form.querySelector<HTMLButtonElement>(".btn-primary")?.textContent).toBe("创建并开始连接");

    // Switching to manual cloud WeChat reveals base_url
    const manualRadio = [...form.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent?.includes("连接已有的云端微信服务"))!;
    await click(manualRadio);
    expect(form.querySelector('input[name="base_url"]')).not.toBeNull();

    // Switch back to home_bridge and create
    const homeRadio = [...form.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent?.includes("连接我电脑上的微信"))!;
    await click(homeRadio);
    const nameInput = form.querySelector<HTMLInputElement>('input[name="name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Mac mini 主微信");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(client.createChannel).toHaveBeenCalledWith({
      driver: "wechat-channel",
      name: "Mac mini 主微信",
      enabled: true,
      id: undefined,
      config: { connection_mode: "home_bridge", default_reply_mode: "draft" },
    });
  });

  it("renders home_bridge detail status card, connected next-steps modal, one-click launcher/test-send, never leaks localhost, and supports device unbind & token rotation", async () => {
    const acc = bridgeAccount({ status: "connected" });
    accounts = [...accounts, acc];
    client.channelLoginChallenge.mockResolvedValue(makeChallenge({
      stage: "connected",
      status: "connected",
      message: "已通过「Mac-mini」本机原生微信连接（黄十七）",
      bridge: { connected: true, host: "Mac-mini", gui_backend: "macos-ax", wechat_status: "logged_in", wechat_account: "黄十七" },
    }));
    client.channelLoginAction.mockResolvedValue(makeChallenge({
      stage: "waiting_bridge",
      bridge: { bound_bridge_id: "", bound_bridge_host: "", token: "tok_rotated_999" },
    }));
    client.wechatBridgeLauncher.mockResolvedValue({
      platform: "macos",
      filename: "连接微信-Mac-mini-Mac.zip",
      mime: "application/zip",
      encoding: "base64",
      content: btoa("fakezip"),
      server_url: "http://100.66.156.60:8787",
    });
    client.wechatBridgeTest.mockResolvedValue({
      ok: true,
      chat_name: "文件传输助手",
      text: "✅ ServiceAgent 已成功连接你的电脑微信，收发测试正常！",
      bridge_host: "Mac-mini",
    });
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-launcher");
    URL.revokeObjectURL = vi.fn();

    try {
      await render(acc.id);
      expect(detailDialog().textContent).toContain("基本设置");
      expect(detailDialog().textContent).toContain("Mac-mini");
      expect(detailDialog().textContent).toContain("微信已登录（黄十七）");
      expect(detailDialog().textContent).toContain("已发 2/8 分 · 15/60 时");
      // Non-essential pacing & mode controls are collapsed inside 高级设置 by default
      const adv = detailDialog().querySelector<HTMLDetailsElement>("details.channel-advanced")!;
      expect(adv).not.toBeNull();
      expect(adv.open).toBe(false);
      expect(adv.textContent).toContain("防风控发送节奏");
      // Raw internal backend jargon must not clutter status card
      expect(detailDialog().textContent).not.toContain("macos-ax");
      // MimicWX-only fields and raw bridge_token must stay hidden
      expect(detailDialog().querySelector('[name="base_url"]')).toBeNull();
      expect(detailDialog().querySelector('[name="api_token"]')).toBeNull();
      expect(detailDialog().querySelector('[name="bridge_token"]')).toBeNull();
      // connection_mode remains accessible inside 高级设置 so user can switch bridge if needed
      expect(adv.querySelector('[name="connection_mode"]')).not.toBeNull();

      // Open connected modal: shows next-steps checklist & test-send button cleanly
      const cfgBtn = [...detailDialog().querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent?.includes("连接电脑"))!;
      await click(cfgBtn);
      const dlg = dialog();
      expect(dlg.textContent).toContain("开始使用前确认 3 件事");
      expect(dlg.textContent).toContain("去会话页查看");
      expect(dlg.textContent).toContain("网络前提：这是 Tailscale 专网地址");
      expect(dlg.textContent).toContain("下载 Mac 一键连接器（.zip）");
      expect(dlg.textContent).toContain("下载 Windows 一键连接器（.bat）");
      expect(dlg.textContent).toContain("http://100.66.156.60:8787");
      expect(dlg.textContent).not.toContain("http://localhost");

      // One-click test send to 文件传输助手
      const testBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("文件传输助手"))!;
      await click(testBtn);
      expect(client.wechatBridgeTest).toHaveBeenCalledWith("wx-home-1");
      expect(dlg.textContent).toContain("已向「文件传输助手」发送测试消息");

      // Download Mac one-click launcher
      const macBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("下载 Mac 一键连接器"))!;
      await click(macBtn);
      expect(client.wechatBridgeLauncher).toHaveBeenCalledWith("wx-home-1", {
        platform: "macos",
        server_url: "http://100.66.156.60:8787",
      });
      expect(URL.createObjectURL).toHaveBeenCalled();

      // Advanced CLI command stays tucked inside <details> and switches OS cleanly
      expect(dlg.querySelector<HTMLElement>('[aria-label="桥接启动命令"]')!.textContent).toContain("PCA_BRIDGE_TOKEN='tok_secret_123456'");
      expect(dlg.querySelector<HTMLElement>('[aria-label="桥接启动命令"]')!.textContent).toContain("http://100.66.156.60:8787");

      const winTab = [...dlg.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "Windows PowerShell")!;
      await click(winTab);
      expect(dlg.querySelector<HTMLElement>('[aria-label="桥接启动命令"]')!.textContent).toContain("$env:PCA_BRIDGE_TOKEN='tok_secret_123456'");

      // Rotate token inside modal switches back to waiting_bridge and updates command
      const rotateBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "重置连接密钥")!;
      await click(rotateBtn);
      expect(client.channelLoginAction).toHaveBeenCalledWith("wx-home-1", "rotate_token");
      expect(dlg.querySelector<HTMLElement>('[aria-label="桥接启动命令"]')!.textContent).toContain("tok_rotated_999");
      expect(reload).toHaveBeenCalled();

      // Close modal and trigger unbind directly from detail status card
      const closeBtn = dlg.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
      await click(closeBtn);
      const unbindCardBtn = [...detailDialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("解除当前电脑绑定"))!;
      await click(unbindCardBtn);
      expect(client.channelLoginAction).toHaveBeenCalledWith("wx-home-1", "unbind_bridge");
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("refuses to substitute localhost when server URL is missing and lets user save a reachable URL inline", async () => {
    const acc = bridgeAccount({ status: "needs_auth" });
    accounts = [...accounts, acc];
    client.channelLoginChallenge
      .mockResolvedValueOnce(makeChallenge({
        bridge: { server_url: "<placeholder>", server_url_is_placeholder: true, suggested_server_urls: [] },
      }))
      .mockResolvedValueOnce(makeChallenge({
        bridge: { server_url: "http://100.66.156.60:8787", server_url_is_placeholder: false },
      }));
    client.patchChannel.mockResolvedValue(acc);

    await render(acc.id);
    const cfgBtn = [...detailDialog().querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent?.includes("连接电脑"))!;
    await click(cfgBtn);
    const dlg = dialog();
    expect(dlg.textContent).toContain("尚未识别到电脑可直连的地址");
    const macBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("下载 Mac 一键连接器"))!;
    expect(macBtn.disabled).toBe(true);

    const urlInput = dlg.querySelector<HTMLInputElement>('input[aria-label="服务端访问地址"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(urlInput, "http://100.66.156.60:8787");
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("保存地址"))!;
    await click(saveBtn);
    expect(client.patchChannel).toHaveBeenCalledWith("wx-home-1", { config: { bridge_public_url: "http://100.66.156.60:8787" } });
    // Plain browser shows recommendation banner for Desktop App
    expect(dlg.textContent).toContain("推荐使用 ServiceAgent 桌面端");
  });

  it("supports native 1-click Desktop WeChat bridge over E2EE peer tunnel, macOS permission prompt, tray auto-launch, and cleanup on unbind/delete", async () => {
    const origPlatform = platform();
    const listeners = new Set<(state: DesktopWeChatBridgeState) => void>();
    let deskState: DesktopWeChatBridgeState = {
      supported: true,
      platform: "darwin",
      accessibilityGranted: false,
      autoLaunch: false,
      bridges: [],
    };
    const emitDesk = (next: DesktopWeChatBridgeState) => {
      deskState = next;
      for (const fn of listeners) fn(next);
    };
    const getDesktopWeChatBridgeState = vi.fn(async () => deskState);
    const startDesktopWeChatBridge = vi.fn(async (req) => {
      const next: DesktopWeChatBridgeState = {
        ...deskState,
        accessibilityGranted: true,
        bridges: [{
          accountId: req.accountId,
          accountName: req.accountName,
          deviceKey: req.deviceKey,
          deviceName: req.deviceName,
          targetKind: req.targetKind,
          running: true,
          connected: true,
          wechatStatus: "logged_in",
          wechatAccount: "桌面主号",
          platform: "darwin",
          guiBackend: "macos-ax",
          error: null,
        }],
      };
      emitDesk(next);
      return next;
    });
    const stopDesktopWeChatBridge = vi.fn(async (accountId: string) => {
      const next: DesktopWeChatBridgeState = {
        ...deskState,
        bridges: deskState.bridges.filter((b) => b.accountId !== accountId),
      };
      emitDesk(next);
      return next;
    });
    const checkDesktopWeChatPermission = vi.fn(async () => {
      emitDesk({ ...deskState, accessibilityGranted: true });
      return { granted: true, platform: "darwin" };
    });
    const setDesktopAutoLaunch = vi.fn(async (enabled: boolean) => {
      emitDesk({ ...deskState, autoLaunch: enabled });
      return { enabled };
    });

    setPlatform({
      ...origPlatform,
      isDesktop: true,
      getDesktopWeChatBridgeState,
      startDesktopWeChatBridge,
      stopDesktopWeChatBridge,
      checkDesktopWeChatPermission,
      setDesktopAutoLaunch,
      onDesktopWeChatBridgeState: (fn) => {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
    });
    conn.isProxyRoute = true;

    try {
      const acc = bridgeAccount({ status: "needs_auth", bridge_status: undefined });
      accounts = [...accounts, acc];
      client.channelLoginChallenge
        .mockResolvedValueOnce(makeChallenge({
          bridge: { server_url: "<placeholder>", server_url_is_placeholder: true, suggested_server_urls: [] },
        }))
        .mockResolvedValueOnce(makeChallenge({
          stage: "connected",
          status: "connected",
          bridge: { connected: true, host: "MacBook-Pro", wechat_status: "logged_in", wechat_account: "桌面主号" },
        }));
      client.channelLoginAction.mockResolvedValue(makeChallenge({
        stage: "waiting_bridge",
        bridge: { bound_bridge_id: "", bound_bridge_host: "" },
      }));
      client.deleteChannel.mockResolvedValue(undefined);

      await render(acc.id);
      const startDetailBtn = [...detailDialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("一键连接这台电脑的微信"))!;
      expect(startDetailBtn).toBeTruthy();
      await click(startDetailBtn);

      const dlg = dialog();
      expect(dlg.textContent).toContain("直接连接这台电脑上的微信");
      expect(dlg.textContent).toContain("需要开启「ServiceAgent」辅助功能权限");
      expect(dlg.textContent).not.toContain("推荐使用 ServiceAgent 桌面端");

      // Check macOS accessibility permission button
      const permBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("去系统设置开启权限"))!;
      await click(permBtn);
      expect(checkDesktopWeChatPermission).toHaveBeenCalledWith(true);

      // Click 1-click connect: must pass targetKind: "peer" for remote VPS E2EE tunnel (zero Tailscale!)
      const connectBtn = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("一键连接这台电脑上的微信"))!;
      await click(connectBtn);
      expect(startDesktopWeChatBridge).toHaveBeenCalledWith({
        accountId: "wx-home-1",
        accountName: "Mac mini 主微信",
        deviceKey: "peer",
        deviceName: "VPS",
        targetKind: "peer",
        token: "tok_secret_123456",
      });

      // Now modal shows connected tray banner + auto-launch toggle
      expect(dlg.textContent).toContain("已通过当前桌面端连上「MacBook-Pro」的官方微信 · 桌面主号（托盘常驻）");
      const autoLaunchCheckbox = dlg.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      expect(autoLaunchCheckbox).not.toBeNull();
      await act(async () => { autoLaunchCheckbox.click(); });
      expect(setDesktopAutoLaunch).toHaveBeenCalledWith(true);

      // Close modal: detail page shows tray hosted badge + stop button; unbind stops local bridge first
      await click(dlg.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!);
      expect(detailDialog().textContent).toContain("托盘常驻");
      const unbindBtn = [...detailDialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("解除当前电脑绑定"))!;
      await click(unbindBtn);
      expect(stopDesktopWeChatBridge).toHaveBeenCalledWith("wx-home-1");
      expect(client.channelLoginAction).toHaveBeenCalledWith("wx-home-1", "unbind_bridge");

      // Delete account also stops local bridge
      stopDesktopWeChatBridge.mockClear();
      const delBtn = [...detailDialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "删除账号")!;
      await click(delBtn);
      const confirmDel = [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "确认删除")!;
      await click(confirmDel);
      expect(stopDesktopWeChatBridge).toHaveBeenCalledWith("wx-home-1");
      expect(client.deleteChannel).toHaveBeenCalledWith("wx-home-1");
    } finally {
      conn.isProxyRoute = false;
      setPlatform(origPlatform);
    }
  });

  it("surfaces macOS floating drag-to-grant permission banner on connected WeChat bridge when accessibility is missing", async () => {
    const origPlatform = platform();
    const openDesktopPermissionHelper = vi.fn(async () => ({
      platform: "darwin",
      ready: false,
      needsRestart: false,
      appPath: "/Applications/ServiceAgent.app",
      canDragApp: true,
      supportsFloatingHelper: true,
      helperOpen: true,
      summary: "只需把右侧置顶浮框里的 ServiceAgent 图标拖进系统设置列表，即可一步完成授权。",
      items: [
        {
          key: "accessibility" as const,
          title: "辅助功能（控制键盘与点击）",
          description: "用于安全切换目标微信会话并发送回复。",
          required: true,
          status: "missing" as const,
          actionLabel: "前往辅助功能设置",
          settingsTarget: "accessibility" as const,
        },
        {
          key: "screen_recording" as const,
          title: "录屏与系统录音（防发错联系人校验）",
          description: "仅用于本地 OCR 核验当前微信会话标题。",
          required: true,
          status: "granted" as const,
          actionLabel: "查看录屏设置",
          settingsTarget: "screen_recording" as const,
        },
      ],
    }));
    const initialGuide = {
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
          key: "accessibility" as const,
          title: "辅助功能（控制键盘与点击）",
          description: "用于安全切换目标微信会话并发送回复。",
          required: true,
          status: "missing" as const,
          actionLabel: "前往辅助功能设置",
          settingsTarget: "accessibility" as const,
        },
        {
          key: "screen_recording" as const,
          title: "录屏与系统录音（防发错联系人校验）",
          description: "仅用于本地 OCR 核验当前微信会话标题。",
          required: true,
          status: "granted" as const,
          actionLabel: "查看录屏设置",
          settingsTarget: "screen_recording" as const,
        },
      ],
    };

    setPlatform({
      ...origPlatform,
      isDesktop: true,
      getDesktopWeChatBridgeState: vi.fn(async () => ({
        supported: true,
        platform: "darwin",
        accessibilityGranted: false,
        screenCaptureGranted: true,
        permissionGuide: initialGuide,
        autoLaunch: true,
        bridges: [{
          accountId: "wx-home-1",
          accountName: "Mac mini 主微信",
          deviceKey: "peer",
          deviceName: "VPS",
          targetKind: "peer" as const,
          running: true,
          connected: true,
          wechatStatus: "logged_in" as const,
          wechatAccount: "桌面主号",
          wechatVersion: "4.1.13",
          platform: "darwin",
          guiBackend: "macos-qt4",
          error: null,
        }],
      })),
      startDesktopWeChatBridge: vi.fn(),
      stopDesktopWeChatBridge: vi.fn(),
      getDesktopPermissionGuide: vi.fn(async () => initialGuide),
      openDesktopPermissionHelper,
    });

    try {
      const acc = bridgeAccount({ status: "connected" });
      accounts = [...accounts, acc];
      await render(acc.id);
      // 极简权限清单：短标题 + 短用途，未授权整行直达系统设置并弹出置顶拖拽浮框
      expect(detailDialog().textContent).toContain("开启系统权限");
      expect(detailDialog().textContent).toContain("控制微信收发");
      const helperBtn = [...detailDialog().querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.textContent?.includes("辅助功能") && b.textContent?.includes("授权"),
      )!;
      expect(helperBtn).toBeTruthy();
      await click(helperBtn);
      // 该用例的平台桩没有 requestDesktopPermission：退化为底部浮条兜底
      expect(openDesktopPermissionHelper).toHaveBeenCalledWith("accessibility");
    } finally {
      setPlatform(origPlatform);
    }
  });
});

describe("floating channel settings card modal", () => {
  it("keeps the channel overview cards mounted underneath and closes only the card modal on close button or Escape", async () => {
    await render("wx-a");
    // 背后渠道列表与卡片不被替换
    expect(main.querySelector('a[href="#/d/peer/channels/wx-a"]')).not.toBeNull();
    expect(main.querySelector('a[href="#/d/peer/channels/wx-b"]')).not.toBeNull();
    // 浮起设置卡片呈现对应渠道设置
    const modal = detailDialog();
    expect(modal).not.toBeNull();
    expect(modal.textContent).toContain("主账号");
    expect(modal.querySelector('input[name="name"]')).not.toBeNull();
    // 按 Escape 关闭设置卡片回到渠道总览
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(location.hash).toBe("#/d/peer/channels");
  });

  it("closes via close button and keeps nested modal Escape scoped to the topmost dialog", async () => {
    await render("wx-a");
    const delBtn = [...detailDialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "删除账号")!;
    await click(delBtn);
    expect(subDialog()).not.toBeNull();
    // 按 Esc 仅关掉顶层确认删除弹窗，不误关渠道设置卡片
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(subDialog()).toBeNull();
    expect(detailDialog()).not.toBeNull();
    expect(location.hash).toBe("");
    // 点击右上角关闭按钮返回渠道列表
    await click(detailDialog().querySelector<HTMLButtonElement>('button[aria-label="关闭渠道设置"]')!);
    expect(location.hash).toBe("#/d/peer/channels");
  });

  it("caches bound channels across remounts, decouples slow drivers, and refreshes on channel SSE events", async () => {
    const actualMgmt = await vi.importActual<typeof import("../../management")>("../../management");
    let resolveDrivers!: (val: unknown[]) => void;
    const channelsFetch = vi.fn(async () => [connected]);
    const driversFetch = vi.fn(() => new Promise<unknown[]>((r) => { resolveDrivers = r; }));
    let eventHandler: ((e: { type: string }) => void) | undefined;
    const fakeConn = {
      key: "peer",
      identityKey: "id-peer",
      generation: 1,
      status: { phase: "online" },
      client: { channels: channelsFetch, channelDrivers: driversFetch },
      events: {
        onEvent: (fn: (e: { type: string }) => void) => { eventHandler = fn; return () => {}; },
        onReconnect: () => () => {},
      },
    };
    const origConn = { ...conn };
    Object.assign(conn, fakeConn);
    let latest: ReturnType<typeof actualMgmt.useChannels> | undefined;
    function Probe() {
      latest = actualMgmt.useChannels();
      return <div data-count={latest.accounts?.length ?? -1} data-drivers={latest.drivers?.length ?? -1} />;
    }
    try {
      await act(async () => { root.render(<Probe />); });
      // channels() 毫秒级返回后立即渲染已绑定账号，不被未完成的 channelDrivers() 阻塞
      expect(channelsFetch).toHaveBeenCalledTimes(1);
      expect(driversFetch).toHaveBeenCalledTimes(1);
      expect(latest?.accounts).toHaveLength(1);
      expect(latest?.drivers).toBeUndefined();

      await act(async () => {
        resolveDrivers([driver]);
        await Promise.resolve();
      });
      expect(latest?.drivers).toHaveLength(1);

      // 卸载并重新挂载（如切走再切回渠道设置页）：直接命中缓存，0 次额外请求且不闪 undefined
      await act(async () => { root.unmount(); });
      root = createRoot(main);
      await act(async () => { root.render(<Probe />); });
      expect(latest?.accounts).toHaveLength(1);
      expect(latest?.drivers).toHaveLength(1);
      expect(channelsFetch).toHaveBeenCalledTimes(1);
      expect(driversFetch).toHaveBeenCalledTimes(1);

      // 收到 channel 实时事件时自动强制刷新
      driversFetch.mockImplementationOnce(async () => [driver]);
      channelsFetch.mockResolvedValueOnce([connected, disabled]);
      await act(async () => {
        eventHandler?.({ type: "channel" });
        await Promise.resolve();
      });
      expect(channelsFetch).toHaveBeenCalledTimes(2);
      expect(latest?.accounts).toHaveLength(2);
    } finally {
      Object.assign(conn, origConn);
    }
  });
});
