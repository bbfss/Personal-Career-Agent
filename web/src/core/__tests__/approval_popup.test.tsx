// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnrollRequest } from "../cp-types";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deny = vi.fn(async (_id: string) => {});
const issuePin = vi.fn(async (_id: string, scopes: ("read" | "operate")[]) => ({
  pin: "482916",
  scopes,
  expires_at: Date.now() / 1000 + 300,
}));
const resumePin = vi.fn(async (_id: string) => null as { pin: string; scopes: ("read" | "operate")[]; expires_at: number } | null);
const enroll: { phase: string; incoming: EnrollRequest[]; members: { public_key: string }[]; requests: EnrollRequest[] } = {
  phase: "member",
  incoming: [],
  members: [],
  requests: [],
};
const account = () => ({ requests: enroll.incoming, members: enroll.members, requireApproval: true, fleetHead: { hash: "h", seq: 1 } });

vi.mock("../index", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  denyEnrollRequest: (id: string) => deny(id),
  issueEnrollPinChallenge: (id: string, scopes: ("read" | "operate")[]) => issuePin(id, scopes),
  resumeEnrollPinChallenge: (id: string) => resumePin(id),
  isControlOnly: () => false,
  useAccount: () => account(),
}));
vi.mock("../../components/EnrollWait", () => ({
  useEnrollState: () => ({ ...enroll, requests: enroll.incoming }),
  useSelfKey: () => "self",
  accountError: (e: unknown) => String(e),
}));

const { default: ApprovalBanner } = await import("../../components/ApprovalBanner");

const req = (id: string, name: string, extra: Partial<EnrollRequest> = {}): EnrollRequest => ({
  id, name, account_id: "a", public_key: `pk-${id}`, endpoint_fp: "abcdef0123", kind: "client", platform: "mac",
  head_seq: 1, head_hash: "h", status: "pending", expires_at: Date.now() / 1000 + 300, created_at: Date.now() / 1000,
  supports_pin6: true,
  location: { country: "Shanghai" } as EnrollRequest["location"],
  ...extra,
});

let root: Root;
let host: HTMLDivElement;
const render = () => act(() => root.render(<ApprovalBanner />));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-labelledby="approval-pop-title"]');
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name || b.getAttribute("aria-label") === name)!;

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  enroll.phase = "member";
  enroll.members = [];
  enroll.incoming = [req("r1", "Office Mac"), req("r2", "Pixel")];
  deny.mockClear();
  issuePin.mockClear();
  resumePin.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("right-top approval popup", () => {
  it("shows the pending device with count and switches between requests", async () => {
    await render();
    const card = dialog()!;
    expect(card.className).toContain("corner-pop");
    expect(card.getAttribute("aria-modal")).toBe("false");
    expect(card.textContent).toContain("新设备请求登录");
    expect(card.textContent).toContain("Office Mac");
    expect(card.textContent).toContain("Mac · Shanghai附近");
    expect(card.textContent).toContain("1 / 2");
    await act(() => button("下一台").click());
    expect(dialog()!.textContent).toContain("Pixel");
    expect(button("下一台").disabled).toBe(true);
  });

  it("one-click approve generates and displays the 6-digit PIN inline inside the top-right popup", async () => {
    await render();
    await act(() => button("只读").click());
    await act(async () => button("批准").click());
    expect(issuePin).toHaveBeenCalledWith("r1", ["read"]);
    const card = dialog()!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("登录验证码");
    expect(card.textContent).toContain("482 916");
    expect(card.textContent).toContain("等待新设备输入验证码");
  });

  it("falls back to legacy modal when request does not support pin6", async () => {
    enroll.incoming = [req("r-legacy", "Legacy Desktop", { supports_pin6: false })];
    await render();
    await act(async () => button("批准").click());
    expect(issuePin).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(document.body.textContent).toContain("允许新设备登录？");
  });

  it("deny rejects the current request", async () => {
    await render();
    await act(async () => button("拒绝").click());
    expect(deny).toHaveBeenCalledWith("r1");
  });

  it("Esc snoozes to a pill that re-expands; a new request re-opens and focuses it", async () => {
    await render();
    await act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(dialog()!.className).toContain("corner-pop-out");
    await act(() => vi.advanceTimersByTime(200));
    expect(dialog()).toBeNull();
    const pill = button("2 台设备待批准");
    expect(pill).toBeTruthy();
    await act(() => pill.click());
    expect(dialog()).not.toBeNull();

    await act(() => button("稍后").click());
    await act(() => vi.advanceTimersByTime(200));
    expect(dialog()).toBeNull();
    enroll.incoming = [...enroll.incoming, req("r3", "iPad")];
    await render();
    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain("iPad");
  });

  it("this device waiting for approval shows a status chip, not a dialog", async () => {
    enroll.phase = "waiting";
    enroll.incoming = [];
    await render();
    expect(dialog()).toBeNull();
    const status = document.querySelector('[role="status"].corner-pop')!;
    expect(status.textContent).toContain("本机等待加入信任组");
    expect(status.querySelector("a")!.textContent).toBe("查看进度");
  });
});
