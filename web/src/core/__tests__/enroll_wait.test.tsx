// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnrollRequest } from "../cp-types";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const nowSec = () => Math.floor(Date.now() / 1000);
const makeReq = (id: string, extra: Partial<EnrollRequest> = {}): EnrollRequest => ({
  id,
  account_id: "acct-1",
  public_key: "pk-mobile",
  endpoint_fp: "fp-mobile",
  kind: "client",
  name: "iPhone · Safari",
  platform: "web",
  head_seq: 1,
  head_hash: "head-1",
  status: "pending",
  expires_at: nowSec() + 300,
  created_at: nowSec(),
  supports_pin6: true,
  auto_eligible: false,
  ...extra,
});

const accountState = {
  presenceReady: true,
  session: "ok" as const,
  revoked: false,
  desktopDownloadUrl: null,
  requireApproval: true,
  pinRejected: null as { requestId: string; attemptsLeft: number; seq: number } | null,
  account: { id: "acct-1", display_name: "Demo", contact_email: "demo@example.com" },
  identities: [],
  providers: [],
  devices: [],
  endpoints: [],
  requests: [] as EnrollRequest[],
  members: [{ public_key: "pk-approver", scopes: ["read", "operate"] as const, targets: "*" as const }],
  fleetHead: { seq: 1, hash: "head-1" },
  error: null,
};

const refreshDirectory = vi.fn(async () => accountState);
const submitEnrollPin = vi.fn(async (_id: string, _pin: string) => ({ attempt: 1 }));
const submitEnrollRequest = vi.fn(async () => accountState);

vi.mock("../index", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAccountState: () => accountState,
  useAccount: () => accountState,
  useConn: () => ({ info: { public_key: "pk-mobile" } }),
  isControlOnly: () => true,
  isMock: () => false,
  refreshDirectory: () => refreshDirectory(),
  submitEnrollPin: (id: string, pin: string) => submitEnrollPin(id, pin),
  submitEnrollRequest: () => submitEnrollRequest(),
  getEnrollConfirmation: vi.fn(),
  getHostConn: vi.fn(),
  recordPinRejected: vi.fn(),
}));

vi.mock("../tunnel/crypto", () => ({
  loadIdentity: vi.fn(async () => ({ pub: "pk-mobile" })),
}));

const {
  default: EnrollWait,
  selectOwnEnrollRequest,
  selectIncomingEnrollRequests,
} = await import("../../components/EnrollWait");

let root: Root;
let host: HTMLDivElement;

const render = async () => {
  await act(async () => {
    root.render(<EnrollWait />);
  });
  await act(async () => {
    await Promise.resolve();
  });
};

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  accountState.requests = [makeReq("req-1", { challenge_nonce: null, challenge_mode: null })];
  accountState.pinRejected = null;
  refreshDirectory.mockClear();
  refreshDirectory.mockImplementation(async () => accountState);
  submitEnrollPin.mockClear();
  submitEnrollRequest.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

describe("enrollment request selection", () => {
  it("selectOwnEnrollRequest prefers an active challenged request over a newer unchallenged duplicate", () => {
    const now = nowSec();
    const olderChallenged = makeReq("r1", {
      created_at: now - 20,
      challenge_nonce: "nonce-1",
      challenge_mode: "pin6",
      approver_public_key: "pk-approver",
    });
    const newerUnchallenged = makeReq("r2", {
      created_at: now - 5,
      challenge_nonce: null,
      challenge_mode: null,
    });
    expect(selectOwnEnrollRequest([olderChallenged, newerUnchallenged], "pk-mobile", "head-1", now)?.id).toBe("r1");
  });

  it("selectIncomingEnrollRequests deduplicates multiple pending rows for the same device key", () => {
    const now = nowSec();
    const r1 = makeReq("r1", { created_at: now - 30 });
    const r2 = makeReq("r2", { created_at: now - 5 });
    const list = selectIncomingEnrollRequests([r1, r2], [], true, "pk-approver", "head-1", now);
    expect(list.map((r) => r.id)).toEqual(["r2"]);

    const r1Challenged = makeReq("r1", {
      created_at: now - 30,
      challenge_nonce: "nonce-1",
      challenge_mode: "pin6",
      approver_public_key: "pk-approver",
    });
    const listChallenged = selectIncomingEnrollRequests([r1Challenged, r2], [], true, "pk-approver", "head-1", now);
    expect(listChallenged.map((r) => r.id)).toEqual(["r1"]);
  });
});

describe("mobile 2FA verification code input in EnrollWait", () => {
  it("always renders the 6-digit input box and verify button even before challenge_nonce arrives", async () => {
    await render();
    const input = document.querySelector<HTMLInputElement>('input[aria-label="6 位验证码"]');
    expect(input).not.toBeNull();
    expect(input!.disabled).toBe(false);
    expect(document.body.textContent).toContain("等待已登录设备生成验证码");
    const submitBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "验证");
    expect(submitBtn).toBeTruthy();
  });

  it("refreshes directory on 6-digit input and submits immediately when challenge has arrived", async () => {
    refreshDirectory.mockImplementationOnce(async () => {
      accountState.requests = [
        makeReq("req-1", {
          challenge_nonce: "nonce-ready",
          challenge_mode: "pin6",
          approver_public_key: "pk-approver",
        }),
      ];
      return accountState;
    });
    await render();
    const input = document.querySelector<HTMLInputElement>('input[aria-label="6 位验证码"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "482916");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(refreshDirectory).toHaveBeenCalled();
    expect(submitEnrollPin).toHaveBeenCalledWith("req-1", "482916");
  });

  it("keeps typed digits and displays a clear prompt when approver has not generated a code yet", async () => {
    await render();
    const input = document.querySelector<HTMLInputElement>('input[aria-label="6 位验证码"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "482916");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(refreshDirectory).toHaveBeenCalledTimes(1);
    expect(submitEnrollPin).not.toHaveBeenCalled();
    expect(input.value).toBe("482916");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("已登录设备尚未生成验证码");
  });
});
