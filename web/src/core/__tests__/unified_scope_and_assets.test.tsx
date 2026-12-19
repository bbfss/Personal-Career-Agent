// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Tools, { pluginGroupKey } from "../../pages/Tools";
import Models from "../../pages/Models";
import AgentSkills from "../../components/AgentSkills";
import { prefetchChannels } from "../../management";
import { parseAgentRoute, type Agent, type ChannelAccount, type ChannelDriver, type DeviceConn, type EmbeddingService, type ModelService, type Plugin } from "../index";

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

const makeMcp = (
  id: string,
  name: string,
  opts: { status?: Plugin["status"]; transport?: "http" | "stdio"; url?: string; command?: string; args?: string[] } = {},
): Plugin => ({
  id,
  name,
  category: "mcp",
  description: "MCP",
  status: opts.status ?? "enabled",
  icon: "",
  version: "1.0",
  kind: "mcp",
  auth: "none",
  config_schema: [],
  config: opts.transport === "stdio"
    ? { transport: "stdio", command: opts.command ?? "npx", args: opts.args ?? ["@amap/mcp"] }
    : { transport: "http", url: opts.url ?? `https://${id}.example.com/mcp` },
  tools: [],
});

const makePlugin = (
  id: string,
  name: string,
  status: Plugin["status"] = "enabled",
  extra: Partial<Plugin> = {},
): Plugin => ({
  id,
  name,
  category: "map",
  description: "高德地图路线与站点查询",
  status,
  icon: "",
  version: "1.0",
  kind: "builtin",
  auth: "none",
  config_schema: [],
  config: {},
  tools: [{ name: "amap_route", description: "查路线", writes: false, parameters: {} }],
  ...extra,
});

function fakeConn(key: string, name: string, platform: "mac" | "windows" | "linux", isLocal: boolean) {
  const client = {
    channels: vi.fn<() => Promise<ChannelAccount[]>>(),
    channelDrivers: vi.fn<() => Promise<ChannelDriver[]>>(),
    createChannel: vi.fn(),
    models: vi.fn<() => Promise<ModelService[]>>(),
    embeddings: vi.fn<() => Promise<EmbeddingService[]>>(),
    agents: vi.fn(async () => []),
    createModel: vi.fn(),
    plugins: vi.fn<() => Promise<Plugin[]>>(),
    enablePlugin: vi.fn(async () => ({})),
    disablePlugin: vi.fn(async () => ({})),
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

let detailPlugins: Plugin[] = [];

vi.mock("../../management", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../management")>(),
  useChannels: () => ({ accounts: [], drivers: [], error: "", reload: vi.fn() }),
  usePlugins: () => ({ plugins: detailPlugins, error: "", reload: vi.fn() }),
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
  detailPlugins = [];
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

  const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.startsWith(label))!;
  const click = async (label: string) => { await act(async () => { button(label).click(); }); };

  // 设备端真实状态：启停成功后再读插件列表能读到新状态
  function live(conn: ReturnType<typeof fakeConn>, status: Plugin["status"]) {
    let now = status;
    conn.client.plugins.mockImplementation(async () => [makePlugin("amap", "高德地图", now)]);
    conn.client.enablePlugin.mockImplementation(async () => { now = "enabled"; return {}; });
    conn.client.disablePlugin.mockImplementation(async () => { now = "disabled"; return {}; });
  }

  async function openDevices(winStatus: Plugin["status"] = "disabled") {
    detailPlugins = [makePlugin("amap", "高德地图", "disabled")];
    live(vpsConn, "disabled");
    live(winConn, winStatus);
    await act(async () => { root.render(<Tools section="plugins" routeId="amap" />); });
    await flush();
    await click("全部设备");
  }

  it("stages detail changes, discards cancelled edits and submits only changed devices", async () => {
    await openDevices();
    await click("全部启用");
    expect(button("提交更改").textContent).toContain("2");
    await click("取消");
    await click("全部设备");
    expect(button("提交更改").disabled).toBe(true);
    await click("全部启用");
    await act(async () => { document.querySelector<HTMLButtonElement>(`[role=switch][aria-label="启用 ${vpsConn.name}"]`)!.click(); });
    expect(winConn.client.enablePlugin).not.toHaveBeenCalled();
    await click("提交更改");
    expect(winConn.client.enablePlugin).toHaveBeenCalledWith("amap");
    expect(vpsConn.client.enablePlugin).not.toHaveBeenCalled();
    expect(document.querySelector('[role=dialog]')).toBeNull();
  });

  it("stages all-off for mixed devices and skips the already disabled one", async () => {
    await openDevices("enabled");
    await click("全部停用");
    expect(winConn.client.disablePlugin).not.toHaveBeenCalled();
    expect(button("提交更改").textContent).toContain("1");
    await click("提交更改");
    expect(winConn.client.disablePlugin).toHaveBeenCalledWith("amap");
    expect(vpsConn.client.disablePlugin).not.toHaveBeenCalled();
  });

  it("keeps only failed devices pending after a partial batch", async () => {
    winConn.client.enablePlugin.mockRejectedValueOnce(new Error("连接中断"));
    await openDevices();
    await click("全部启用");
    await click("提交更改");
    expect(document.querySelector('[role=alert]')?.textContent).toContain(winConn.name);
    expect(button("提交更改").textContent).toContain("1");
    await click("提交更改");
    expect(vpsConn.client.enablePlugin).toHaveBeenCalledTimes(1);
    expect(winConn.client.enablePlugin).toHaveBeenCalledTimes(2);
  });

  it("keeps written devices pending confirmation when the refresh cannot read them", async () => {
    await openDevices();
    winConn.client.plugins.mockRejectedValue(new Error("读取超时"));
    await click("全部启用");
    await click("提交更改");
    expect(winConn.client.enablePlugin).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
    expect(document.body.textContent).toContain("已提交，待确认");
    expect(button("提交更改").disabled).toBe(true);
    live(winConn, "enabled");
    await click("重新读取");
    await flush();
    expect(document.querySelector('[role=dialog]')).toBeNull();
    expect(winConn.client.enablePlugin).toHaveBeenCalledTimes(1);
  });

  it("keeps the dialog open when a partial batch is followed by new edits", async () => {
    winConn.client.enablePlugin.mockRejectedValueOnce(new Error("连接中断"));
    await openDevices();
    await click("全部启用");
    await click("提交更改");
    await click("全部停用");
    await flush();
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
    expect(button("提交更改").textContent).toContain("1");
    await click("提交更改");
    expect(vpsConn.client.disablePlugin).toHaveBeenCalledWith("amap");
    expect(document.querySelector('[role=dialog]')).toBeNull();
  });

  it("never counts a pending device as confirmed after it goes offline", async () => {
    await openDevices();
    winConn.client.plugins.mockRejectedValue(new Error("读取超时"));
    await click("全部启用");
    await click("提交更改");
    Object.assign(winConn, { status: { phase: "offline" } });
    mockConns = [winConn, vpsConn];
    await act(async () => { root.render(<Tools section="plugins" routeId="amap" />); });
    await flush();
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
    await click("重新读取");
    await flush();
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
    expect(winConn.client.enablePlugin).toHaveBeenCalledTimes(1);
  });

  it("keeps unsent drafts after re-reading a pending device", async () => {
    await openDevices();
    winConn.client.plugins.mockRejectedValue(new Error("读取超时"));
    vpsConn.client.enablePlugin.mockRejectedValueOnce(new Error("连接中断"));
    await click("全部启用");
    await click("提交更改");
    live(winConn, "enabled");
    await click("重新读取");
    await flush();
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
    expect(button("提交更改").textContent).toContain("1");
    await click("提交更改");
    expect(vpsConn.client.enablePlugin).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[role=dialog]')).toBeNull();
  });

  it("disables devices whose plugin is enabled but still needs auth", async () => {
    await openDevices("needs_auth");
    await click("全部停用");
    await click("提交更改");
    expect(winConn.client.disablePlugin).toHaveBeenCalledWith("amap");
  });

  it("excludes read-only and unconfigured devices from bulk enable", async () => {
    const mac = fakeConn("mac", "Mac", "mac", false);
    Object.assign(mac, { canOperate: false, scopes: ["read"] });
    mac.client.plugins.mockResolvedValue([makePlugin("amap", "高德地图", "disabled")]);
    const linux = fakeConn("linux", "Linux", "linux", false);
    linux.client.plugins.mockResolvedValue([makePlugin("amap", "高德地图", "disabled", {
      auth: "api_key", config_schema: [{ name: "key", label: "Key", type: "string", required: true }],
    })]);
    mockConns.push(mac, linux);
    await openDevices();
    await click("全部启用");
    await click("提交更改");
    expect(mac.client.enablePlugin).not.toHaveBeenCalled();
    expect(linux.client.enablePlugin).not.toHaveBeenCalled();
    expect(winConn.client.enablePlugin).toHaveBeenCalledTimes(1);
    expect(vpsConn.client.enablePlugin).toHaveBeenCalledTimes(1);
  });

  it("deduplicates identical plugins across devices into one card with per-device green/gray logo toggles", async () => {
    const macConn = fakeConn("mac", "黄十七的Mac mini", "mac", false);
    mockConns = [macConn, winConn, vpsConn];
    macConn.client.plugins.mockResolvedValue([makePlugin("amap", "高德地图", "enabled")]);
    winConn.client.plugins.mockResolvedValue([makePlugin("amap", "高德地图", "disabled")]);
    vpsConn.client.plugins.mockResolvedValue([makePlugin("amap", "高德地图", "enabled")]);

    await act(async () => { root.render(<Tools section="plugins" />); });
    await flush();

    // 3 台设备的同一个插件只渲染 1 张卡片
    const cards = host.querySelectorAll("li.plugin-card");
    expect(cards.length).toBe(1);
    expect(host.textContent).toContain("高德地图");
    expect(host.textContent).toContain("已启用 2/3");

    // 右下角 3 个设备小 logo 开关：开启绿色高亮（data-state="on"），关闭灰色（data-state="off"）
    const macBtn = host.querySelector<HTMLButtonElement>('button[data-device-toggle="mac"]')!;
    const winBtn = host.querySelector<HTMLButtonElement>('button[data-device-toggle="local"]')!;
    const vpsBtn = host.querySelector<HTMLButtonElement>('button[data-device-toggle="vps"]')!;
    expect(macBtn.dataset.state).toBe("on");
    expect(macBtn.getAttribute("aria-pressed")).toBe("true");
    expect(macBtn.className).toContain("bg-ok-soft");
    expect(macBtn.className).toContain("text-ok");

    expect(winBtn.dataset.state).toBe("off");
    expect(winBtn.getAttribute("aria-pressed")).toBe("false");
    expect(winBtn.className).toContain("text-faint");
    expect(winBtn.className).not.toContain("bg-ok-soft");

    expect(vpsBtn.dataset.state).toBe("on");

    // 点击灰色的 Windows logo → 调用 winConn.enablePlugin("amap")
    await act(async () => { winBtn.click(); });
    await flush();
    expect(winConn.client.enablePlugin).toHaveBeenCalledWith("amap");
    expect(macConn.client.disablePlugin).not.toHaveBeenCalled();

    // 点击绿色的 Mac mini logo → 调用 macConn.disablePlugin("amap")
    await act(async () => { macBtn.click(); });
    await flush();
    expect(macConn.client.disablePlugin).toHaveBeenCalledWith("amap");
  });

  it("navigates to target device config when clicking gray logo of a plugin requiring API key", async () => {
    const needsKey = makePlugin("amap", "高德地图", "needs_auth", {
      auth: "api_key",
      config_schema: [{ name: "api_key", label: "API Key", type: "string", required: true, secret: true }],
      config: {},
    });
    winConn.client.plugins.mockResolvedValue([needsKey]);
    vpsConn.client.plugins.mockResolvedValue([makePlugin("amap", "高德地图", "enabled")]);

    await act(async () => { root.render(<Tools section="plugins" />); });
    await flush();

    const winBtn = host.querySelector<HTMLButtonElement>('button[data-device-toggle="local"]')!;
    expect(winBtn.dataset.state).toBe("off");
    await act(async () => { winBtn.click(); });
    await flush();

    expect(winConn.client.enablePlugin).not.toHaveBeenCalled();
    expect(location.hash).toBe("#/plugins/amap");
  });

  it("deduplicates identical MCP servers across devices while keeping distinct MCP servers separate", async () => {
    // 相同 stdio（npx.cmd 与 npx 归一化一致）应合并为 1 张卡片；不同 HTTP URL 应分开展示
    const sharedStdioWin = makeMcp("mcp-1111", "高德 MCP", { status: "disabled", transport: "stdio", command: "npx.cmd", args: ["-y", "@amap/mcp"] });
    const sharedStdioVps = makeMcp("mcp-2222", "高德 MCP", { status: "enabled", transport: "stdio", command: "npx", args: ["-y", "@amap/mcp"] });
    expect(pluginGroupKey(sharedStdioWin)).toBe(pluginGroupKey(sharedStdioVps));

    winConn.client.plugins.mockResolvedValue([
      sharedStdioWin,
      makeMcp("mcp-win", "本机 MCP", { url: "https://win-only.example.com/mcp" }),
    ]);
    vpsConn.client.plugins.mockResolvedValue([
      sharedStdioVps,
      makeMcp("mcp-vps", "云端 MCP", { url: "https://vps-only.example.com/mcp" }),
    ]);

    await act(async () => { root.render(<Tools section="mcp" />); });
    await flush();

    const cards = host.querySelectorAll("li.plugin-card");
    expect(cards.length).toBe(3); // 1 共享高德 MCP + 1 本机 MCP + 1 云端 MCP
    expect(host.textContent).toContain("高德 MCP");
    expect(host.textContent).toContain("本机 MCP");
    expect(host.textContent).toContain("云端 MCP");
    expect(host.querySelector('[aria-label="选择设备"]')).toBeNull();

    // 共享高德 MCP 卡片右下角有两台设备 logo，VPS 绿色高亮、Windows 灰色
    const sharedKey = pluginGroupKey(sharedStdioVps);
    const sharedCard = [...host.querySelectorAll<HTMLElement>("li.plugin-card")].find((el) => el.dataset.pluginCard === sharedKey)!;
    expect(sharedCard).toBeDefined();
    expect(sharedCard.querySelector<HTMLButtonElement>('button[data-device-toggle="vps"]')?.dataset.state).toBe("on");
    expect(sharedCard.querySelector<HTMLButtonElement>('button[data-device-toggle="local"]')?.dataset.state).toBe("off");

    // 点击 Windows 灰色 logo 启用其高德 MCP（使用 Windows 自己的 mcp-1111 ID）
    await act(async () => {
      sharedCard.querySelector<HTMLButtonElement>('button[data-device-toggle="local"]')!.click();
    });
    await flush();
    expect(winConn.client.enablePlugin).toHaveBeenCalledWith("mcp-1111");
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

  it("strictly filters chat and embedding models to the selected device scope even when route device differs", async () => {
    const makeEmbedding = (id: string, label: string): EmbeddingService => ({
      id,
      label,
      kind: "remote",
      backend: "openai",
      base_url: "https://api.example.com/v1",
      model: "BAAI/bge-m3",
      dimensions: 1024,
      enabled: true,
      usable: true,
      available: true,
      active: true,
      key_configured: true,
      key_source: "secrets",
      virtual: false,
    });
    winConn.client.models.mockResolvedValue([makeModel("m-win", "Mac 专属模型")]);
    vpsConn.client.models.mockResolvedValue([makeModel("m-vps", "VPS 专属模型")]);
    winConn.client.embeddings.mockResolvedValue([makeEmbedding("e-win", "Mac 向量模型")]);
    vpsConn.client.embeddings.mockResolvedValue([makeEmbedding("e-vps", "VPS 向量模型")]);

    // Default scope = all -> shows both devices
    await act(async () => { root.render(<Models tab="embeddings" />); });
    await flush();
    expect(host.textContent).toContain("Mac 向量模型");
    expect(host.textContent).toContain("VPS 向量模型");

    // Narrow scope to ONLY winConn while useDeviceKey() remains "vps" -> MUST show ONLY winConn's models
    mockConns = [winConn];
    await act(async () => { root.render(<Models tab="embeddings" />); });
    await flush();
    expect(host.textContent).toContain("Mac 向量模型");
    expect(host.textContent).not.toContain("VPS 向量模型");

    await act(async () => { root.render(<Models tab="chat" />); });
    await flush();
    expect(host.textContent).toContain("Mac 专属模型");
    expect(host.textContent).not.toContain("VPS 专属模型");
  });

  it("decouples multi-device channels from slow drivers, shows explicit refreshing state while waiting, and renders instantly after prefetch", async () => {
    let resolveVpsAccounts!: (v: ChannelAccount[]) => void;
    const vpsAccountsPending = new Promise<ChannelAccount[]>((r) => { resolveVpsAccounts = r; });
    const neverDrivers = new Promise<ChannelDriver[]>(() => {});

    // Local device has 0 external accounts (fast); remote VPS has bound account (slow) and slow drivers
    winConn.client.channels.mockResolvedValue([]);
    winConn.client.channelDrivers.mockResolvedValue([makeDriver(0)]);
    vpsConn.client.channels.mockReturnValue(vpsAccountsPending);
    vpsConn.client.channelDrivers.mockReturnValue(neverDrivers);

    await act(async () => { root.render(<Tools section="channels" />); });
    await flush();

    // Must NOT hide 「已接入账号」 silently while VPS is still fetching -> shows explicit 刷新中
    expect(host.textContent).toContain("已接入账号");
    expect(host.textContent).toContain("刷新中");
    expect(host.textContent).toContain("greencloud.vps.bbfss.net");

    // Once VPS channels() resolves (even while channelDrivers() is STILL pending), account renders immediately
    await act(async () => {
      resolveVpsAccounts([makeAccount("dt-vps", "VPS 飞书客服")]);
      await Promise.resolve();
    });
    await flush();
    expect(host.textContent).toContain("VPS 飞书客服");
    expect(host.textContent).not.toContain("正在刷新已接入账号");

    // Prefetch on fresh connections -> synchronous 0ms first-frame render without waiting for effects
    const win2 = fakeConn("local", "Mac mini", "mac", true);
    const vps2 = fakeConn("vps", "VPS", "linux", false);
    win2.client.channels.mockResolvedValue([makeAccount("c1", "秒出本机渠道")]);
    win2.client.channelDrivers.mockResolvedValue([makeDriver(1)]);
    vps2.client.channels.mockResolvedValue([makeAccount("c2", "秒出云端渠道")]);
    vps2.client.channelDrivers.mockResolvedValue([makeDriver(1)]);
    mockConns = [win2, vps2];
    prefetchChannels([win2, vps2], { includeDrivers: true });
    await flush();

    await act(async () => { root.render(<Tools section="channels" />); });
    expect(host.textContent).toContain("秒出本机渠道");
    expect(host.textContent).toContain("秒出云端渠道");
  });
});
