// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DocPane } from "../../pages/Wiki";
import { ApiError, type DeviceConn, type WikiDoc } from "../index";

const client = { base: () => "http://localhost", wikiDoc: vi.fn(), updateWikiDoc: vi.fn() };
const base: WikiDoc = { path: "learned/rules.md", title: "到场须知", body: "原文", category: "", revision: "r1",
  updated: "", agent_access: true, readonly: false, meta: { source: "proposals" } };
let conn: DeviceConn, root: Root, counter = 0;
const noop = () => {};
function device(caps: string[] | null) {
  return { key: "local", generation: 1, identityKey: `wiki-${++counter}`, status: { phase: "online" },
    info: caps ? { capabilities: caps } : null, client, enabled: true, canOperate: true,
    media: { param: () => "" }, events: { onEvent: () => noop, onReconnect: () => noop } } as unknown as DeviceConn;
}
vi.mock("../index", async (orig) => ({ ...await orig<typeof import("../index")>(),
  useClient: () => client, useConnections: () => [conn], useDeviceConn: () => conn }));

beforeEach(() => {
  conn = device(["wiki_write_v1"]);
  client.wikiDoc.mockReset().mockResolvedValue(base);
  client.updateWikiDoc.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.replaceChildren();
  root = createRoot(document.body.appendChild(document.createElement("main")));
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });

const render = async (canWrite = true) => act(async () => root.render(
  <DocPane conn={conn} path={base.path} categories={[]} canWrite={canWrite} onChanged={noop} />));
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const click = async (label: string) => act(async () => button(label)!.click());
async function writeBody(value: string) {
  const el = document.querySelector("textarea")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
  await act(async () => { el.dispatchEvent(new Event("input", { bubbles: true })); });
}

it("edits the source document directly from the reader without a proposal", async () => {
  await render();
  await click("编辑文档");
  await writeBody("到前台登记。");
  client.updateWikiDoc.mockResolvedValue({ ...base, revision: "r2", body: "到前台登记。" });
  await click("保存");
  expect(client.updateWikiDoc).toHaveBeenCalledWith({ path: base.path, revision: "r1", body: "到前台登记。" });
  expect(document.body.textContent).toContain("到前台登记。");
  expect(button("编辑文档")).toBeDefined();
});

it("reviews same-field conflicts and preserves untouched title and newly private access", async () => {
  await render(); await click("编辑文档"); await writeBody("我的修订");
  const latest = { ...base, title: "内部手册", agent_access: false, body: "同事修订", revision: "r2" };
  client.wikiDoc.mockResolvedValue(latest);
  client.updateWikiDoc.mockRejectedValueOnce(new ApiError(409, "stale", "REVISION_CONFLICT"))
    .mockResolvedValue({ ...latest, body: "我的修订", revision: "r3" });
  await click("保存");
  await click("查看最新版本");
  expect(document.querySelector('[role=dialog]')?.textContent).toContain("双方都改了正文");
  await click("保留我的改动");
  expect(document.querySelector<HTMLInputElement>('[name="wiki-title"]')?.value).toBe("内部手册");
  await click("保存");
  expect(client.updateWikiDoc).toHaveBeenLastCalledWith({ path: base.path, revision: "r2", body: "我的修订" });
  expect(document.body.textContent).toContain("仅内部");
});

it("shows why the connection is read only without offering a write", async () => {
  await render(false);
  expect(document.body.textContent).toContain("当前连接仅可阅读");
  expect(button("编辑文档")).toBeUndefined();
  expect(client.updateWikiDoc).not.toHaveBeenCalled();
});

it("keeps source-managed documents read only", async () => {
  client.wikiDoc.mockResolvedValue({ ...base, readonly: true });
  await render();
  expect(document.body.textContent).toContain("请在原始数据源修改");
  expect(button("编辑文档")).toBeUndefined();
});

it("recovers when capability negotiation finishes after the first document read", async () => {
  conn = device([]);
  await render(false);
  expect(document.body.textContent).toContain("更新设备后可编辑");
  Object.assign(conn, { info: { capabilities: ["wiki_write_v1"] } });
  await render();
  expect(client.wikiDoc).toHaveBeenCalledTimes(2);
  expect(button("编辑文档")).toBeDefined();
});
