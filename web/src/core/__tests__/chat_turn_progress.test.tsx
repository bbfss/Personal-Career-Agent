// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ContactPane from "../../pages/Chat";
import { DeviceContext, getConn } from "../devices";
import type { TurnProgress } from "../types";
import { createHarness, reply } from "./harness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let harness: ReturnType<typeof createHarness>, root: Root, host: HTMLDivElement;
let phase: TurnProgress | null;
const contact = (id: string) => ({ id, meta: { name: id }, body: "", schema: [], handoffs: [],
  conversation: { contact_id: id, channel: "web", status: "bot", updated_at: 1, unread: 0 },
  ai_pending: !!phase && !phase.remaining_ms, ai_progress: phase });
const draw = async (id = "c1", device = "local") => {
  await act(async () => {
    root.render(<DeviceContext.Provider value={device}><ContactPane id={id} docked profileOpen={false}
      setProfileOpen={() => {}} onBack={() => {}} /></DeviceContext.Provider>);
  });
};
beforeEach(async () => {
  phase = null;
  harness = createHarness();
  for (const key of ["local", "peer"]) {
    const device = harness.add(key);
    for (const id of ["c1", "c2"]) {
      device.routes[`GET /api/contacts/${id}`] = () => reply(contact(id));
      device.routes[`GET /api/contacts/${id}/annotations`] = () => reply([]);
      device.routes[`GET /api/contacts/${id}/messages`] = () => reply([]);
    }
  }
  harness.start();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await harness.boot();
});
afterEach(() => { act(() => root.unmount()); host.remove(); harness.stop(); });

it("the conversation composer shows only this device and customer's real steps; no draft content or tool results", async () => {
  await draw();
  expect(host.querySelector("textarea")).toBeTruthy();
  expect(host.textContent).not.toContain("AI 进度");
  const snapshot: TurnProgress = { turn_id: "t1", steps: ["context", "knowledge", "composing"] };
  await act(async () => {
    getConn("peer")!.events.emit({ type: "agent_progress", contact_id: "c1", progress: snapshot });
    getConn("local")!.events.emit({ type: "agent_progress", contact_id: "c2", progress: snapshot });
  });
  expect(host.textContent).not.toContain("AI 进度");
  await act(async () => getConn("local")!.events.emit({ type: "agent_progress", contact_id: "c1",
    progress: { ...snapshot, steps: [...snapshot.steps, "PRIVATE-NEW-CODE" as never] } }));
  expect(host.querySelector('[aria-label="AI 当前步骤"]')?.textContent).toBe("准备回复");
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="展开本轮步骤"]')!;
  await act(async () => button.click());
  expect(host.querySelector("ol:not([hidden])")?.textContent).toContain("查询知识库");
  expect(host.textContent).not.toContain("PRIVATE");
  expect(host.querySelector("textarea")?.value).toBe("");
  await draw("c2");
  expect(host.textContent).not.toContain("AI 进度");
  await draw("c1", "peer");
  expect(host.textContent).not.toContain("AI 进度");
});

it("hydrates a live send, shows an uncertain receipt without claiming success, then expires it", async () => {
  phase = { turn_id: "t", steps: ["composing", "sending"] };
  await draw();
  expect(host.querySelector('[aria-label="AI 当前步骤"]')?.textContent).toBe("正在发送");
  phase = { ...phase, steps: ["sending", "check_delivery"], remaining_ms: 800 };
  await act(async () => getConn("local")!.events.emit({ type: "agent_turn", contact_id: "c1", active: false, progress: phase }));
  expect(host.querySelector('[aria-label="AI 当前步骤"]')?.textContent).toBe("请核对发送结果");
  expect(host.textContent).not.toContain("消息已发出");
  await act(async () => { await vi.advanceTimersByTimeAsync(1001); });
  expect(host.textContent).not.toContain("AI 进度");
});

it("keeps a safe generic fallback for devices with only the old busy signal", async () => {
  await draw();
  await act(async () => getConn("local")!.events.emit({ type: "agent_turn", contact_id: "c1", active: true }));
  expect(host.querySelector('[aria-label="AI 当前步骤"]')?.textContent).toBe("正在回复");
  expect(host.querySelector('button[aria-label="展开本轮步骤"]')).toBeNull();
  await act(async () => getConn("local")!.events.emit({ type: "agent_turn", contact_id: "c1", active: false }));
  expect(host.textContent).not.toContain("AI 进度");
});

it("does not overwrite a newer event with a slow contact response and hides on human takeover", async () => {
  let finish!: (r: Response) => void;
  harness.devices.get("local")!.routes["GET /api/contacts/c1"] = () => new Promise(r => { finish = r; });
  await draw();
  await act(async () => {
    getConn("local")!.events.emit({ type: "agent_progress", contact_id: "c1", progress: { turn_id: "t", steps: ["knowledge"] } });
    finish(reply(contact("c1")));
  });
  expect(host.querySelector('[aria-label="AI 当前步骤"]')?.textContent).toBe("查询知识库");
  await act(async () => getConn("local")!.events.emit({ type: "conversation", contact_id: "c1", status: "human" }));
  expect(host.textContent).not.toContain("AI 进度");
});

it.each([
  ["review", "草稿待审核"], ["failed", "本轮处理失败"], ["delivered", "消息已发出"],
] as const)("shows the real terminal status %s above the mobile composer", async (step, label) => {
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("max-width"), addEventListener() {}, removeEventListener() {} }));
  phase = { turn_id: "mobile", steps: ["composing", step], remaining_ms: 1000 };
  await draw();
  expect(host.querySelector('[aria-label="AI 当前步骤"]')?.textContent).toBe(label);
  expect(host.querySelector('button[aria-label="附件和表情"]')).toBeTruthy();
});
