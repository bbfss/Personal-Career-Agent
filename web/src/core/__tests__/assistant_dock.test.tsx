// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, createEventBus, resetAssistantState, type AssistantMessage, type DeviceConn, type Route } from "../index";
import { AssistantComposer, AssistantDock, AssistantMessages, flyMark, useAssistantSession } from "../../components/Assistant";

const msg = (id: number, role: AssistantMessage["role"], text: string): AssistantMessage =>
  ({ id, role, text, refs: [], steps: [], created_at: 1 });

function fakeConn() {
  const client = {
    assistantMessages: vi.fn().mockResolvedValue({ items: [], has_more: false }),
    sendAssistant: vi.fn(),
    clearAssistant: vi.fn().mockResolvedValue(undefined),
  };
  return {
    key: "local", identityKey: "host-1", name: "本机", isLocal: true, enabled: true, canOperate: true,
    status: { phase: "online" }, info: { capabilities: ["assistant_v1"] }, events: createEventBus(), client,
  } as unknown as DeviceConn & { client: typeof client };
}

let conn = fakeConn();
vi.mock("../index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../index")>();
  return { ...actual, useConnections: () => [conn], useMergedConvs: () => ({ scoped: [], scope: "local" }) };
});

vi.mock("../devices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../devices")>();
  return { ...actual, useConnections: () => [conn] };
});

let reduced = false;
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: q.includes("reduced-motion") ? reduced : true, media: q,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
  reduced = false;
  resetAssistantState();
  conn = fakeConn();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const route: Route = { page: "contacts", device: "local" };

function Chat({ label }: { label: string }) {
  const session = useAssistantSession(route);
  return <section aria-label={label}><AssistantMessages session={session} /><AssistantComposer session={session} /></section>;
}

const box = (label = "dock") => host.querySelector<HTMLTextAreaElement>(`[aria-label="${label}"] textarea`)!;
async function type(el: HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const press = (el: HTMLElement, init: KeyboardEventInit) =>
  act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })); });

describe("assistant dock", () => {
  it("sends on Enter but not on Shift+Enter or while an IME is composing", async () => {
    conn.client.sendAssistant.mockResolvedValue({ user: msg(1, "user", "谁没回复"), assistant: msg(2, "assistant", "张三") });
    await act(async () => root.render(<Chat label="dock" />));
    await flush();
    await type(box(), "谁没回复");
    await press(box(), { shiftKey: true });
    await press(box(), { isComposing: true });
    expect(conn.client.sendAssistant).not.toHaveBeenCalled();
    await press(box(), {});
    await flush();
    expect(conn.client.sendAssistant).toHaveBeenCalledWith(expect.objectContaining({ text: "谁没回复", context: { page: "contacts" } }));
    expect(box().value).toBe("");
  });

  it("shows the same conversation in the dock and on the assistant page", async () => {
    conn.client.sendAssistant.mockResolvedValue({ user: msg(1, "user", "本周新增"), assistant: msg(2, "assistant", "新增 3 位") });
    await act(async () => root.render(<><Chat label="dock" /><Chat label="page" /></>));
    await flush();
    await type(box("dock"), "本周新增");
    await press(box("dock"), {});
    await flush();
    for (const label of ["dock", "page"]) expect(host.querySelector(`[aria-label="${label}"]`)!.textContent).toContain("新增 3 位");
  });

  it("points to model settings when no model is configured and restores the draft", async () => {
    conn.client.sendAssistant.mockRejectedValue(new ApiError(409, "请先配置模型服务", "ASSISTANT_NO_MODEL"));
    await act(async () => root.render(<Chat label="dock" />));
    await flush();
    await type(box(), "你好");
    await press(box(), {});
    await flush();
    expect(host.querySelector<HTMLAnchorElement>('[role=alert] a')!.textContent).toBe("去配置模型");
    expect(box().value).toBe("你好");
    expect(host.querySelector('[aria-label="与助理的对话"]')!.textContent).not.toContain("你好");
  });

  it("hides the dock on the assistant page and shows it elsewhere", async () => {
    await act(async () => root.render(<AssistantDock route={{ page: "home", id: "assistant", device: "local" }} />));
    expect(host.querySelector('aside[aria-label="助理"]')!.getAttribute("aria-hidden")).toBe("true");
    await act(async () => root.render(<AssistantDock route={{ page: "contacts", device: "local" }} />));
    expect(host.querySelector('aside[aria-label="助理"]')!.getAttribute("aria-hidden")).toBe("false");
  });

  it("skips the flight under reduced motion", () => {
    const to = document.body.appendChild(document.createElement("img"));
    to.getBoundingClientRect = () => new DOMRect(10, 10, 28, 28);
    const animate = vi.fn(() => ({}) as Animation);
    vi.stubGlobal("HTMLElement", HTMLElement);
    Object.assign(HTMLElement.prototype, { animate });
    reduced = true;
    expect(flyMark(new DOMRect(500, 10, 26, 26), to)).toBe(false);
    reduced = false;
    expect(flyMark(new DOMRect(500, 10, 26, 26), to)).toBe(true);
    expect(animate).toHaveBeenCalledTimes(1);
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
    expect(to.style.visibility).toBe("hidden");
  });
});
