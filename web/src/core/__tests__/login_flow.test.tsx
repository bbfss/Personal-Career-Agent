// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushLoginSession, PushLoginStatus } from "../account";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sendEmailOtp = vi.fn(async (_email: string, _intent?: string) => ({
  challenge_id: "ch-1",
  cooldown: 60,
  direct_login: false,
}));
const verifyEmailOtp = vi.fn(async (_email: string, _challenge: string, _code: string) => ({}));
const startOAuthLogin = vi.fn(async (_id: string, _intent: string) => "https://accounts.google.com/o/oauth2/v2/auth");
const startPushLogin = vi.fn(
  async (_email: string, _name?: string): Promise<PushLoginSession> => ({
    request_id: "push-req-1",
    poll_token: "tok-1",
    expires_at: Math.floor(Date.now() / 1000) + 300,
    head_seq: 1,
    head_hash: "head-hash-1",
  }),
);
const pollPushLogin = vi.fn(
  async (_id: string, _tok: string): Promise<PushLoginStatus> => ({
    status: "pending",
    expires_at: Math.floor(Date.now() / 1000) + 300,
    head_seq: 1,
    head_hash: "head-hash-1",
    challenge_nonce: null,
    challenge_mode: null,
    approver_public_key: null,
    verify_attempts: 0,
    response_pending: false,
  }),
);
const respondPushLogin = vi.fn(async (_sess: unknown, _pin: string, _status: unknown) => ({ ok: true, attempt: 1 }));
const claimPushLogin = vi.fn(async (_sess: unknown) => ({}));
const loadProviders = vi.fn(async () => ({
  providers: [
    { id: "google", enabled: true },
    { id: "email", enabled: true },
  ],
}));

vi.mock("../index", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAccount: () => ({
    providers: [
      { id: "google", enabled: true },
      { id: "email", enabled: true },
    ],
  }),
  loadProviders: () => loadProviders(),
  sendEmailOtp: (email: string, intent?: string) => sendEmailOtp(email, intent),
  verifyEmailOtp: (email: string, ch: string, code: string) => verifyEmailOtp(email, ch, code),
  startOAuthLogin: (id: string, intent: string) => startOAuthLogin(id, intent),
  startPushLogin: (email: string, name?: string) => startPushLogin(email, name),
  pollPushLogin: (id: string, tok: string) => pollPushLogin(id, tok),
  respondPushLogin: (sess: unknown, pin: string, status: unknown) => respondPushLogin(sess, pin, status),
  claimPushLogin: (sess: unknown) => claimPushLogin(sess),
  isControlOnly: () => true,
  isMock: () => false,
}));

const { LoginForm } = await import("../../Gate");

let root: Root;
let host: HTMLDivElement;

const render = async () => {
  await act(async () => {
    root.render(<LoginForm />);
  });
  await act(async () => {
    await Promise.resolve();
  });
};

const setInput = async (input: HTMLInputElement, val: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, val);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const buttonByText = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes(text))!;

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  sendEmailOtp.mockClear();
  verifyEmailOtp.mockClear();
  startOAuthLogin.mockClear();
  startPushLogin.mockClear();
  pollPushLogin.mockClear();
  respondPushLogin.mockClear();
  claimPushLogin.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("ChatGPT-style unified 3-method LoginForm", () => {
  it("presents all 3 login methods on the main entry screen", async () => {
    await render();
    expect(document.querySelector('input[placeholder="邮箱地址"]')).not.toBeNull();
    expect(buttonByText("继续")).toBeTruthy();
    expect(buttonByText("使用 Google 继续")).toBeTruthy();
    expect(buttonByText("使用已登录设备批准")).toBeTruthy();
  });

  it("supports Method 1 (Email OTP) and lets user switch directly to Method 3 with the same email", async () => {
    await render();
    const emailInput = document.querySelector<HTMLInputElement>('input[placeholder="邮箱地址"]')!;
    await setInput(emailInput, "user@example.com");
    await act(async () => {
      buttonByText("继续").click();
    });
    expect(sendEmailOtp).toHaveBeenCalledWith("user@example.com", "login");
    const otpInput = document.querySelector<HTMLInputElement>('input[placeholder="00000000"]')!;
    expect(otpInput).not.toBeNull();

    // User can switch straight to remote device approval without retyping email
    await act(async () => {
      buttonByText("改用已登录设备批准").click();
    });
    expect(startPushLogin).toHaveBeenCalledWith("user@example.com", expect.any(String));
    expect(document.querySelector('input[aria-label="6 位验证码"]')).not.toBeNull();
  });

  it("supports Method 2 (Third-party OAuth quick login)", async () => {
    await render();
    await act(async () => {
      buttonByText("使用 Google 继续").click();
    });
    expect(startOAuthLogin).toHaveBeenCalledWith("google", "login");
  });

  it("supports Method 3 (Remote device push approval): starts push, enters 6-digit code, and auto-claims session on approval", async () => {
    pollPushLogin
      .mockResolvedValueOnce({
        status: "pending",
        expires_at: Math.floor(Date.now() / 1000) + 300,
        head_seq: 1,
        head_hash: "head-hash-1",
        challenge_nonce: "nonce-123",
        challenge_mode: "pin6",
        approver_public_key: "pk-approver",
        verify_attempts: 0,
        response_pending: false,
      })
      .mockResolvedValueOnce({
        status: "approved",
        expires_at: Math.floor(Date.now() / 1000) + 300,
        head_seq: 1,
        head_hash: "head-hash-1",
        challenge_nonce: "nonce-123",
        challenge_mode: "pin6",
        approver_public_key: "pk-approver",
        verify_attempts: 1,
        response_pending: false,
      });

    await render();
    const emailInput = document.querySelector<HTMLInputElement>('input[placeholder="邮箱地址"]')!;
    await setInput(emailInput, "owner@example.com");
    await act(async () => {
      buttonByText("使用已登录设备批准").click();
    });

    expect(startPushLogin).toHaveBeenCalledWith("owner@example.com", expect.any(String));
    const pinInput = document.querySelector<HTMLInputElement>('input[aria-label="6 位验证码"]')!;
    expect(pinInput).not.toBeNull();
    expect(document.body.textContent).toContain("等待已登录设备批准");

    await setInput(pinInput, "482916");
    expect(respondPushLogin).toHaveBeenCalledWith(
      expect.objectContaining({ request_id: "push-req-1", poll_token: "tok-1" }),
      "482916",
      expect.objectContaining({ challenge_nonce: "nonce-123", challenge_mode: "pin6" }),
    );
    expect(claimPushLogin).toHaveBeenCalledWith(
      expect.objectContaining({ request_id: "push-req-1", poll_token: "tok-1" }),
    );
  });

  it("prompts for email when clicking remote device approval with empty email field", async () => {
    await render();
    await act(async () => {
      buttonByText("使用已登录设备批准").click();
    });
    expect(startPushLogin).not.toHaveBeenCalled();
    const pushEmailInput = document.querySelector<HTMLInputElement>('input[placeholder="已登录该账号的邮箱地址"]')!;
    expect(pushEmailInput).not.toBeNull();
    await setInput(pushEmailInput, "owner@example.com");
    await act(async () => {
      buttonByText("发送登录请求").click();
    });
    expect(startPushLogin).toHaveBeenCalledWith("owner@example.com", expect.any(String));
  });
});
