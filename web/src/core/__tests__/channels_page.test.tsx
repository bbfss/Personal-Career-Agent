// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  channelLoginChallenge: vi.fn(), base: () => "", absUrl: (url: string) => url,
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
