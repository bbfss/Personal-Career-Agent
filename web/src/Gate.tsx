// 认证门：在挂载工作台之前决议登录 / 入组 / 配对状态。未通过时只渲染独立页壳，
// 不挂侧栏、底部导航、快速跳转与 Service Worker；工作台（App）在 ready 后才懒加载。
import { Check, ChevronLeft, Mail, Monitor, RefreshCw, Server, Smartphone } from "lucide-react";
import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  approveDeviceCode, cancelPushLogin, claimPushLogin, consumePairingHash, DeviceError, envInfo, getAccountState, isControlOnly, isMock, loadProviders, localBase, logout,
  lookupDeviceCode, normalizeUserCode, parsePairing, platform, pollPushLogin, refreshDirectory, respondPushLogin, retryDevice, sendEmailOtp, setDesktopRole,
  startDevices, startOAuthLogin, startPushLogin, useAccount, useConn, useDesktopHostState, verifyEmailOtp,
  type DesktopPermissionTarget, type DesktopRole, type DevicePhase, type EnvInfo, type PushLoginSession, type PushLoginStatus, type SessionStatus,
} from "./core";
import type { DeviceCodeLookup, ProviderId } from "./core/cp-types";
import { cx, Spinner, toast, Toaster } from "./ui";
import EnrollWait, { accountError, browserLabel, retryEnroll, useEnrollDriver, useEnrollState, type EnrollPhase } from "./components/EnrollWait";
import {
  DesktopPermissionPanel,
  firstMissingTarget,
  PERM_ONBOARDING_DISMISSED_KEY,
  PERM_ONBOARDING_SEEN_KEY,
  permissionLead,
  permissionTitle,
  shouldAutoOpenPermissionOnboarding,
  useDesktopPermissionGuide,
} from "./components/PermissionOnboarding";

export const PRODUCT_NAME = "ServiceAgent";
export const CONTROL_ORIGIN = "https://serviceagent.bbfss.net";

const loadApp = () => import("./App");
const App = lazy(loadApp);
const ApprovalBanner = lazy(() => import("./components/ApprovalBanner"));
const VpsBind = lazy(() => import("./pages/Environments").then((m) => ({ default: m.VpsBind })));
const PendingRows = lazy(() => import("./pages/Environments").then((m) => ({ default: m.PendingRows })));

// ---------------------------------------------------------------- 存储键

const HINT_KEY = "pca.signed_in_hint"; // localStorage，仅布尔
const RETURN_KEY = "pca.return_to"; // sessionStorage：发起 OAuth 前的 hash
const USER_CODE_KEY = "pca.device_user_code"; // sessionStorage：?user_code= 意图
const AUTH_ERROR_KEY = "pca.auth_error"; // sessionStorage：OAuth 回跳错误码
const DESKTOP_ROLE_KEY = "pca.desktop_chosen_role"; // sessionStorage：桌面端首次登录前已选角色
const PUSH_LOGIN_KEY = "pca.push_login"; // sessionStorage：刷新页面后恢复未完成的远程批准登录

function store(kind: "local" | "session") {
  try {
    return kind === "local" ? localStorage : sessionStorage;
  } catch {
    return null; // 隐私模式
  }
}
const readKey = (kind: "local" | "session", key: string) => {
  try { return store(kind)?.getItem(key) ?? null; } catch { return null; }
};
const writeKey = (kind: "local" | "session", key: string, value: string | null) => {
  try {
    if (value === null) store(kind)?.removeItem(key);
    else store(kind)?.setItem(key, value);
  } catch {
    /* 隐私模式 */
  }
};

// ---------------------------------------------------------------- 运行模式

export type Mode = "hosted" | "local" | "lan";
export interface ModeEnv {
  hostedBuild: boolean;
  controlOnlyParam: boolean;
  origin: string;
  protocol: string;
  hostname: string;
  desktop: boolean;
}
const isLoopbackName = (host: string) => {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
};
/** 启动时同步判定，之后不变 */
export function detectMode(env: ModeEnv): Mode {
  if (env.hostedBuild || env.controlOnlyParam || env.origin === CONTROL_ORIGIN) return "hosted";
  if (env.desktop || env.origin === "null" || !/^https?:$/.test(env.protocol) || isLoopbackName(env.hostname)) return "local";
  return "lan";
}

// ---------------------------------------------------------------- 状态决议

export type GateState =
  | { s: "checking" }
  | { s: "unreachable"; target: "cp" | "device"; name?: string }
  | { s: "signed-out"; authError?: string }
  | { s: "desktop-permissions" }
  | { s: "desktop-setup" }
  | { s: "joining" }
  | { s: "waiting" }
  | { s: "approve-device"; userCode: string }
  | { s: "empty" }
  | { s: "pair"; reason: "new" | "revoked"; name?: string; error?: string }
  | { s: "ready" };

export interface GateInput {
  mode: Mode;
  session: SessionStatus;
  signedIn: boolean;
  /** 上次在本浏览器登录过：校验期间显示启动页而不是登录页 */
  signedInHint: boolean;
  enrollPhase: EnrollPhase;
  deviceCount: number;
  userCode?: string | null;
  authError?: string | null;
  /** 托管桌面端宿主状态尚未读完：先停留启动页 */
  desktopLoading?: boolean;
  /** 托管桌面端必须先登录账号（无论本机后续选遥控还是服务端模式，绝不允许绕过登录进入工作台） */
  desktopNeedsLogin?: boolean;
  /** 托管桌面端登录后正在读取系统权限状态：短暂停留启动页 */
  desktopPermissionsLoading?: boolean;
  /** 托管桌面端登录后、进入模式选择/工作台前的系统权限授权步骤 */
  desktopNeedsPermissions?: boolean;
  /** 托管桌面端首次启动、尚未选择本机角色 */
  desktopNeedsSetup?: boolean;
  host: {
    phase: DevicePhase;
    everOnline: boolean;
    hasToken: boolean;
    timedOut: boolean;
    name?: string | null;
    access?: EnvInfo["access"];
    /** 局域网未带令牌时对 env/info 的探测 */
    probe?: "pending" | "ok" | "error";
  };
  pairError?: string | null;
}

function deviceGate(i: GateInput): GateState {
  const { phase, everOnline, timedOut } = i.host;
  const name = i.host.name || undefined;
  if (everOnline || phase === "online" || phase === "mismatch" || (i.mode === "local" && phase === "unauthorized")) return { s: "ready" };
  if (timedOut) return { s: "unreachable", target: "device", name };
  return { s: "checking" };
}

/** 纯函数：模式 + 账号 / 入组 / 本机连接 → 当前门状态 */
export function deriveGate(i: GateInput): GateState {
  if (i.mode === "hosted") {
    if (i.signedIn) {
      // 已登录即可批准无界面服务器登录，不要求本浏览器已入组
      if (i.userCode) return { s: "approve-device", userCode: i.userCode };
      if (i.enrollPhase === "loading" || i.enrollPhase === "bootstrapping") return { s: "joining" };
      if (i.enrollPhase === "waiting") return { s: "waiting" };
      if (i.deviceCount === 0) return { s: "empty" };
      return { s: "ready" };
    }
    const authError = i.authError || undefined;
    if (i.session === "unauthorized") return { s: "signed-out", authError };
    if (i.session === "error") return { s: "unreachable", target: "cp" };
    return i.signedInHint && !authError ? { s: "checking" } : { s: "signed-out", authError };
  }
  if (i.mode === "local") {
    const dev = deviceGate(i);
    if (dev.s !== "ready") return dev;
    if (i.desktopLoading) return { s: "checking" };
    // 托管桌面端严格顺序：1) 登录（不可跳过） → 2) 系统权限授权 → 3) 选择本机模式（遥控 / 服务端） → 4) 工作台
    if (i.desktopNeedsLogin && !i.signedIn) {
      if (i.session === "unknown") return { s: "checking" };
      if (i.session === "error") return { s: "unreachable", target: "cp" };
      return { s: "signed-out", authError: i.authError || undefined };
    }
    if (i.desktopPermissionsLoading) return { s: "checking" };
    if (i.desktopNeedsPermissions) return { s: "desktop-permissions" };
    if (i.desktopNeedsSetup) return { s: "desktop-setup" };
    return dev;
  }
  const name = i.host.name || undefined;
  if (!i.host.hasToken) {
    if (i.host.access === "open") return deviceGate(i);
    if (i.host.probe === "error") return { s: "unreachable", target: "device", name };
    if (i.host.probe === "pending") return { s: "checking" };
    return { s: "pair", reason: "new", name, error: i.pairError || undefined };
  }
  if (i.host.phase === "unauthorized") return { s: "pair", reason: "revoked", name, error: i.pairError || undefined };
  return deviceGate(i);
}

const TITLES: Record<GateState["s"], string> = {
  checking: PRODUCT_NAME, joining: PRODUCT_NAME, ready: PRODUCT_NAME, unreachable: PRODUCT_NAME,
  "signed-out": `登录 · ${PRODUCT_NAME}`, "desktop-permissions": `开启系统权限 · ${PRODUCT_NAME}`,
  "desktop-setup": `选择本机模式 · ${PRODUCT_NAME}`,
  waiting: `等待批准 · ${PRODUCT_NAME}`, "approve-device": `批准服务器 · ${PRODUCT_NAME}`,
  empty: `连接设备 · ${PRODUCT_NAME}`, pair: `配对 · ${PRODUCT_NAME}`,
};

// ---------------------------------------------------------------- 页壳

/** 与 index.html 的启动提示同结构同样式，React 接管时不跳变 */
export function BootSplash({ text = "加载中…" }: { text?: string }) {
  return (
    // 桌面无边框窗口：启动页整页可拖动窗口（无可交互元素）
    <div id="boot" role="status" className="app-drag" style={{ position: "fixed", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 10, font: "13px/1 system-ui,sans-serif", opacity: 0.6 }}>
      <span style={{ width: 14, height: 14, borderRadius: "50%", border: "2px solid currentColor", borderTopColor: "transparent", animation: "boot-spin .7s linear infinite" }} />
      <span>{text}</span>
    </div>
  );
}

function Standalone({
  title,
  children,
  footer,
  aside,
  onBack,
  backLabel = "返回",
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  aside?: ReactNode;
  onBack?: () => void;
  backLabel?: string;
}) {
  return (
    <div className="flex h-full flex-col bg-app">
      {/* 桌面无边框窗口顶部拖拽条：避开 macOS 交通灯与 Windows 右上角窗口按钮，浏览器端不占位 */}
      <div className="titlebar-spacer" aria-hidden />
      <div className="flex min-h-0 flex-1 overflow-y-auto px-0 py-0 min-[480px]:px-4 min-[480px]:py-10">
        <main className="m-auto flex min-h-full w-full flex-col bg-panel px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))] min-[480px]:min-h-0 min-[480px]:max-w-[400px] min-[480px]:rounded-xl min-[480px]:border min-[480px]:border-line/60 min-[480px]:p-6 min-[480px]:shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
          <header className="flex items-center gap-2">
            <span className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md bg-fg text-[12px] font-semibold text-panel" aria-hidden>C</span>
            <span className="text-[13px] font-semibold text-fg">{PRODUCT_NAME}</span>
            {aside && <span className="ml-auto min-w-0 truncate text-2xs text-muted">{aside}</span>}
          </header>
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="mt-3 -ml-2 inline-flex min-h-11 self-start items-center gap-1 rounded-lg px-2 text-sm text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <ChevronLeft className="h-4 w-4 shrink-0" aria-hidden />
              <span>{backLabel}</span>
            </button>
          )}
          <h1 className={cx(onBack ? "mt-1" : "mt-6", "text-lg font-semibold text-fg")}>{title}</h1>
          <div className="mt-5 flex flex-col gap-4">{children}</div>
          {footer && <div className="mt-5 flex items-center justify-between gap-3 border-t border-line/50 pt-3">{footer}</div>}
        </main>
      </div>
    </div>
  );
}

/** 退出：清除提示位与意图；云端网页整页重载，清空模块级状态、隧道与草稿 */
export async function signOut() {
  await logout();
  writeKey("local", HINT_KEY, null);
  writeKey("session", RETURN_KEY, null);
  writeKey("session", USER_CODE_KEY, null);
  writeKey("session", PUSH_LOGIN_KEY, null);
  if (isControlOnly()) location.replace(location.pathname + location.search);
}

function SignOutButton() {
  return <button type="button" className="text-action" onClick={() => void signOut().catch((e) => toast(accountError(e), "error"))}>退出登录</button>;
}

// ---------------------------------------------------------------- 登录（账号页也复用）

type OAuthId = Exclude<ProviderId, "email">;
const OAUTH_ORDER: OAuthId[] = ["wechat", "qq", "google"];

function WeChatMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="h-[18px] w-[18px]">
      <path fill="#07C160" d="M9 3C4.6 3 1 6 1 9.7c0 2.1 1.1 4 2.9 5.2l-.7 2.6 3-1.5c.9.3 1.9.4 2.8.4h.4a5.6 5.6 0 0 1-.2-1.5c0-3.6 3.4-6.4 7.6-6.4h.5C16.6 5.4 13.2 3 9 3z" />
      <path fill="#07C160" d="M23 14.8c0-3.1-3-5.6-6.6-5.6s-6.6 2.5-6.6 5.6 3 5.6 6.6 5.6c.8 0 1.5-.1 2.2-.3l2.4 1.3-.6-2.1c1.6-1 2.6-2.6 2.6-4.5z" />
      <circle cx="6.2" cy="8.2" r="1" fill="#fff" /><circle cx="11.6" cy="8.2" r="1" fill="#fff" />
      <circle cx="14.2" cy="13.6" r=".85" fill="#fff" /><circle cx="18.6" cy="13.6" r=".85" fill="#fff" />
    </svg>
  );
}
function QQMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="h-[18px] w-[18px]">
      <path fill="#12B7F5" d="M12 2C8.7 2 6.4 4.6 6.4 8.1c0 .5 0 1 .1 1.4-.9 1.2-2.3 3.4-2.3 5.4 0 1.2.4 1.6.8 1.6.4 0 .9-.6 1.3-1.3.3 1 .9 1.9 1.7 2.6-1 .4-1.8 1-1.8 1.7 0 1 1.9 1.5 4 1.5 1.2 0 2.3-.2 3-.5h1.6c.7.3 1.8.5 3 .5 2.1 0 4-.5 4-1.5 0-.7-.8-1.3-1.8-1.7.8-.7 1.4-1.6 1.7-2.6.4.7.9 1.3 1.3 1.3.4 0 .8-.4.8-1.6 0-2-1.4-4.2-2.3-5.4.1-.4.1-.9.1-1.4C17.6 4.6 15.3 2 12 2z" />
    </svg>
  );
}
function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden className="h-[18px] w-[18px]">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}
export const PROVIDER: Record<ProviderId, { name: string; icon: () => ReactNode }> = {
  wechat: { name: "微信", icon: WeChatMark },
  qq: { name: "QQ", icon: QQMark },
  google: { name: "Google", icon: GoogleMark },
  email: { name: "邮箱", icon: () => <Mail className="h-[18px] w-[18px] text-muted" aria-hidden /> },
};

/** OAuth 回调带回的错误（auth_error=…），由 main.tsx 暂存，只显示一次 */
export function takeAuthError() {
  const v = readKey("session", AUTH_ERROR_KEY);
  writeKey("session", AUTH_ERROR_KEY, null);
  return v ? accountError(Error(v)) : "";
}

export function useProviders() {
  const { providers } = useAccount();
  const [state, setState] = useState<"loading" | "ready" | "error">(providers.length ? "ready" : "loading");
  const load = () => {
    setState((s) => (s === "ready" ? s : "loading"));
    loadProviders().then(() => setState("ready"), () => setState("error"));
  };
  useEffect(load, []);
  const enabled = providers.filter((p) => p.enabled).map((p) => p.id);
  return { state, reload: load, oauth: OAUTH_ORDER.filter((id) => enabled.includes(id)), email: enabled.includes("email") };
}

const OTP_LEN = 8;
export function EmailOtp({
  intent,
  existingEmails,
  onDone,
}: {
  intent: "login" | "link";
  existingEmails?: string[];
  onDone?: () => void;
}) {
  const [email, setEmail] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!cooldown) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);
  const send = async () => {
    const addr = email.trim();
    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr);
    const validAlias = intent === "login" && /^[a-z0-9._-]{2,64}$/i.test(addr);
    if (!validEmail && !validAlias) return setError("请输入有效的邮箱地址");
    if (intent === "link" && existingEmails?.some((e) => e.toLowerCase() === addr.toLowerCase())) {
      return setError("该邮箱已绑定");
    }
    setBusy(true);
    setError("");
    try {
      const r = await sendEmailOtp(addr, intent);
      if (r.direct_login) {
        onDone?.();
        return;
      }
      setChallenge(r.challenge_id ?? null);
      setCode("");
      setCooldown(r.cooldown ?? 60);
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };
  const verify = async (value = code) => {
    if (!challenge) return;
    if (!new RegExp(`^\\d{${OTP_LEN}}$`).test(value)) return setError(`请输入 ${OTP_LEN} 位数字验证码`);
    setBusy(true);
    setError("");
    try {
      await verifyEmailOtp(email.trim(), challenge, value);
      onDone?.();
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };
  if (!challenge) {
    return (
      <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <label className="sr-only" htmlFor={`otp-email-${intent}`}>邮箱</label>
        <input id={`otp-email-${intent}`} className="input h-10" type="text" inputMode="email" autoComplete="username email" placeholder="邮箱"
          value={email} onChange={(e) => setEmail(e.target.value)} />
        {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
        <button type="submit" className="btn-primary h-10" disabled={busy || !email.trim()}>{busy ? <Spinner /> : "发送验证码"}</button>
      </form>
    );
  }
  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void verify(); }}>
      <p className="text-2xs text-muted">
        验证码已发送至 <span className="font-medium text-fg">{email.trim()}</span>
        <button type="button" className="ml-1 text-primary hover:underline" onClick={() => { setChallenge(null); setError(""); }}>更换</button>
      </p>
      <label className="sr-only" htmlFor={`otp-code-${intent}`}>{OTP_LEN} 位验证码</label>
      <input id={`otp-code-${intent}`} className="input h-10 text-center font-mono text-lg tracking-[0.3em]" autoFocus inputMode="numeric" autoComplete="one-time-code"
        placeholder={"0".repeat(OTP_LEN)} value={code}
        onChange={(e) => {
          const v = e.target.value.replace(/\D/g, "").slice(0, OTP_LEN);
          setCode(v);
          if (v.length === OTP_LEN && !busy) void verify(v);
        }} />
      {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
      <button type="submit" className="btn-primary h-10" disabled={busy || code.length !== OTP_LEN}>{busy ? <Spinner /> : intent === "link" ? "绑定" : "登录"}</button>
      <button type="button" className="text-action self-center" disabled={busy || cooldown > 0} onClick={() => void send()}>
        {cooldown > 0 ? `重新发送（${cooldown}s）` : "重新发送"}
      </button>
    </form>
  );
}

export function OAuthButtons({ ids, intent }: { ids: OAuthId[]; intent: "login" | "link" }) {
  const [busy, setBusy] = useState<OAuthId | null>(null);
  const go = async (id: OAuthId) => {
    setBusy(id);
    // 云端网页跨域往返后回到 #/account：记下原地址，登录后还原
    if (isControlOnly()) writeKey("session", RETURN_KEY, location.hash);
    try {
      await startOAuthLogin(id, intent);
    } catch (e) {
      toast(accountError(e), "error");
    } finally {
      setBusy(null);
    }
  };
  if (intent === "login") {
    return (
      <div className="flex flex-col gap-2">
        {ids.map((id) => {
          const Icon = PROVIDER[id].icon;
          return (
            <button
              key={id}
              type="button"
              className="btn-outline h-11 w-full justify-center gap-2.5 rounded-xl px-4 text-sm font-medium"
              disabled={!!busy}
              onClick={() => void go(id)}
            >
              {busy === id ? <Spinner /> : <Icon />}
              <span className="truncate">使用 {PROVIDER[id].name} 继续</span>
            </button>
          );
        })}
      </div>
    );
  }
  return (
    <div className={cx("grid gap-1.5", ids.length >= 3 ? "grid-cols-3" : ids.length === 2 ? "grid-cols-2" : "grid-cols-1")}>
      {ids.map((id) => {
        const Icon = PROVIDER[id].icon;
        return (
          <button key={id} type="button" className="btn-outline h-10 min-w-0 justify-center gap-1.5 px-1.5" disabled={!!busy} onClick={() => void go(id)}>
            {busy === id ? <Spinner /> : <Icon />}<span className="truncate">{PROVIDER[id].name}</span>
          </button>
        );
      })}
    </div>
  );
}

const VALID_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_ALIAS_RE = /^[a-z0-9._-]{2,64}$/i;

type LoginView = "entry" | "email-otp" | "push-email" | "push-wait";
const LOGIN_STEP_TITLE: Record<LoginView, string> = {
  entry: "登录",
  "email-otp": "输入验证码",
  "push-email": "其他设备确认登录",
  "push-wait": "等待确认",
};

interface SavedPushState {
  email: string;
  session: PushLoginSession;
}
function readSavedPush(): SavedPushState | null {
  const raw = readKey("session", PUSH_LOGIN_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as SavedPushState;
    if (
      parsed?.email &&
      parsed?.session?.request_id &&
      parsed?.session?.poll_token &&
      parsed.session.expires_at > Date.now() / 1000
    ) {
      return parsed;
    }
  } catch {
    /* ignore corrupt storage */
  }
  writeKey("session", PUSH_LOGIN_KEY, null);
  return null;
}

export interface LoginStepHeader {
  title: string;
  onBack?: () => void;
}

/** ChatGPT 风格统一登录流：1. 邮箱验证码  2. 第三方快捷登录（Google 等） 3. 已登录设备远程推送批准 */
export function LoginForm({
  authError,
  onStepChange,
}: {
  authError?: string;
  onStepChange?: (header: LoginStepHeader) => void;
}) {
  const p = useProviders();
  const [restored] = useState<SavedPushState | null>(() => readSavedPush());
  const [view, setView] = useState<LoginView>(() => (restored ? "push-wait" : "entry"));
  const [email, setEmail] = useState(() => restored?.email ?? "");
  const [error, setError] = useState(() => takeAuthError() || (authError ? accountError(Error(authError)) : ""));
  const [busy, setBusy] = useState(false);

  // 方式 1：邮箱验证码状态
  const [challenge, setChallenge] = useState<string | null>(null);
  const [otpCode, setOtpCode] = useState("");
  const [cooldown, setCooldown] = useState(0);

  // 方式 3：已登录设备远程推送批准状态
  const [pushSession, setPushSession] = useState<PushLoginSession | null>(() => restored?.session ?? null);
  const [pushStatus, setPushStatus] = useState<PushLoginStatus | null>(() =>
    restored
      ? {
          status: "pending",
          expires_at: restored.session.expires_at,
          head_seq: restored.session.head_seq,
          head_hash: restored.session.head_hash,
          challenge_nonce: null,
          challenge_mode: null,
          approver_public_key: null,
          verify_attempts: 0,
          response_pending: false,
          approvers_online: restored.session.approvers_online ?? null,
        }
      : null,
  );
  const [pinInput, setPinInput] = useState("");
  const [pinAttempt, setPinAttempt] = useState<number | null>(null);
  const [claimFailed, setClaimFailed] = useState(false);
  const [slowVerify, setSlowVerify] = useState(false);
  const [waitingChallengeHint, setWaitingChallengeHint] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [nowSec, setNowSec] = useState(() => Date.now() / 1000);
  const claimingRef = useRef(false);
  const pushRunIdRef = useRef(0);
  const pushedHistoryRef = useRef(false);
  const pinInputRef = useRef<HTMLInputElement>(null);
  const pushSessionRef = useRef(pushSession);
  pushSessionRef.current = pushSession;
  const pushStatusRef = useRef(pushStatus);
  pushStatusRef.current = pushStatus;

  const navigateView = useCallback((next: LoginView) => {
    setView((prev) => {
      if (prev === "entry" && next !== "entry" && !pushedHistoryRef.current && typeof history !== "undefined") {
        try {
          history.pushState({ pcaLoginStep: next }, "");
          pushedHistoryRef.current = true;
        } catch {
          /* ignore restricted history environments */
        }
      }
      return next;
    });
  }, []);

  const resetToEntry = useCallback((fromPopstate = false) => {
    pushRunIdRef.current++;
    const activeSess = pushSessionRef.current;
    const activeStatus = pushStatusRef.current;
    if (activeSess && (!activeStatus || activeStatus.status === "pending")) {
      void cancelPushLogin(activeSess);
    }
    writeKey("session", PUSH_LOGIN_KEY, null);
    setView("entry");
    setChallenge(null);
    setOtpCode("");
    setPushSession(null);
    setPushStatus(null);
    setPinInput("");
    setPinAttempt(null);
    setClaimFailed(false);
    setSlowVerify(false);
    setWaitingChallengeHint(false);
    claimingRef.current = false;
    setError("");
    if (fromPopstate) {
      pushedHistoryRef.current = false;
    } else if (pushedHistoryRef.current && typeof history !== "undefined") {
      pushedHistoryRef.current = false;
      try {
        history.replaceState(null, "");
      } catch {
        /* ignore */
      }
    }
  }, []);

  // 同步当前步骤标题与统一 44px 返回按钮到 Standalone 壳层
  useEffect(() => {
    onStepChange?.({
      title: LOGIN_STEP_TITLE[view],
      onBack: view === "entry" ? undefined : () => resetToEntry(false),
    });
  }, [view, onStepChange, resetToEntry]);

  // 手机左滑返回 / 安卓实体返回键：在子步骤内回退到登录方式选择页
  useEffect(() => {
    if (view === "entry") return;
    const onPop = () => resetToEntry(true);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [view, resetToEntry]);

  useEffect(() => {
    if (!cooldown) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  // 倒计时刷新
  useEffect(() => {
    if (view !== "push-wait" || !pushSession) return;
    setNowSec(Date.now() / 1000);
    const t = setInterval(() => setNowSec(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [view, pushSession]);

  // 验证码提交超过 15 秒仍无响应：提示保持已登录设备在线
  useEffect(() => {
    setSlowVerify(false);
    if (pinAttempt === null || pushStatus?.status !== "pending") return;
    const t = setTimeout(() => setSlowVerify(true), 15000);
    return () => clearTimeout(t);
  }, [pinAttempt, pushStatus?.status]);

  const sendOtp = async (raw = email) => {
    const addr = raw.trim();
    if (!VALID_EMAIL_RE.test(addr) && !VALID_ALIAS_RE.test(addr)) {
      setError("请输入有效的邮箱地址");
      return;
    }
    if (pushSession && pushStatus?.status === "pending") {
      void cancelPushLogin(pushSession);
      writeKey("session", PUSH_LOGIN_KEY, null);
      setPushSession(null);
      setPushStatus(null);
    }
    setBusy(true);
    setError("");
    try {
      const r = await sendEmailOtp(addr, "login");
      if (r.direct_login) return;
      setChallenge(r.challenge_id ?? null);
      setOtpCode("");
      setCooldown(r.cooldown ?? 60);
      navigateView("email-otp");
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };

  const verifyOtp = async (value = otpCode) => {
    if (!challenge) return;
    if (!new RegExp(`^\\d{${OTP_LEN}}$`).test(value)) {
      setError(`请输入 ${OTP_LEN} 位数字验证码`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await verifyEmailOtp(email.trim(), challenge, value);
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };

  const beginPush = async (raw = email) => {
    const addr = raw.trim();
    if (!VALID_EMAIL_RE.test(addr)) {
      navigateView("push-email");
      setError(addr ? "请输入有效的邮箱地址" : "");
      return;
    }
    if (pushSessionRef.current && pushStatusRef.current?.status === "pending") {
      void cancelPushLogin(pushSessionRef.current);
    }
    setBusy(true);
    setError("");
    setWaitingChallengeHint(false);
    setClaimFailed(false);
    setSlowVerify(false);
    setPinInput("");
    setPinAttempt(null);
    claimingRef.current = false;
    const runId = ++pushRunIdRef.current;
    try {
      const sess = await startPushLogin(addr, browserLabel());
      if (runId !== pushRunIdRef.current) {
        void cancelPushLogin(sess);
        return;
      }
      writeKey("session", PUSH_LOGIN_KEY, JSON.stringify({ email: addr, session: sess }));
      setPushSession(sess);
      setPushStatus({
        status: "pending",
        expires_at: sess.expires_at,
        head_seq: sess.head_seq,
        head_hash: sess.head_hash,
        challenge_nonce: null,
        challenge_mode: null,
        approver_public_key: null,
        verify_attempts: 0,
        response_pending: false,
        approvers_online: sess.approvers_online ?? null,
      });
      navigateView("push-wait");
    } catch (e) {
      if (runId === pushRunIdRef.current) setError(accountError(e));
    } finally {
      if (runId === pushRunIdRef.current) setBusy(false);
    }
  };

  const finishPushClaim = async (sess: PushLoginSession, runId: number) => {
    if (claimingRef.current || runId !== pushRunIdRef.current) return;
    claimingRef.current = true;
    setClaimFailed(false);
    setBusy(true);
    setError("");
    try {
      await claimPushLogin(sess);
      writeKey("session", PUSH_LOGIN_KEY, null);
    } catch (e) {
      if (runId !== pushRunIdRef.current) return;
      claimingRef.current = false;
      setClaimFailed(true);
      setError(accountError(e));
    } finally {
      if (runId === pushRunIdRef.current) setBusy(false);
    }
  };

  const syncPushStatus = async (sess: PushLoginSession, runId = pushRunIdRef.current): Promise<PushLoginStatus | null> => {
    try {
      const st = await pollPushLogin(sess.request_id, sess.poll_token);
      if (runId !== pushRunIdRef.current) return null;
      setPushStatus(st);
      if (st.status === "approved") {
        void finishPushClaim(sess, runId);
      } else if (st.status === "denied") {
        writeKey("session", PUSH_LOGIN_KEY, null);
        setPinAttempt(null);
        setError(st.verify_attempts >= 3 ? "验证码错误次数过多，请重新发起" : "登录请求已被已登录设备拒绝");
      } else if (st.status === "expired") {
        writeKey("session", PUSH_LOGIN_KEY, null);
        setPinAttempt(null);
        setError("登录请求已过期，请重新发起");
      }
      return st;
    } catch (e) {
      if (runId !== pushRunIdRef.current) return null;
      const statusCode = (e as { status?: number })?.status;
      if (statusCode === 404) {
        writeKey("session", PUSH_LOGIN_KEY, null);
        setPushStatus((prev) => (prev ? { ...prev, status: "expired" } : prev));
        setError(accountError(e));
      }
      return null;
    }
  };

  // 页面刷新恢复后立即同步一次最新状态
  useEffect(() => {
    if (restored && pushSession) {
      void syncPushStatus(pushSession, pushRunIdRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 方式 3 等待期间定时轮询，并在页面回到前台时立即同步
  useEffect(() => {
    if (view !== "push-wait" || !pushSession || pushStatus?.status !== "pending") return;
    const t = setInterval(() => void syncPushStatus(pushSession), 2500);
    const onVisible = () => {
      if (document.visibilityState === "visible") void syncPushStatus(pushSession);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [view, pushSession, pushStatus?.status]);

  // 检测已登录设备拒绝错误验证码后自动清空并重新聚焦
  useEffect(() => {
    if (
      pinAttempt !== null &&
      pushStatus &&
      pushStatus.status === "pending" &&
      pushStatus.verify_attempts >= pinAttempt &&
      !pushStatus.response_pending
    ) {
      setPinAttempt(null);
      setPinInput("");
      setError(`验证码错误（还可重试 ${Math.max(0, 3 - pushStatus.verify_attempts)} 次）`);
      requestAnimationFrame(() => pinInputRef.current?.focus());
    }
  }, [pinAttempt, pushStatus]);

  // 批准方刚下发 challenge_nonce 时自动清除“尚未批准”提示
  useEffect(() => {
    if (pushStatus?.challenge_nonce && waitingChallengeHint) {
      setWaitingChallengeHint(false);
      setError("");
    }
  }, [pushStatus?.challenge_nonce, waitingChallengeHint]);

  const submitPushPin = async (digits: string) => {
    if (digits.length !== 6 || !pushSession || busy || pinAttempt !== null) return;
    setBusy(true);
    setError("");
    setWaitingChallengeHint(false);
    try {
      let currentStatus = pushStatus;
      if (!currentStatus?.challenge_nonce) {
        currentStatus = await syncPushStatus(pushSession);
      }
      if (!currentStatus || currentStatus.status !== "pending") return;
      if (!currentStatus.challenge_nonce || currentStatus.challenge_mode !== "pin6") {
        setWaitingChallengeHint(true);
        setError("已登录设备尚未生成验证码，请先在已登录设备上点击「批准」");
        return;
      }
      const r = await respondPushLogin(pushSession, digits, currentStatus);
      setPinAttempt(r.attempt);
      setPushStatus((prev) => (prev ? { ...prev, verify_attempts: r.attempt, response_pending: true } : prev));
      void syncPushStatus(pushSession);
    } catch (e) {
      const rawMsg = e instanceof Error ? e.message : String(e ?? "");
      if (/ATTEMPT_MISMATCH|RESPONSE_PENDING/.test(rawMsg)) {
        const refreshed = await syncPushStatus(pushSession);
        if (refreshed?.response_pending) {
          setPinAttempt(refreshed.verify_attempts);
          return;
        }
      }
      setError(accountError(e));
      setPinInput("");
      requestAnimationFrame(() => pinInputRef.current?.focus());
    } finally {
      setBusy(false);
    }
  };

  // 嵌入在设置页（未由 Standalone 承载 onBack）时，在子步骤顶部渲染同一款 44px 返回条
  const embeddedBack = !onStepChange && view !== "entry" ? (
    <button
      type="button"
      onClick={() => resetToEntry(false)}
      className="-ml-2 inline-flex min-h-11 self-start items-center gap-1 rounded-lg px-2 text-sm text-muted transition-colors hover:bg-hover hover:text-fg"
    >
      <ChevronLeft className="h-4 w-4 shrink-0" aria-hidden />
      <span>返回</span>
    </button>
  ) : null;

  const showProvidersError = p.state === "error";
  const showProvidersLoading = p.state === "loading" && !p.oauth.length && !p.email;

  if (view === "email-otp") {
    return (
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void verifyOtp(); }}>
        {embeddedBack}
        <p className="truncate text-2xs text-muted">
          验证码已发送至 <span className="font-medium text-fg">{email.trim()}</span>
        </p>
        <label className="sr-only" htmlFor="login-otp-code">{OTP_LEN} 位验证码</label>
        <input
          id="login-otp-code"
          className="input h-11 rounded-xl text-center font-mono text-lg tracking-[0.3em]"
          autoFocus
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder={"0".repeat(OTP_LEN)}
          value={otpCode}
          onChange={(e) => {
            const v = e.target.value.replace(/\D/g, "").slice(0, OTP_LEN);
            setOtpCode(v);
            setError("");
            if (v.length === OTP_LEN && !busy) void verifyOtp(v);
          }}
        />
        {import.meta.env.DEV && isMock() && <p className="text-center text-2xs text-faint">演示验证码 12345678</p>}
        {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
        <button type="submit" className="btn-primary h-11 w-full justify-center rounded-xl text-sm font-medium" disabled={busy || otpCode.length !== OTP_LEN}>
          {busy ? <Spinner /> : "登录"}
        </button>
        <div className="flex items-center justify-between gap-2 text-2xs">
          <button type="button" className="min-h-9 text-action" disabled={busy || cooldown > 0} onClick={() => void sendOtp()}>
            {cooldown > 0 ? `重新发送（${cooldown}s）` : "重新发送"}
          </button>
          <button type="button" className="min-h-9 text-action" disabled={busy} onClick={() => void beginPush(email)}>
            改用其他设备确认
          </button>
        </div>
      </form>
    );
  }

  if (view === "push-email") {
    return (
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void beginPush(); }}>
        {embeddedBack}
        <label className="sr-only" htmlFor="push-login-email">邮箱地址</label>
        <input
          id="push-login-email"
          className="input h-11 rounded-xl px-3.5 text-sm"
          type="email"
          inputMode="email"
          autoComplete="username email"
          autoFocus
          placeholder="已登录该账号的邮箱地址"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setError("");
          }}
        />
        {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
        <button type="submit" className="btn-primary h-11 w-full justify-center rounded-xl text-sm font-medium" disabled={busy || !email.trim()}>
          {busy ? <Spinner /> : "发送登录请求"}
        </button>
      </form>
    );
  }

  if (view === "push-wait" && pushSession) {
    const ended = pushStatus?.status === "denied" || pushStatus?.status === "expired";
    const approved = pushStatus?.status === "approved";
    const verifying = (pinAttempt !== null && !ended) || (approved && !claimFailed);
    const noOnlineApprover =
      !ended && !approved && !pushStatus?.challenge_nonce && pushStatus?.approvers_online === 0;
    const secsLeft = Math.max(0, Math.round((pushStatus?.expires_at ?? pushSession.expires_at) - nowSec));
    const countdown = `${Math.floor(secsLeft / 60)}:${String(secsLeft % 60).padStart(2, "0")}`;
    return (
      <div className="flex flex-col gap-3">
        {embeddedBack}
        <p className="truncate text-2xs font-medium text-muted">{email.trim()}</p>
        {noOnlineApprover && (
          <div role="status" className="flex flex-col gap-2.5 rounded-xl bg-sunken px-3.5 py-3 text-sm">
            <p className="text-fg">当前没有在线的已登录设备</p>
            {p.email && (
              <button
                type="button"
                className="btn-primary h-10 w-full justify-center rounded-xl text-sm font-medium"
                disabled={busy}
                onClick={() => void sendOtp(email)}
              >
                {busy ? <Spinner /> : "改用邮箱验证码"}
              </button>
            )}
          </div>
        )}
        {!ended && !(approved && claimFailed) && (
          <>
            <ol className="space-y-1.5 text-sm">
              <li>1. 在已登录设备右上角弹窗点击「批准」</li>
              <li>2. 输入对方显示的 6 位验证码</li>
            </ol>
            <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void submitPushPin(pinInput); }}>
              <input
                ref={pinInputRef}
                aria-label="6 位验证码"
                className="input h-11 w-full rounded-xl text-center font-mono text-2xl tracking-[0.3em]"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                autoComplete="off"
                autoFocus
                placeholder="000000"
                value={pinInput}
                disabled={busy || verifying}
                onChange={(e) => {
                  const digits = e.target.value.replace(/[^0-9]/g, "").slice(0, 6);
                  setPinInput(digits);
                  setError("");
                  setWaitingChallengeHint(false);
                  if (digits.length === 6) void submitPushPin(digits);
                }}
              />
              <button
                type="submit"
                className="btn-primary h-11 w-full justify-center rounded-xl text-sm font-medium"
                disabled={busy || verifying || pinInput.length !== 6}
              >
                {busy || verifying ? <Spinner /> : "验证并登录"}
              </button>
            </form>
            {verifying ? (
              <div role="status" className="flex flex-col items-center gap-1.5 text-2xs text-muted">
                <p className="flex items-center gap-1.5">
                  <Spinner className="h-3 w-3" />
                  {slowVerify ? "请保持已登录设备在线并打开应用" : "正在验证并登录…"}
                </p>
                {slowVerify && (
                  <button type="button" className="text-action" disabled={busy} onClick={() => void beginPush(email)}>
                    重新发送
                  </button>
                )}
              </div>
            ) : !pushStatus?.challenge_nonce ? (
              <div role="status" className="flex items-center justify-between gap-2 text-2xs text-muted">
                <span className="flex items-center gap-1.5">
                  <Spinner className="h-3 w-3" />
                  等待已登录设备批准
                </span>
                <span className="flex items-center gap-2">
                  <span className="tabular-nums">{countdown}</span>
                  <button
                    type="button"
                    className="text-action"
                    disabled={refreshing}
                    onClick={() => {
                      setRefreshing(true);
                      void syncPushStatus(pushSession).finally(() => setRefreshing(false));
                    }}
                  >
                    {refreshing ? "刷新中…" : "刷新"}
                  </button>
                </span>
              </div>
            ) : (
              <div className="flex justify-end text-2xs tabular-nums text-muted">{countdown}</div>
            )}
          </>
        )}
        {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
        {approved && claimFailed && (
          <button
            type="button"
            className="btn-primary h-11 w-full justify-center rounded-xl text-sm font-medium"
            disabled={busy}
            onClick={() => void finishPushClaim(pushSession, pushRunIdRef.current)}
          >
            {busy ? <Spinner /> : "重试登录"}
          </button>
        )}
        {ended && (
          <button type="button" className="btn-primary h-11 w-full justify-center rounded-xl text-sm font-medium" disabled={busy} onClick={() => void beginPush(email)}>
            {busy ? <Spinner /> : <><RefreshCw className="h-4 w-4" aria-hidden />重新发送</>}
          </button>
        )}
      </div>
    );
  }

  // 主入口（ChatGPT 风格）：邮箱验证码 + 第三方快捷登录 + 已登录设备批准
  return (
    <div className="flex flex-col gap-3">
      {showProvidersLoading && <div className="flex justify-center py-4 text-muted"><Spinner /></div>}
      {showProvidersError && (
        <div className="flex items-center justify-between gap-3 rounded-xl bg-sunken px-3.5 py-2.5">
          <p className="text-2xs text-muted">无法连接登录服务</p>
          <button type="button" className="text-action" onClick={p.reload}>重试</button>
        </div>
      )}
      {p.email && (
        <form className="flex flex-col gap-2.5" onSubmit={(e) => { e.preventDefault(); void sendOtp(); }}>
          <label className="sr-only" htmlFor="login-email">邮箱地址</label>
          <input
            id="login-email"
            className="input h-11 rounded-xl px-3.5 text-sm"
            type="text"
            inputMode="email"
            autoComplete="username email"
            placeholder="邮箱地址"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setError("");
            }}
          />
          {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
          <button
            type="submit"
            className="btn-primary h-11 w-full justify-center rounded-xl text-sm font-medium"
            disabled={busy || !email.trim()}
          >
            {busy ? <Spinner /> : "继续"}
          </button>
        </form>
      )}
      {p.email && (
        <div className="flex items-center gap-3 text-2xs text-faint">
          <span className="h-px flex-1 bg-line" />
          或
          <span className="h-px flex-1 bg-line" />
        </div>
      )}
      {!showProvidersLoading && (
        <div className="flex flex-col gap-2">
          {p.oauth.length > 0 && <OAuthButtons ids={p.oauth} intent="login" />}
          <button
            type="button"
            className="btn-outline h-11 w-full justify-center gap-2.5 rounded-xl px-4 text-sm font-medium"
            disabled={busy}
            onClick={() => void beginPush()}
          >
            <Smartphone className="h-[18px] w-[18px] text-muted" aria-hidden />
            <span>使用其他设备确认登录</span>
          </button>
        </div>
      )}
      {!p.email && error && <p role="alert" className="text-2xs text-danger">{error}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- 各状态页

const fmtCode = (c: string) => (c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c);
const PLATFORM_TEXT: Record<string, string> = { mac: "Mac", windows: "Windows", linux: "Linux", ios: "iPhone", android: "Android", web: "网页" };
const fmtTime = (t: number) => new Date(t < 1e12 ? t * 1000 : t).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const httpStatus = (e: unknown) => (e as { status?: number } | null)?.status;
export const isExpiredDeviceCodeError = (e: unknown) =>
  httpStatus(e) === 404 || /INVALID_CODE|expired_token/i.test(String((e as Error | null)?.message ?? e ?? ""));

function ApproveDevice({ userCode, onDone }: { userCode: string; onDone: () => void }) {
  const [info, setInfo] = useState<DeviceCodeLookup | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "invalid" | "error">("loading");
  const [busy, setBusy] = useState<"" | "approve" | "deny">("");
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    setState("loading");
    lookupDeviceCode(userCode).then(
      (r) => { if (live) { setInfo(r); setState("ready"); } },
      (e) => { if (live) setState(isExpiredDeviceCodeError(e) ? "invalid" : "error"); },
    );
    return () => { live = false; };
  }, [userCode, nonce]);
  const decide = async (decision: "approve" | "deny") => {
    setBusy(decision);
    setError("");
    try {
      await approveDeviceCode(userCode, decision);
      toast(decision === "approve" ? `已批准 ${info?.device_name ?? "服务器"}` : "已拒绝", "ok");
      void refreshDirectory().catch(() => {});
      onDone();
    } catch (e) {
      if (isExpiredDeviceCodeError(e)) setState("invalid");
      else setError(accountError(e));
    } finally {
      setBusy("");
    }
  };
  const rows: [string, ReactNode][] = info
    ? [["名称", info.device_name], ["平台", PLATFORM_TEXT[info.platform] ?? info.platform], ["请求时间", fmtTime(info.created_at)], ["设备码", <span className="font-mono tracking-wider">{fmtCode(info.user_code)}</span>]]
    : [];
  return (
    <>
      {state === "loading" && <div className="flex justify-center py-6 text-muted" role="status" aria-label="加载中"><Spinner /></div>}
      {state === "invalid" && (
        <>
          <p role="alert" className="text-sm text-danger">设备码无效或已过期</p>
          <button type="button" className="btn-outline h-10" onClick={onDone}>关闭</button>
        </>
      )}
      {state === "error" && (
        <div className="flex items-center justify-between gap-3 rounded-lg bg-sunken px-3 py-2.5">
          <p className="text-2xs text-muted">无法连接账号服务</p>
          <button type="button" className="text-action" onClick={() => setNonce((n) => n + 1)}>重试</button>
        </div>
      )}
      {state === "ready" && (
        <>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-lg bg-sunken px-3 py-2.5 text-sm">
            {rows.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-muted">{k}</dt>
                <dd className="min-w-0 truncate text-fg">{v}</dd>
              </div>
            ))}
          </dl>
          {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
          <div className="grid grid-cols-2 gap-2">
            <button type="button" className="btn-outline h-10 justify-center" disabled={!!busy} onClick={() => void decide("deny")}>{busy === "deny" ? <Spinner /> : "拒绝"}</button>
            <button type="button" className="btn-primary h-10 justify-center" disabled={!!busy} onClick={() => void decide("approve")}>{busy === "approve" ? <Spinner /> : "批准"}</button>
          </div>
        </>
      )}
    </>
  );
}

function Onboarding() {
  const st = useEnrollState();
  const { desktopDownloadUrl } = useAccount();
  useEffect(() => {
    if (!desktopDownloadUrl) void loadProviders().catch(() => {});
  }, []);
  const spinner = <div className="flex justify-center py-3 text-muted"><Spinner /></div>;
  return (
    <>
      {st.incoming.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-line/60 [&>*+*]:border-t [&>*+*]:border-line/50">
          <Suspense fallback={spinner}><PendingRows requests={st.incoming} /></Suspense>
        </div>
      )}
      <section aria-labelledby="onboard-computer" className="flex items-center justify-between gap-4 rounded-xl border border-line/60 px-3 py-3 sm:px-4">
        <div className="min-w-0">
          <h2 id="onboard-computer" className="text-sm font-medium text-fg">电脑</h2>
          <p className="mt-0.5 text-2xs text-muted">安装桌面端并登录同一账号</p>
        </div>
        {desktopDownloadUrl && <a className="btn-outline shrink-0" href={desktopDownloadUrl} target="_blank" rel="noopener noreferrer">下载</a>}
      </section>
      <section aria-label="服务器" className="overflow-hidden rounded-xl border border-line/60 [&>*+*]:border-t [&>*+*]:border-line/50">
        <Suspense fallback={spinner}><VpsBind /></Suspense>
      </section>
    </>
  );
}

const pairCode = (raw: string) => {
  const text = raw.trim();
  if (/pair=/i.test(text)) return parsePairing(text)?.code ?? "";
  return text.replace(/\s+/g, "").toUpperCase();
};

function LanPair({ revoked, name, initialError }: { revoked: boolean; name?: string; initialError?: string }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError ?? "");
  const submit = async () => {
    const code = pairCode(value);
    if (!code) return setError("请输入配对码");
    setBusy(true);
    setError("");
    try {
      await consumePairingHash("#pair=" + encodeURIComponent(code), location.origin, browserLabel());
      // 整页重载：以新凭据重新建立连接
      location.reload();
    } catch (e) {
      setError(e instanceof DeviceError && e.status === 0 ? e.message : "配对码无效或已过期");
      setBusy(false);
    }
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      {revoked && <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-2xs text-danger">此浏览器的配对已失效</p>}
      <p className="text-sm text-muted">在 {name || "该设备"} 上打开 设置 › 环境与账号，开启局域网访问并生成配对码。</p>
      <label className="sr-only" htmlFor="lan-pair-code">配对码或链接</label>
      <input id="lan-pair-code" className="input h-10 font-mono" placeholder="配对码或链接" autoComplete="off" autoCapitalize="characters" spellCheck={false}
        value={value} onChange={(e) => setValue(e.target.value)} />
      {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
      <button type="submit" className="btn-primary h-10" disabled={busy || !value.trim()}>{busy ? <Spinner /> : "配对"}</button>
    </form>
  );
}

/** 捕获工作台/引导分块 404（如发布更新期间）或渲染异常，避免白屏；重载保留当前地址与会话 */
export class GateErrorBoundary extends Component<{ children: ReactNode; onReload?: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const reload = this.props.onReload ?? (() => location.reload());
    return (
      <Standalone title="加载失败">
        <p role="alert" className="text-sm text-muted">页面资源可能已更新，请重新加载。</p>
        <button type="button" className="btn-primary h-10" onClick={reload}>重新加载</button>
      </Standalone>
    );
  }
}

const ROLE_OPTIONS: { id: DesktopRole; title: string; summary: string; hint: string; icon: typeof Server }[] = [
  {
    id: "agent",
    title: "运行 AI 服务端",
    summary: "在本机运行 AI 员工，连接并回复外部渠道消息",
    hint: "开启后会在本机运行 AI 员工，数据保存在当前电脑。",
    icon: Server,
  },
  {
    id: "remote",
    title: "仅远程遥控",
    summary: "远程遥控同账号其他设备上的 AI 服务端",
    hint: "本机不运行 AI 员工，可随时在「设置 › 环境与账号」开启。",
    icon: Monitor,
  },
];

/** 桌面端引导步骤条：清晰呈现「登录 → 授权 → 模式」三步顺序 */
function DesktopStepStrip({ step }: { step: 2 | 3 }) {
  const steps = [
    { n: 1, label: "登录" },
    { n: 2, label: "授权" },
    { n: 3, label: "模式" },
  ] as const;
  return (
    <ol aria-label="启动步骤" className="-mt-2 flex items-center gap-2 text-2xs text-faint">
      {steps.map((item, idx) => {
        const done = item.n < step;
        const active = item.n === step;
        return (
          <li key={item.n} className="flex items-center gap-1.5">
            {idx > 0 && <span aria-hidden className="text-line">/</span>}
            <span className={cx("inline-flex items-center gap-1", active && "font-medium text-fg", done && "text-ok")}>
              {done ? <Check className="h-3 w-3" aria-hidden /> : <span className="tabular-nums">{item.n}</span>}
              {item.label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** 桌面端第 2 步：登录后进行系统权限授权，完成后进入模式选择或工作台 */
function DesktopPermissionsStep({
  email,
  needsRoleSetup,
  onContinue,
  onSkip,
}: {
  email?: string | null;
  needsRoleSetup?: boolean;
  onContinue?: () => void;
  onSkip?: () => void;
}) {
  const perm = useDesktopPermissionGuide({ poll: true });
  const [rechecking, setRechecking] = useState(false);
  const guide = perm.guide;
  // 等待系统提示的那一项刚变为已授权：直接推进到下一项（若底部置顶浮条已开启，由主进程自动切到下一项设置栏目，避免重复跳转）
  const [awaitingTarget, setAwaitingTarget] = useState<DesktopPermissionTarget | null>(null);
  const advancedFrom = useRef<DesktopPermissionTarget | null>(null);
  useEffect(() => {
    if (!guide || !awaitingTarget || guide.helperOpen || advancedFrom.current === awaitingTarget) return;
    const cur = guide.items.find((i) => i.settingsTarget === awaitingTarget);
    if (!cur || cur.status !== "granted") return;
    advancedFrom.current = awaitingTarget;
    setAwaitingTarget(null);
    const next = guide.items.find((i) => i.required && i.status !== "granted" && i.settingsTarget);
    if (next?.settingsTarget) void perm.requestPermission(next.settingsTarget);
  }, [guide, awaitingTarget, perm.requestPermission]);

  if (!guide) {
    return (
      <Standalone title="开启系统权限" aside={email ?? undefined} footer={<SignOutButton />}>
        {needsRoleSetup && <DesktopStepStrip step={2} />}
        <div className="flex justify-center py-6 text-muted"><Spinner /></div>
      </Standalone>
    );
  }

  const isMac = guide.platform === "darwin";
  const target = firstMissingTarget(guide);
  const lead = permissionLead(guide);

  const requestTarget = (t: DesktopPermissionTarget) => {
    advancedFrom.current = null;
    setAwaitingTarget(t);
    return perm.requestPermission(t);
  };

  const recheck = async () => {
    setRechecking(true);
    try {
      await perm.refresh(true);
    } finally {
      setRechecking(false);
    }
  };

  const handleContinue = () => {
    platform().storage.set(PERM_ONBOARDING_SEEN_KEY, "1");
    void perm.closeHelper();
    onContinue?.();
  };

  const handleSkip = () => {
    void perm.closeHelper();
    onSkip?.();
  };

  const handleRelaunch = async () => {
    platform().storage.set(PERM_ONBOARDING_SEEN_KEY, "1");
    await perm.relaunchApp();
  };

  let primary: { label: string; onClick: () => void; busy?: boolean } | null = null;
  if (guide.needsRestart) {
    primary = { label: "重启使权限生效", onClick: () => void handleRelaunch(), busy: perm.busyAction === "relaunch" };
  } else if (guide.ready) {
    primary = { label: needsRoleSetup ? "下一步：选择模式" : "进入工作台", onClick: handleContinue };
  } else if (isMac && target) {
    primary = {
      label: "授权",
      onClick: () => void requestTarget(target),
      busy: perm.busyAction !== null && perm.busyAction !== "relaunch",
    };
  } else if (!isMac) {
    primary = { label: "重新检测", onClick: () => void recheck(), busy: rechecking };
  }

  const footer = (
    <>
      <SignOutButton />
      {!guide.ready && !guide.needsRestart && onSkip && (
        <button type="button" className="text-action" onClick={handleSkip}>暂时跳过</button>
      )}
    </>
  );

  return (
    <Standalone title={permissionTitle(guide)} aside={email ?? undefined} footer={footer}>
      <div className="flex flex-col gap-3">
        {needsRoleSetup && <DesktopStepStrip step={2} />}
        {lead && <p className="-mt-1 text-2xs text-muted">{lead}</p>}
        <DesktopPermissionPanel
          guide={guide}
          busyAction={perm.busyAction}
          onRefresh={perm.refresh}
          onOpenHelper={perm.openHelper}
          onRequest={requestTarget}
          onOpenSettings={perm.openSettings}
          onRelaunch={handleRelaunch}
        />
        {primary && (
          <button
            type="button"
            className="btn-primary h-11 w-full justify-center rounded-xl text-sm font-medium"
            disabled={primary.busy}
            onClick={primary.onClick}
          >
            {primary.busy ? <Spinner /> : primary.label}
          </button>
        )}
      </div>
    </Standalone>
  );
}

/** 桌面端第 3 步：已登录并完成权限引导后，选择当前设备是遥控模式还是服务端模式 */
function DesktopSetup({ email }: { email?: string | null }) {
  const [role, setRole] = useState<DesktopRole | null>(() => {
    const saved = readKey("session", DESKTOP_ROLE_KEY);
    return saved === "agent" || saved === "remote" ? saved : null;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const pick = (next: DesktopRole) => {
    setRole(next);
    setError("");
    writeKey("session", DESKTOP_ROLE_KEY, next);
  };

  const applyRole = async (target: DesktopRole) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await setDesktopRole(target);
      writeKey("session", DESKTOP_ROLE_KEY, null);
      void refreshDirectory().catch(() => {});
    } catch (e) {
      const raw = e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim() : "";
      setError(raw || accountError(e));
    } finally {
      setBusy(false);
    }
  };

  const selected = ROLE_OPTIONS.find((o) => o.id === role);
  const footer = <SignOutButton />;

  return (
    <Standalone title="选择本机模式" aside={email ?? undefined} footer={footer}>
      <DesktopStepStrip step={3} />
      <div role="radiogroup" aria-label="本机角色" className="flex flex-col gap-2">
        {ROLE_OPTIONS.map((opt) => {
          const Icon = opt.icon;
          const on = role === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={busy}
              onClick={() => pick(opt.id)}
              className={cx(
                "flex items-start gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors",
                on ? "border-primary bg-primary/5" : "border-line/70 hover:bg-hover",
              )}
            >
              <span className={cx("mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg", on ? "bg-primary text-panel" : "bg-sunken text-muted")}>
                <Icon className="h-4 w-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-sm font-medium text-fg">
                  {opt.title}
                  {on && <Check className="h-3.5 w-3.5 text-primary" aria-hidden />}
                </span>
                <span className="mt-0.5 block text-2xs text-muted">{opt.summary}</span>
              </span>
            </button>
          );
        })}
      </div>
      {selected && <p className="rounded-lg bg-sunken px-3 py-2 text-2xs text-muted">{selected.hint}</p>}
      {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
      <button type="button" className="btn-primary h-10" disabled={!role || busy} onClick={() => role && void applyRole(role)}>
        {busy ? <Spinner /> : "进入工作台"}
      </button>
    </Standalone>
  );
}

/** 未通过认证时的界面（不含工作台）；测试也直接渲染它 */
export function GateScreen({
  gate,
  mode,
  email,
  userCode,
  enrollError,
  desktopNeedsSetup,
  onRetry,
  onApproved,
  onPermissionsDone,
  onPermissionsSkip,
}: {
  gate: Exclude<GateState, { s: "ready" }>;
  mode: Mode;
  email?: string | null;
  signedIn?: boolean;
  userCode?: string | null;
  enrollError?: string | null;
  desktopNeedsSetup?: boolean;
  onRetry?: () => void;
  onApproved?: () => void;
  onPermissionsDone?: () => void;
  onPermissionsSkip?: () => void;
}) {
  const signedIn = mode === "hosted" && gate.s !== "signed-out" && gate.s !== "unreachable";
  const aside = signedIn ? email ?? undefined : undefined;
  const footer = signedIn ? <SignOutButton /> : undefined;
  const [loginHeader, setLoginHeader] = useState<LoginStepHeader>({ title: "登录" });
  switch (gate.s) {
    case "checking":
      return <BootSplash />;
    case "desktop-permissions":
      return (
        <DesktopPermissionsStep
          email={email}
          needsRoleSetup={desktopNeedsSetup}
          onContinue={onPermissionsDone}
          onSkip={onPermissionsSkip}
        />
      );
    case "desktop-setup":
      return <DesktopSetup email={email} />;
    case "joining":
      if (enrollError) {
        return (
          <Standalone title="加入信任组失败" aside={aside} footer={footer}>
            <p role="alert" className="text-sm text-danger">{enrollError}</p>
            <button type="button" className="btn-primary h-10" onClick={onRetry}>重试</button>
          </Standalone>
        );
      }
      return <BootSplash text="正在加入…" />;
    case "unreachable": {
      const title = gate.target === "cp" ? "无法连接账号服务" : mode === "lan" ? `无法连接 ${gate.name || "该设备"}` : "本机服务未响应";
      return (
        <Standalone title={title}>
          <button type="button" className="btn-primary h-10" onClick={onRetry}>重试</button>
        </Standalone>
      );
    }
    case "signed-out":
      return (
        <Standalone title={loginHeader.title} onBack={loginHeader.onBack}>
          {userCode && <p className="text-2xs text-muted">登录后批准服务器 <span className="font-mono text-fg">{fmtCode(userCode)}</span></p>}
          <LoginForm authError={gate.authError} onStepChange={setLoginHeader} />
        </Standalone>
      );
    case "waiting":
      return (
        <EnrollWait
          submitError={enrollError}
          frame={({ title, children }) => (
            <Standalone
              title={title}
              aside={aside}
              footer={footer}
              backLabel="切换登录方式"
              onBack={() => void signOut().catch((e) => toast(accountError(e), "error"))}
            >
              {children}
            </Standalone>
          )}
        />
      );
    case "approve-device":
      return (
        <Standalone title="批准服务器登录" aside={aside} footer={footer}>
          <ApproveDevice userCode={gate.userCode} onDone={() => onApproved?.()} />
        </Standalone>
      );
    case "empty":
      return (
        <Standalone title="连接第一台设备" aside={aside} footer={footer}>
          <Onboarding />
          <Suspense fallback={null}><ApprovalBanner /></Suspense>
        </Standalone>
      );
    case "pair":
      return (
        <Standalone title={gate.name ? `连接到 ${gate.name}` : "配对此浏览器"}>
          <LanPair revoked={gate.reason === "revoked"} name={gate.name} initialError={gate.error} />
        </Standalone>
      );
  }
}

// ---------------------------------------------------------------- 门

export interface GateIntents {
  userCode?: string | null;
  authError?: string | null;
  pairError?: string | null;
}

const FORCED: Record<string, GateState> = {
  checking: { s: "checking" }, joining: { s: "joining" }, "signed-out": { s: "signed-out" }, waiting: { s: "waiting" },
  approve: { s: "approve-device", userCode: "ABCD1234" }, empty: { s: "empty" }, pair: { s: "pair", reason: "new", name: "Mac Studio" },
  revoked: { s: "pair", reason: "revoked", name: "Mac Studio" }, unreachable: { s: "unreachable", target: "cp" },
};

export default function Gate({ mode, intents = {} }: { mode: Mode; intents?: GateIntents }) {
  const st = useEnrollState();
  const host = useConn("local")!;
  const desktopHost = useDesktopHostState();
  const hasToken = !!host.token;
  const [userCode, setUserCode] = useState<string | null>(() => {
    const raw = intents.userCode ?? readKey("session", USER_CODE_KEY);
    return raw ? normalizeUserCode(raw) || null : null;
  });
  const [hint] = useState(() => mode === "hosted" && !intents.authError && (readKey("local", HINT_KEY) === "1" || readKey("session", RETURN_KEY) !== null));
  const [everOnline, setEverOnline] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [timerNonce, setTimerNonce] = useState(0);
  const [probe, setProbe] = useState<{ status: "pending" | "ok" | "error"; info?: EnvInfo }>({ status: "pending" });
  const lanUntrusted = mode === "lan" && !hasToken;

  // 局域网未配对：只读 env/info（设备名与访问方式），不启动业务连接
  useEffect(() => {
    if (!lanUntrusted) return;
    let live = true;
    setProbe({ status: "pending" });
    envInfo(localBase()).then((info) => live && setProbe({ status: "ok", info }), () => live && setProbe({ status: "error" }));
    return () => { live = false; };
  }, [lanUntrusted, timerNonce]);

  const phase = host.status.phase;
  useEffect(() => {
    if (phase === "online") setEverOnline(true);
  }, [phase]);
  useEffect(() => {
    if (mode === "hosted") return;
    setTimedOut(false);
    const t = setTimeout(() => setTimedOut(true), 10000);
    return () => clearTimeout(t);
  }, [mode, timerNonce]);

  const deviceCount = st.devices.filter((d) => d.kind === "device" && !d.capabilities?.includes("remote_only")).length;
  const desktopManaged = mode === "local" && !!platform().isDesktop && !!platform().managedHost;
  const desktopLoading = desktopManaged && !desktopHost.loaded;
  const desktopNeedsSetup = desktopManaged && desktopHost.loaded && !!desktopHost.state?.managed && desktopHost.state.role === null;
  // 托管桌面端任何模式都必须先登录账号，绝不允许绕过登录直接进入工作台
  const desktopNeedsLogin = desktopManaged && desktopHost.loaded && !!desktopHost.state?.managed && !st.account;
  const [permStepPassed, setPermStepPassed] = useState(false);
  const [permStepVisited, setPermStepVisited] = useState(false);
  // 退出登录或切换账号后重置权限步骤会话状态
  const prevAccountId = useRef(st.account?.id ?? null);
  useEffect(() => {
    const nextId = st.account?.id ?? null;
    if (prevAccountId.current !== nextId) {
      prevAccountId.current = nextId;
      setPermStepPassed(false);
      setPermStepVisited(false);
    }
  }, [st.account?.id]);
  const desktopPerm = useDesktopPermissionGuide({ poll: false });
  const permSeen = platform().storage.get(PERM_ONBOARDING_SEEN_KEY) === "1";
  const permDismissed = platform().storage.get(PERM_ONBOARDING_DISMISSED_KEY) === "1";
  const desktopPermissionsLoading = Boolean(desktopManaged && st.account && desktopPerm.available && desktopPerm.loading);
  const permGuideRequired = Boolean(
    desktopManaged &&
    st.account &&
    desktopPerm.available &&
    desktopPerm.guide &&
    shouldAutoOpenPermissionOnboarding(desktopPerm.guide, {
      seen: permSeen,
      dismissedForever: permDismissed,
      sessionDismissed: permStepPassed,
    }),
  );
  // 若用户已进入授权步骤且权限刚全部变绿，保留在该步骤让用户明确点击「下一步 / 进入工作台」再前进
  const desktopNeedsPermissions = Boolean(
    !permStepPassed && (permGuideRequired || (permStepVisited && desktopPerm.guide)),
  );
  useEffect(() => {
    if (permGuideRequired && !permStepVisited) setPermStepVisited(true);
  }, [permGuideRequired, permStepVisited]);
  const input: GateInput = {
    mode, session: st.session, signedIn: !!st.account, signedInHint: hint, enrollPhase: st.phase, deviceCount, userCode, authError: intents.authError,
    desktopLoading, desktopNeedsLogin, desktopPermissionsLoading, desktopNeedsPermissions, desktopNeedsSetup,
    host: {
      phase, everOnline, hasToken, timedOut, name: host.info?.name ?? probe.info?.name,
      access: host.info?.access ?? probe.info?.access, probe: lanUntrusted ? probe.status : undefined,
    },
    pairError: intents.pairError,
  };
  const forced = import.meta.env.DEV && isMock() ? FORCED[new URLSearchParams(location.search).get("gate") ?? ""] : undefined;
  const gate = forced ?? deriveGate(input);
  const ready = gate.s === "ready";

  // 账号：首拉与定时刷新（云端网页与本机端都需要；局域网在进入工作台后再拉）
  const accountEnabled = mode !== "lan" || ready;
  const accountId = st.account?.id;
  useEffect(() => {
    if (accountEnabled) void refreshDirectory().catch(() => {});
  }, [accountEnabled]);
  useEffect(() => {
    if (!accountEnabled || !accountId) return;
    const t = setInterval(() => void refreshDirectory({ followUp: false }).catch(() => {}), 15000);
    return () => clearInterval(t);
  }, [accountEnabled, accountId]);
  const enrollError = useEnrollDriver(st);

  // 设备连接：本机端立即；局域网有令牌（或服务端开放）时；云端网页入组后
  const runDevices = mode === "local" || (mode === "lan" && (hasToken || probe.info?.access === "open")) || (mode === "hosted" && st.phase === "member");
  useEffect(() => (runDevices ? startDevices() : undefined), [runDevices]);

  // 仅在服务端会话确认、非托管本机或已配对时预取工作台；避免未登录时预拉工作台分块
  const session = st.session;
  useEffect(() => {
    if ((mode === "local" && (!desktopManaged || session === "ok")) || (mode === "lan" && hasToken) || (mode === "hosted" && session === "ok")) {
      void loadApp().catch(() => {});
    }
  }, [mode, desktopManaged, hasToken, session]);

  // 登录提示位（仅布尔，非机密）；其他标签页退出时回到登录页
  useEffect(() => {
    if (mode !== "hosted") return;
    if (session === "ok" && accountId) writeKey("local", HINT_KEY, "1");
    if (session === "unauthorized") writeKey("local", HINT_KEY, null);
  }, [mode, session, accountId]);
  useEffect(() => {
    if (mode !== "hosted") return;
    const on = (e: StorageEvent) => {
      if (e.key === HINT_KEY && e.newValue === null && getAccountState().account) location.replace(location.pathname + location.search);
    };
    window.addEventListener("storage", on);
    return () => window.removeEventListener("storage", on);
  }, [mode]);

  // 账号服务短暂不可达：保留登录态并提示一次
  const prevSession = useRef(session);
  useEffect(() => {
    if (prevSession.current === "ok" && session === "error" && accountId) toast("账号服务连接中断，正在重试", "error");
    prevSession.current = session;
  }, [session, accountId]);

  // OAuth 成功回跳 #/account：还原发起前的地址并触发 hashchange 同步工作台路由
  useEffect(() => {
    if (mode !== "hosted" || session !== "ok") return;
    const back = readKey("session", RETURN_KEY);
    if (back === null) return;
    writeKey("session", RETURN_KEY, null);
    if (/^#\/account\/?$/.test(location.hash) && back !== location.hash) {
      history.replaceState(null, "", location.pathname + location.search + back);
      window.dispatchEvent(new Event("hashchange"));
    }
  }, [mode, session]);

  // 首台设备上线：自动进入工作台
  const prevGate = useRef(gate.s);
  useEffect(() => {
    if (prevGate.current === "empty" && gate.s === "ready") {
      const first = st.devices.find((d) => d.kind === "device");
      if (first) toast(`${first.name} 已连接`, "ok");
    }
    prevGate.current = gate.s;
  }, [gate.s]);

  useEffect(() => {
    if (!ready) document.title = gate.s === "joining" && enrollError ? `加入信任组失败 · ${PRODUCT_NAME}` : TITLES[gate.s];
  }, [ready, gate.s, enrollError]);

  const retry = () => {
    if (gate.s === "joining") return retryEnroll();
    if (gate.s === "unreachable" && gate.target === "cp") return void refreshDirectory().catch(() => {});
    setTimerNonce((n) => n + 1);
    if (!lanUntrusted) void retryDevice("local");
  };
  const approved = () => {
    writeKey("session", USER_CODE_KEY, null);
    setUserCode(null);
  };

  return (
    <>
      <GateErrorBoundary>
        {ready ? (
          <Suspense fallback={<BootSplash />}>
            <App key={accountId ?? (mode === "hosted" ? "anon" : "local")} />
          </Suspense>
        ) : (
          <GateScreen
            gate={gate}
            mode={mode}
            email={st.account?.contact_email ?? st.account?.display_name}
            signedIn={!!st.account}
            userCode={userCode}
            enrollError={enrollError}
            desktopNeedsSetup={desktopNeedsSetup}
            onRetry={retry}
            onApproved={approved}
            onPermissionsDone={() => setPermStepPassed(true)}
            onPermissionsSkip={() => setPermStepPassed(true)}
          />
        )}
      </GateErrorBoundary>
      <Toaster />
    </>
  );
}
