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
    approvers_online: 1,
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
    approvers_online: 1,
  }),
);
const cancelPushLogin = vi.fn(async (_sess: unknown, _opts?: unknown) => {});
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
  cancelPushLogin: (sess: unknown, opts?: unknown) => (opts === undefined ? cancelPushLogin(sess) : cancelPushLogin(sess, opts)),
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
  sessionStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  sendEmailOtp.mockClear();
  verifyEmailOtp.mockClear();
  startOAuthLogin.mockClear();
  startPushLogin.mockClear();
  pollPushLogin.mockClear();
  cancelPushLogin.mockClear();
  respondPushLogin.mockClear();
  claimPushLogin.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  sessionStorage.clear();
  vi.useRealTimers();
});

describe("ChatGPT-style unified 3-method LoginForm", () => {
  it("presents all 3 login methods on the main entry screen", async () => {
    await render();
    expect(document.querySelector('input[placeholder="邮箱地址"]')).not.toBeNull();
    expect(buttonByText("继续")).toBeTruthy();
    expect(buttonByText("使用 Google 继续")).toBeTruthy();
    expect(buttonByText("使用其他设备确认登录")).toBeTruthy();
  });

  it("supports Method 1 (Email OTP), pasting spaced codes without truncation, and returning via unified back button", async () => {
    await render();
    const emailInput = document.querySelector<HTMLInputElement>('input[placeholder="邮箱地址"]')!;
    await setInput(emailInput, "user@example.com");
    await act(async () => {
      buttonByText("继续").click();
    });
    expect(sendEmailOtp).toHaveBeenCalledWith("user@example.com", "login");
    const otpInput = document.querySelector<HTMLInputElement>('input[placeholder="00000000"]')!;
    expect(otpInput).not.toBeNull();
    expect(otpInput.getAttribute("maxlength")).toBeNull();

    // Pasting spaced 8-digit code must keep all 8 digits
    await setInput(otpInput, "1234 5678");
    expect(verifyEmailOtp).toHaveBeenCalledWith("user@example.com", "ch-1", "12345678");

    // Clicking unified back returns to entry screen
    await act(async () => {
      buttonByText("返回").click();
    });
    expect(document.querySelector('input[placeholder="邮箱地址"]')).not.toBeNull();
  });

  it("supports Method 2 (Third-party OAuth quick login)", async () => {
    await render();
    await act(async () => {
      buttonByText("使用 Google 继续").click();
    });
    expect(startOAuthLogin).toHaveBeenCalledWith("google", "login");
  });

  it("supports Method 3 (Remote device push approval): autoComplete=off, pastes spaced 6-digit code, and auto-claims session", async () => {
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
        approvers_online: 1,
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
        approvers_online: 1,
      });

    await render();
    const emailInput = document.querySelector<HTMLInputElement>('input[placeholder="邮箱地址"]')!;
    await setInput(emailInput, "owner@example.com");
    await act(async () => {
      buttonByText("使用其他设备确认登录").click();
    });

    expect(startPushLogin).toHaveBeenCalledWith("owner@example.com", expect.any(String));
    const pinInput = document.querySelector<HTMLInputElement>('input[aria-label="6 位验证码"]')!;
    expect(pinInput).not.toBeNull();
    expect(pinInput.getAttribute("autocomplete")).toBe("off");
    expect(pinInput.getAttribute("maxlength")).toBeNull();

    // Paste formatted code "482 916" with space
    await setInput(pinInput, "482 916");
    expect(respondPushLogin).toHaveBeenCalledWith(
      expect.objectContaining({ request_id: "push-req-1", poll_token: "tok-1" }),
      "482916",
      expect.objectContaining({ challenge_nonce: "nonce-123", challenge_mode: "pin6" }),
    );
    expect(claimPushLogin).toHaveBeenCalledWith(
      expect.objectContaining({ request_id: "push-req-1", poll_token: "tok-1" }),
    );
  });

  it("cancels pending push request when clicking back or browser back (popstate)", async () => {
    await render();
    const emailInput = document.querySelector<HTMLInputElement>('input[placeholder="邮箱地址"]')!;
    await setInput(emailInput, "owner@example.com");
    await act(async () => {
      buttonByText("使用其他设备确认登录").click();
    });
    expect(document.querySelector('input[aria-label="6 位验证码"]')).not.toBeNull();

    await act(async () => {
      buttonByText("返回").click();
    });
    expect(cancelPushLogin).toHaveBeenCalledWith(
      expect.objectContaining({ request_id: "push-req-1", poll_token: "tok-1" }),
    );
    expect(document.querySelector('input[placeholder="邮箱地址"]')).not.toBeNull();

    // Also cancels on browser/mobile swipe back (popstate)
    cancelPushLogin.mockClear();
    await act(async () => {
      buttonByText("使用其他设备确认登录").click();
    });
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(cancelPushLogin).toHaveBeenCalledTimes(1);
    expect(document.querySelector('input[placeholder="邮箱地址"]')).not.toBeNull();
  });

  it("immediately warns and offers Email OTP fallback when approvers_online === 0", async () => {
    startPushLogin.mockResolvedValueOnce({
      request_id: "push-offline-1",
      poll_token: "tok-off",
      expires_at: Math.floor(Date.now() / 1000) + 300,
      head_seq: 1,
      head_hash: "head-hash-1",
      approvers_online: 0,
    });
    await render();
    const emailInput = document.querySelector<HTMLInputElement>('input[placeholder="邮箱地址"]')!;
    await setInput(emailInput, "owner@example.com");
    await act(async () => {
      buttonByText("使用其他设备确认登录").click();
    });
    expect(document.body.textContent).toContain("当前没有在线的已登录设备");
    await act(async () => {
      buttonByText("改用邮箱验证码").click();
    });
    expect(cancelPushLogin).toHaveBeenCalledWith(expect.objectContaining({ request_id: "push-offline-1" }));
    expect(sendEmailOtp).toHaveBeenCalledWith("owner@example.com", "login");
  });

  it("offers a retry button when approved push login fails to claim instead of spinning forever", async () => {
    pollPushLogin.mockResolvedValueOnce({
      status: "approved",
      expires_at: Math.floor(Date.now() / 1000) + 300,
      head_seq: 1,
      head_hash: "head-hash-1",
      challenge_nonce: "nonce-123",
      challenge_mode: "pin6",
      approver_public_key: "pk-approver",
      verify_attempts: 1,
      response_pending: false,
      approvers_online: 1,
    });
    claimPushLogin.mockRejectedValueOnce(new Error("network error")).mockResolvedValueOnce({});

    await render();
    const emailInput = document.querySelector<HTMLInputElement>('input[placeholder="邮箱地址"]')!;
    await setInput(emailInput, "owner@example.com");
    await act(async () => {
      buttonByText("使用其他设备确认登录").click();
    });
    await act(async () => {
      buttonByText("刷新").click();
    });
    const retryBtn = buttonByText("重试登录");
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn.click();
    });
    expect(claimPushLogin).toHaveBeenCalledTimes(2);
  });

  it("prompts for email when clicking remote device approval with empty email field", async () => {
    await render();
    await act(async () => {
      buttonByText("使用其他设备确认登录").click();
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
