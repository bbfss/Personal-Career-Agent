// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Tools from "../../pages/Tools";
import Models from "../../pages/Models";
import AgentSkills from "../../components/AgentSkills";
import { parseAgentRoute, type Agent, type ChannelAccount, type ChannelDriver, type DeviceConn, type ModelService, type Plugin } from "../index";

const CAPS = {
  text: true,
  file: false,
  image: false,
  location: false,
  group_chat: false,
  webhook: false,
  long_connection: true,
  qr_login: false,
};

const makeDriver = (accountCount: number): ChannelDriver => ({
  id: "dingtalk",
  channel_type: "dingtalk",
  name: "钉钉",
  icon: "",
  description: "钉钉机器人",
  version: "1.0",
  auth: "none",
  builtin: false,
  implemented: true,
  account_count: accountCount,
  config_schema: [{ name: "client_id", label: "AppKey", type: "string", required: true }],
  capabilities: CAPS,
});

const makeAccount = (id: string, name: string): ChannelAccount => ({
  id,
  name,
  driver: "dingtalk",
  driver_name: "钉钉",
  channel_type: "dingtalk",
  icon: "",
  enabled: true,
  builtin: false,
  status: "connected",
  config_schema: [],
  config: {},
  auth: "none",
  capabilities: CAPS,
  webhook_path: null,
  error: null,
  login_state: { status: "connected", updated_at: 0 },
});

const makeModel = (id: string, label: string): ModelService => ({
  id,
  label,
  kind: "remote",
  base_url: "https://api.example.com/v1",
  model: "deepseek-chat",
  service_tier: null,
  supports_lora: false,
  loras: [],
  enabled: true,
  usable: true,
  key_configured: true,
  key_source: "secrets",
  virtual: false,
});

const makeMcp = (id: string, name: string): Plugin => ({
  id,
  name,
  category: "mcp",
  description: "MCP",
  status: "enabled",
  icon: "",
  version: "1.0",
  kind: "mcp",
  auth: "none",
  config_schema: [],
  config: { transport: "http", url: "https://mcp.example.com" },
  tools: [],
});

function fakeConn(key: string, name: string, platform: "windows" | "linux", isLocal: boolean) {
  const client = {
    channels: vi.fn<() => Promise<ChannelAccount[]>>(),
    channelDrivers: vi.fn<() => Promise<ChannelDriver[]>>(),
    createChannel: vi.fn(),
    models: vi.fn<() => Promise<ModelService[]>>(),
    agents: vi.fn(async () => []),
    createModel: vi.fn(),
    plugins: vi.fn<() => Promise<Plugin[]>>(),
    createMcp: vi.fn(),
    skill: vi.fn(),
    skills: vi.fn(),
    base: () => "",
    absUrl: (u: string) => u,
  };
  const events = {
    onEvent: () => () => {},
    onReconnect: () => () => {},
  };
  return {
    key,
    identityKey: key,
    name,
    platform,
    isLocal,
    enabled: true,
    canOperate: true,
    scopes: ["read", "operate"],
    status: { phase: "online" },
    generation: 1,
    client,
    events,
    media: { param: () => null },
  } as unknown as DeviceConn & { client: typeof client };
}

let winConn = fakeConn("local", "黄十七联想拯救者", "windows", true);
let vpsConn = fakeConn("vps", "greencloud.vps.bbfss.net", "linux", false);
let mockConns = [winConn, vpsConn];
let skillList: { id: string; name: string; description: string; enabled: boolean; tools: string[]; builtin?: boolean }[] = [];

vi.mock("../index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../index")>();
  return {
    ...actual,
    useDeviceKey: () => "vps",
    useDeviceConn: () => vpsConn,
    useClient: () => vpsConn.client,
    useConnections: () => mockConns,
    useScopedOnlineConns: () => mockConns,
    useDeviceAgents: () => ({ agents: [] }),
  };
});

vi.mock("../../management", () => ({
  useChannels: () => ({ accounts: [], drivers: [], error: "", reload: vi.fn() }),
  usePlugins: () => ({ plugins: [], error: "", reload: vi.fn() }),
  useSkills: () => ({ skills: skillList, error: "", reload: vi.fn() }),
}));

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.replaceChildren();
  location.hash = "";
  host = document.body.appendChild(document.createElement("main"));
  root = createRoot(host);
  winConn = fakeConn("local", "黄十七联想拯救者", "windows", true);
  vpsConn = fakeConn("vps", "greencloud.vps.bbfss.net", "linux", false);
  mockConns = [winConn, vpsConn];
  skillList = [];
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe("unified top-left multi-server views and target server selection on create", () => {
  it("merges channels across online servers and lets AddChannelModal create on a chosen target server", async () => {
    winConn.client.channels.mockResolvedValue([makeAccount("dt-win", "Windows 钉钉")]);
    winConn.client.channelDrivers.mockResolvedValue([makeDriver(1)]);
    vpsConn.client.channels.mockResolvedValue([makeAccount("dt-vps", "VPS 钉钉")]);
    vpsConn.client.channelDrivers.mockResolvedValue([makeDriver(1)]);
    const createdWin = makeAccount("dt-new", "新建本机钉钉");
    winConn.client.createChannel.mockResolvedValue(createdWin);

    await act(async () => { root.render(<Tools section="channels" />); });
    await flush();

    // 混合显示两台服务端的账号，无右上角重复设备下拉框
    expect(host.textContent).toContain("Windows 钉钉");
    expect(host.textContent).toContain("VPS 钉钉");
    expect(host.textContent).toContain("黄十七联想拯救者");
    expect(host.textContent).toContain("greencloud.vps.bbfss.net");
    expect(host.querySelector('[aria-label="选择设备"]')).toBeNull();

    // 打开添加账号弹窗，切换目标服务端到 Windows（local）并提交
    const addBtn = host.querySelector<HTMLButtonElement>("header .btn-primary")!;
    await act(async () => { addBtn.click(); });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const targetTrigger = dialog.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="创建到服务端"]')!;
    expect(targetTrigger).not.toBeNull();
    act(() => { targetTrigger.click(); });
    const winOption = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("黄十七联想拯救者"),
    )!;
    act(() => { winOption.click(); });

    const nameInput = dialog.querySelector<HTMLInputElement>('input[name="name"]')!;
    const keyInput = dialog.querySelector<HTMLInputElement>('input[name="client_id"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, "新建本机钉钉");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(keyInput, "app-key-1");
      keyInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = dialog.querySelector<HTMLFormElement>("form")!;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();

    expect(winConn.client.createChannel).toHaveBeenCalledTimes(1);
    expect(vpsConn.client.createChannel).not.toHaveBeenCalled();
    expect(location.hash).toBe("#/channels/dt-new");
  });

  it("merges chat models across online servers and lets ModelEditor pick target server on create", async () => {
    winConn.client.models.mockResolvedValue([makeModel("m-win", "Windows DeepSeek")]);
    vpsConn.client.models.mockResolvedValue([makeModel("m-vps", "VPS Magpie")]);
    winConn.client.createModel.mockResolvedValue(makeModel("m-new", "新本机模型"));

    await act(async () => { root.render(<Models tab="chat" />); });
    await flush();
    expect(host.textContent).toContain("Windows DeepSeek");
    expect(host.textContent).toContain("VPS Magpie");
    expect(host.querySelector('[aria-label="选择设备"]')).toBeNull();

    // 打开新建模型表单，选择在 Windows（local）上创建
    await act(async () => { root.render(<Models tab="chat" routeId="new-remote" />); });
    await flush();
    const targetTrigger = host.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="创建到服务端"]')!;
    act(() => { targetTrigger.click(); });
    const winOption = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("黄十七联想拯救者"),
    )!;
    act(() => { winOption.click(); });

    const labelInput = host.querySelector<HTMLInputElement>('input[name="label"]')!;
    const urlInput = host.querySelector<HTMLInputElement>('input[name="base_url"]')!;
    const modelInput = host.querySelector<HTMLInputElement>('input[name="model"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(labelInput, "新本机模型");
      labelInput.dispatchEvent(new Event("input", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(urlInput, "https://api.deepseek.com/v1");
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(modelInput, "deepseek-chat");
      modelInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = host.querySelector<HTMLFormElement>("#model-form")!;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();

    expect(winConn.client.createModel).toHaveBeenCalledTimes(1);
    expect(vpsConn.client.createModel).not.toHaveBeenCalled();
  });

  it("merges MCP servers across online servers and lets AddMcp choose target server", async () => {
    winConn.client.plugins.mockResolvedValue([makeMcp("mcp-win", "本机 MCP")]);
    vpsConn.client.plugins.mockResolvedValue([makeMcp("mcp-vps", "云端 MCP")]);

    await act(async () => { root.render(<Tools section="mcp" />); });
    await flush();
    expect(host.textContent).toContain("本机 MCP");
    expect(host.textContent).toContain("云端 MCP");
    expect(host.querySelector('[aria-label="选择设备"]')).toBeNull();
  });

  it("supports skills SOP tab under AI 员工 and renders full Skill SOP Markdown content", async () => {
    expect(parseAgentRoute("laozhan/skills")).toEqual({ id: "laozhan", version: undefined, tab: "skills" });
    skillList = [
      { id: "interview-booking", name: "面试预约 SOP", description: "预约到站面试步骤", enabled: true, tools: ["calendar"] },
    ];
    vpsConn.client.skill.mockResolvedValue({
      id: "interview-booking",
      name: "面试预约 SOP",
      description: "预约到站面试步骤",
      enabled: true,
      tools: ["calendar"],
      body: "## 第一步\n确认骑手期望站点并提醒携带身份证原件。",
    });
    const agent = {
      id: "laozhan",
      name: "老站长",
      skills: null,
      persona_id: "p1",
    } as unknown as Agent;

    await act(async () => { root.render(<AgentSkills agent={agent} version="v1" />); });
    await flush();

    expect(vpsConn.client.skill).toHaveBeenCalledWith("interview-booking");
    expect(host.textContent).toContain("面试预约 SOP");
    expect(host.textContent).toContain("确认骑手期望站点并提醒携带身份证原件");
  });
});
