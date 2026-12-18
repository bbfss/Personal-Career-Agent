// @vitest-environment jsdom
// 发送前：改稿、回复思路、写工具拒绝理由一次提交；发送后：纠正、撤销与回放只走 corrections/replay，不重发给客户
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ActiveDraft, Message } from "../types";

const client = {
  sendDraft: vi.fn(async (..._args: unknown[]) => ({ messages: [], action_results: [], draft: null, annotation: null })),
  corrections: vi.fn(async (..._args: unknown[]) => [{ id: "c1", time: 1, rule_ids: ["r1"], note: "先问城市", reply: "你在哪个城市？", undo: "" }]),
  correct: vi.fn(async (_cid: string, _mid: number, body: { undo?: string; strategy?: string; reply?: string }) =>
    body.undo ? { id: "c2", time: 2, rule_ids: [], note: "", reply: "", undo: body.undo } : { id: "c3", time: 3, rule_ids: ["r2"], note: body.strategy, reply: body.reply, undo: "" }),
  replayReply: vi.fn(async (..._args: unknown[]) => ({ reply: "你在哪个城市？", status: "pass", reason: "先确认城市" })),
};
vi.mock("../index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../index")>()),
  useDeviceConn: () => null,
  useClient: () => client,
}));
const { CollabApprovalCard, LearningControls } = await import("../../pages/Chat");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  Object.values(client).forEach((fn) => fn.mockClear());
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const button = (name: string) => {
  const hit = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name);
  if (!hit) throw new Error(`missing button ${name}`);
  return hit;
};
const field = (label: string) => {
  const el = document.body.querySelector<HTMLTextAreaElement | HTMLInputElement>(`[aria-label="${label}"]`);
  if (!el) throw new Error(`missing field ${label}`);
  return el;
};
const labelled = (label: string) => {
  const el = [...document.body.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))?.querySelector("textarea");
  if (!el) throw new Error(`missing ${label}`);
  return el;
};
function type(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = async (el: HTMLElement) => act(async () => { el.click(); });

it("keeps retired annotation entry points out of the chat", () => {
  const chat = readFileSync("src/pages/Chat.tsx", "utf8");
  expect(chat).not.toMatch(/AnnotationPopover|useBubbleSelection|代替回答|指出错误|saveAnnotation/);
});

it("sends the edited draft with reply reasoning and a rejected write tool's reason in one request", async () => {
  const draft = {
    id: "d1", contact_id: "c1", text: "原稿", bubbles: ["原稿"], tool_trace: [], status: "pending", meta: {}, created_at: 1, updated_at: 1,
    pending_actions: [{ id: "a1", name: "update_rider_profile", arguments: { city: "杭州" }, writes: true }],
  } as ActiveDraft;
  act(() => root.render(
    <CollabApprovalCard id="c1" draft={draft} onManualReply={() => {}} onReplyView={() => {}} onCleared={() => {}} onRegenerated={() => {}} />,
  ));
  await click(button("编辑草稿"));
  type(field("编辑草稿内容"), "改后的回复");
  type(field("回复思路"), "先确认城市再推荐");
  await click(button("保存"));
  const group = document.body.querySelector('[aria-label$="：同意或拒绝"]')!;
  await click([...group.querySelectorAll("button")].find((b) => b.textContent?.trim() === "拒绝")!);
  type(document.body.querySelector<HTMLTextAreaElement>('[aria-label^="拒绝「"]')!, "城市还没确认");
  await click(button("发送改稿"));
  expect(client.sendDraft).toHaveBeenCalledTimes(1);
  expect(client.sendDraft).toHaveBeenCalledWith("c1", "d1", {
    bubbles: ["改后的回复"],
    comment: "先确认城市再推荐",
    approved_action_ids: [],
    rejected_action_reasons: { a1: "城市还没确认" },
  });
});

it("learns, undoes and replays a sent reply without sending anything to the customer", async () => {
  const m = { id: 7, contact_id: "c1", role: "agent", kind: "text", text: "直接来面试吧", meta: {}, created_at: 1 } as Message;
  act(() => root.render(<LearningControls m={m} />));
  await click(button("纠正回复"));
  expect(client.corrections).toHaveBeenCalledWith("c1", 7);
  expect(document.body.textContent).toContain("先问城市");

  await click(button("撤销纠正"));
  expect(client.correct).toHaveBeenLastCalledWith("c1", 7, { undo: "c1" });

  type(labelled("回复思路"), "先问城市");
  type(labelled("正确回复"), "你在哪个城市呀？");
  await click(button("保存并学习"));
  expect(client.correct).toHaveBeenLastCalledWith("c1", 7, { strategy: "先问城市", reply: "你在哪个城市呀？" });

  await click(button("试回复并评判"));
  expect(client.replayReply).toHaveBeenCalledWith("c1", 7);
  expect(document.body.textContent).toContain("pass · 先确认城市");
  expect(client.sendDraft).not.toHaveBeenCalled();
});
