// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { ApiError } from "../api";
import type { ChannelAccount } from "../types";
import { UnconfirmedMutation } from "../tunnel/mux";
import { hasUnsaved } from "../../ui";
import Agents from "../../pages/Agents";

const client = {
  agent: vi.fn(), createAgent: vi.fn(), createAgentVersion: vi.fn(), patchAgent: vi.fn(), saveAgentVersion: vi.fn(),
  models: async () => [], embeddings: async () => [],
};
const conn = { client, canOperate: true, enabled: true, identityKey: "device", scopes: ["operate"], status: { phase: "online" },
  media: { param: () => "" }, events: { onEvent: vi.fn(), onReconnect: vi.fn(), emit: vi.fn() } };
const refresh = vi.fn();
let channelAccounts: Pick<ChannelAccount, "id" | "driver" | "channel_type" | "name" | "status">[] = [];
vi.mock("../index", async importOriginal => ({
  ...await importOriginal<typeof import("../index")>(),
  supports: () => true, useDeviceKey: () => "local", useDeviceConn: () => conn, useConnections: () => [conn],
  useClient: () => client, useConvStore: () => "local", useWriteTarget: () => ({ device: "local", canWrite: true, conn }),
  useDeviceAgents: () => ({ agents: [], refresh }),
}));
vi.mock("../../management", async importOriginal => ({
  ...await importOriginal<typeof import("../../management")>(),
  usePlugins: () => ({ data: [] }), useSkills: () => ({ data: [] }), useChannels: () => ({ accounts: channelAccounts, drivers: [] }),
}));

const base = { id: "one", name: "One", avatar: "", description: "", enabled: true, default: false,
  persona_id: "one", version: "v0", active_version: "v0", versions: ["v0", "v1"], version_revision: "start",
  settings_revision: "settings", channels: [], tools: [], skills: [], model: {}, persona: "original", playbook: "base" };
let root: Root;
beforeEach(() => {
  channelAccounts = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.replaceChildren();
  root = createRoot(document.body.appendChild(document.createElement("main")));
  client.agent.mockReset().mockResolvedValue(base);
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); vi.clearAllMocks(); });
const render = async (routeId: string) => act(async () => root.render(<Agents routeId={routeId} onSavedRoute={() => {}} />));
const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label)!;
const click = async (label: string) => act(async () => button(label).click());
async function edit(selector: string, value: string) {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  await act(async () => { field.dispatchEvent(new Event("input", { bubbles: true })); });
}

it("blocks parallel field splicing on 409 conflict and lets user save intact draft as a new version", async () => {
  await render("one");
  expect(document.querySelector('[aria-label="人设"]')).toBeNull();
  await edit('[aria-label="接待规则"]', "mine");
  const latest = { ...base, version_revision: "latest", model: { ...base.model, model: "remote-m" }, playbook: base.playbook };
  client.agent.mockResolvedValue(latest);
  client.saveAgentVersion.mockRejectedValueOnce(new ApiError(409, "changed", "REVISION_CONFLICT"));
  client.createAgentVersion.mockResolvedValueOnce({ ...base, version: "v2", versions: ["v0", "v1", "v2"], persona: "original", playbook: "mine" });
  await click("保存");
  expect(client.saveAgentVersion).toHaveBeenCalledWith("one", "v0", { playbook: "mine", expected_revision: "start" });
  expect(client.agent).toHaveBeenCalledTimes(2);
  // Remote model MUST NOT be spliced into the local version draft
  expect(document.querySelector<HTMLInputElement>('input[name="model"]')!.value).toBe("");
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="接待规则"]')!.value).toBe("mine");
  expect(button("保存").disabled).toBe(true);
  // Clicking「存为新版本」in the conflict banner creates a clean new version with the complete intact draft
  const bannerCreate = [...document.querySelectorAll('[role="status"] button')].find(b => b.textContent === "存为新版本")!;
  await act(async () => (bannerCreate as HTMLButtonElement).click());
  await click("创建版本");
  expect(client.createAgentVersion).toHaveBeenCalledWith("one", expect.objectContaining({
    from_version: "v0", persona: "original", playbook: "mine", model: {}, activate: false,
  }));
});

it("allows explicit overwrite with intact local draft after choosing 保留我的 on conflict", async () => {
  await render("one");
  await edit('[aria-label="接待规则"]', "mine");
  const latest = { ...base, version_revision: "latest", playbook: "theirs", persona: "remote" };
  client.agent.mockResolvedValue(latest);
  client.saveAgentVersion.mockRejectedValueOnce(new ApiError(409, "changed", "REVISION_CONFLICT")).mockResolvedValue(latest);
  await click("保存");
  expect(button("保存").disabled).toBe(true);
  await click("保留我的");
  await click("保存");
  expect(client.saveAgentVersion).toHaveBeenLastCalledWith("one", "v0", { persona: "original", playbook: "mine", expected_revision: "latest" });
});

it.each(["new", "one"])("reuses the creation key on a retry and renews it after an edit (%s)", async route => {
  const create = route === "new" ? client.createAgent : client.createAgentVersion;
  create.mockRejectedValue(new UnconfirmedMutation());
  await render(route);
  if (route === "new") await edit("#agent-new input", "Name");
  else await click("新建版本");
  const submit = route === "new" ? "创建员工" : "创建版本";
  await click(submit); await click(submit);
  if (route === "new") await edit("#agent-new input", "Other");
  else await act(async () => document.querySelector<HTMLInputElement>('[role="dialog"] input')!.click());
  await click(route === "new" ? submit : "创建并设为线上");
  const ids = create.mock.calls.map(args => args[args.length - 1].client_request_id);
  expect(ids[0]).toBeTruthy();
  expect(ids).toHaveLength(3);
  expect(ids[1]).toBe(ids[0]); expect(ids[2]).not.toBe(ids[0]);
});

it("retains settings drafts across versions and still guards leaving the employee", async () => {
  await render("one/setup");
  await edit('input[name="name"]', "draft");
  expect(hasUnsaved(true)).toBe(false);
  expect(hasUnsaved()).toBe(true);
  client.agent.mockResolvedValue({ ...base, version: "v1" });
  await render("one@v1/setup");
  expect(document.querySelector<HTMLInputElement>('[name="name"]')!.value).toBe("draft");
});

it("keeps the local settings draft and uses the refreshed settings revision on retry", async () => {
  await render("one/setup");
  await edit('input[name="name"]', "local name");
  const latest = { ...base, settings_revision: "latest", avatar: "remote avatar" };
  client.agent.mockResolvedValue(latest);
  client.patchAgent.mockRejectedValueOnce(new ApiError(409, "changed", "REVISION_CONFLICT")).mockResolvedValue(latest);
  await click("保存");
  expect(client.patchAgent).toHaveBeenCalledWith("one", { name: "local name", expected_settings_revision: "settings" });
  expect(document.querySelector<HTMLInputElement>('[name="avatar"]')!.value).toBe("remote avatar");
  await click("保存");
  expect(client.patchAgent).toHaveBeenLastCalledWith("one", { name: "local name", expected_settings_revision: "latest" });
});

it("highlights inherited account cards as platform rules change without creating account overrides", async () => {
  channelAccounts = [
    { id: "wx-main", name: "微信主账号", channel_type: "wechat", driver: "wechat-channel", status: "disabled" },
    { id: "fs-main", name: "飞书主账号", channel_type: "feishu", driver: "feishu", status: "connected" },
  ];
  await render("one/setup");
  const account = (name: string) => document.querySelector<HTMLInputElement>(`[aria-label="指定账号 ${name}"]`)!;
  const wechatCard = account("微信主账号").closest("label")!;
  const feishuCard = account("飞书主账号").closest("label")!;
  const wechat = [...document.querySelectorAll<HTMLLabelElement>('[aria-label="按平台分配"] label')]
    .find(label => label.textContent?.includes("微信") && !label.textContent?.includes("企业微信"))!.querySelector("input")!;
  expect(wechatCard.textContent).toContain("未指定");

  await act(async () => wechat.click());
  expect(wechatCard.textContent).toContain("跟随平台");
  expect(wechatCard.textContent).toContain("已停用");
  expect(wechatCard.classList.contains("assign-card-platform")).toBe(true);
  expect(account("微信主账号").checked).toBe(false);
  expect(feishuCard.textContent).toContain("未指定");

  await act(async () => account("微信主账号").click());
  await act(async () => wechat.click());
  expect(account("微信主账号").checked).toBe(true);
  expect(wechatCard.classList.contains("assign-card-on")).toBe(true);
  expect(wechatCard.textContent).not.toContain("跟随平台");
});
