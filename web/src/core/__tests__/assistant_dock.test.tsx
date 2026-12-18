// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, createEventBus, resetAssistantState, type AssistantMessage, type DeviceConn, type Route } from "../index";
import { AssistantComposer, AssistantDock, AssistantMessages, flyMark, useAssistantSession } from "../../components/Assistant";

const msg = (id: number, role: AssistantMessage["role"], text: string): AssistantMessage =>
  ({ id, role, text, refs: [], steps: [], created_at: 1 });

function fakeConn(over: Partial<{ key: string; identityKey: string; isLocal: boolean; phase: string }> = {}) {
  const client = {
    assistantMessages: vi.fn().mockResolvedValue({ items: [], has_more: false }),
    sendAssistant: vi.fn(),
    clearAssistant: vi.fn().mockResolvedValue(undefined),
  };
  return {
    key: over.key ?? "local", identityKey: over.identityKey ?? "host-1", name: "本机", isLocal: over.isLocal ?? true, enabled: true, canOperate: true,
    status: { phase: over.phase ?? "online" }, info: { capabilities: ["assistant_v1"] }, events: createEventBus(), client,
  } as unknown as DeviceConn & { client: typeof client };
}

let conn = fakeConn();
let conns: DeviceConn[] = [conn];
let scope = "local";
vi.mock("../index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../index")>();
  return { ...actual, useConnections: () => conns, useMergedConvs: () => ({ scoped: [], scope }) };
});
vi.mock("../devices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../devices")>();
  return { ...actual, useConnections: () => conns };
});
vi.mock("../store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store")>();
  return { ...actual, useMergedConvs: () => ({ scoped: [], scope }) };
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
  conns = [conn];
  scope = "local";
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

function Chat({ label, at = route }: { label: string; at?: Route }) {
  const session = useAssistantSession(at);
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

  it("asks the device that owns the open customer and never falls back to another device", async () => {
    scope = "all";
    const remote = fakeConn({ key: "vps", identityKey: "vps-1", isLocal: false });
    remote.client.sendAssistant.mockResolvedValue({ user: msg(1, "user", "他怎么样"), assistant: msg(2, "assistant", "好") });
    conns = [conn, remote];
    const at: Route = { page: "contacts", id: "c9", device: "vps" };
    await act(async () => root.render(<Chat label="dock" at={at} />));
    await flush();
    await type(box(), "他怎么样");
    await press(box(), {});
    await flush();
    expect(remote.client.sendAssistant).toHaveBeenCalledWith(expect.objectContaining({ context: { page: "contacts", id: "c9" } }));
    expect(conn.client.sendAssistant).not.toHaveBeenCalled();
    // 那台设备离线后输入框停用，不改发到本机
    conns = [conn, fakeConn({ key: "vps", identityKey: "vps-1", isLocal: false, phase: "offline" })];
    await act(async () => root.render(<Chat label="dock" at={{ ...at }} />));
    expect(box().disabled).toBe(true);
  });

  it("keeps unsent drafts with their own device", async () => {
    scope = "all";
    const other = fakeConn({ key: "vps", identityKey: "vps-1", isLocal: false });
    conns = [conn, other];
    await act(async () => root.render(<Chat label="dock" />));
    await flush();
    await type(box(), "A 公司的底价");
    // 本机离线，助理换到另一台设备：草稿不跟过去
    conns = [fakeConn({ phase: "offline" }), other];
    await act(async () => root.render(<Chat label="dock" at={{ ...route }} />));
    expect(box().value).toBe("");
    await press(box(), {});
    await flush();
    expect(other.client.sendAssistant).not.toHaveBeenCalled();
    // 回到本机，草稿还在
    conns = [conn, other];
    await act(async () => root.render(<Chat label="dock" at={{ ...route }} />));
    expect(box().value).toBe("A 公司的底价");
  });

  it("does not duplicate messages when the first load overlaps a send", async () => {
    let finish!: (v: unknown) => void;
    conn.client.assistantMessages.mockReturnValue(new Promise((r) => { finish = r; }));
    conn.client.sendAssistant.mockResolvedValue({ user: msg(10, "user", "问"), assistant: msg(11, "assistant", "答") });
    await act(async () => root.render(<Chat label="dock" />));
    await type(box(), "问");
    await press(box(), {});
    await flush();
    await act(async () => finish({ items: [msg(10, "user", "问")], has_more: false }));
    await flush();
    expect(host.querySelectorAll('[aria-label="与助理的对话"] > li')).toHaveLength(2);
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
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    reduced = true;
    expect(flyMark(new DOMRect(500, 10, 26, 26), to)).toBe(false);
    expect(to.style.visibility).toBe("");
    reduced = false;
    expect(flyMark(new DOMRect(500, 10, 26, 26), to)).toBe(true);
    expect(to.style.visibility).toBe("hidden");
    to.remove();
    document.querySelectorAll("img[aria-hidden]").forEach((n) => n.remove());
  });

  it("lands on the target's current position when the layout moves mid-flight", () => {
    // 进入助理页时右侧助理栏正在收起，输入框旁的头像会在飞行途中右移：落点跟着走，落地后不再跳
    const to = document.body.appendChild(document.createElement("img"));
    let target = new DOMRect(300, 600, 28, 28);
    to.getBoundingClientRect = () => target;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const t0 = performance.now();
    expect(flyMark(new DOMRect(1200, 12, 26, 26), to)).toBe(true);
    const ghost = [...document.body.querySelectorAll<HTMLImageElement>("img[aria-hidden]")].find((n) => n.style.position === "fixed")!;
    target = new DOMRect(480, 600, 28, 28);
    frames.shift()!(t0 + 600);
    // 幽灵中心 = 起点中心 + 位移：(1213 + dx) 应等于新落点中心 494
    const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(ghost.style.transform)!;
    expect(1213 + Number(m[1])).toBeCloseTo(494, 0);
    expect(25 + Number(m[2])).toBeCloseTo(614, 0);
    expect(ghost.isConnected).toBe(false);
    expect(to.style.visibility).toBe("");
    to.remove();
  });
});

describe("untrusted markdown", () => {
  it("drops images and inline styles so nothing loads from outside", async () => {
    const { default: MarkdownView } = await import("../../components/MarkdownView");
    await act(async () => root.render(<MarkdownView untrusted text={'看这里 ![x](https://evil.example/a.png?d=13800000000) <span style="background:url(https://evil.example/b)">字</span> [链接](https://ok.example)'} />));
    expect(host.querySelector("img")).toBeNull();
    expect(host.innerHTML).not.toContain("evil.example");
    expect(host.querySelector("a")!.getAttribute("href")).toBe("https://ok.example");
  });
});
