// 本端的信任组状态、入组申请与验证码输入。
import { RefreshCw } from "lucide-react";
import qrcode from "qrcode-generator";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  getAccountState, getEnrollConfirmation, getHostConn, recordPinRejected, submitEnrollPin, isControlOnly, isMock, refreshDirectory, submitEnrollRequest, useAccount, useConn,
} from "../core";
import type { EnrollRequest } from "../core/cp-types";
import { loadIdentity } from "../core/tunnel/crypto";
import { href, Spinner, toast } from "../ui";

/** T3 qr-code.tsx 的做法：按行合并深色模块，输出单条 SVG path */
export const QRCode = memo(function QRCode({ value, size = 168, label = "二维码" }: { value: string; size?: number; label?: string }) {
  const { d, n } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    const cmds: string[] = [];
    for (let y = 0; y < count; y++) {
      let start = -1;
      for (let x = 0; x <= count; x++) {
        const dark = x < count && qr.isDark(y, x);
        if (dark && start < 0) start = x;
        else if (!dark && start >= 0) {
          cmds.push(`M${start} ${y}h${x - start}v1H${start}z`);
          start = -1;
        }
      }
    }
    return { d: cmds.join(""), n: count };
  }, [value]);
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${n} ${n}`} width={size} height={size} shapeRendering="crispEdges">
      <rect width={n} height={n} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
});

// ---------------------------------------------------------------- 错误文案

const ERRORS: Record<string, string> = {
  EMAIL_EXISTS_USE_EXISTING_LOGIN: "该邮箱已属于另一个账号。请用原来的方式登录，再到「登录方式」里绑定。",
  IDENTITY_IN_USE: "这个登录方式已绑定其他账号",
  LAST_IDENTITY: "至少保留一种登录方式",
  REAUTH_REQUIRED: "需要重新验证身份，请退出后重新登录再操作",
  INVALID_CODE: "验证码错误或已过期",
  INVALID_EMAIL: "邮箱格式不正确",
  RATE_LIMIT: "操作太频繁，请稍后再试",
  PROVIDER_DISABLED: "该登录方式暂不可用",
  INVALID_STATE: "登录已超时，请重新发起",
  INVALID_PROVIDER_RESPONSE: "第三方登录失败，请重试",
  REQUEST_UNAVAILABLE: "请求已失效，请重新发起",
  INVALID_ENROLL_TOKEN: "接入命令已失效，请重新生成",
  UNAUTHORIZED: "登录已失效，请重新登录",
  "Enrollment confirmation mismatch": "确认码不一致，请核对新设备屏幕上的码",
  "Enrollment expired or stale": "请求已过期，请让新设备重新登录",
  "Enrollment head or approver mismatch": "信任组已变化或本机无批准权限，请刷新后重试",
  "Unauthorized grant": "不能授予超出本机的权限",
  "Unauthorized removal": "本机没有移除设备的权限",
  "Fleet fork": "信任链校验失败，已停止连接",
  NAME_CONFLICT: "设备名称已被其他端修改，已自动刷新，请重试",
  INVALID_NAME: "名称格式无效（限 1–40 个字符）",
  UNKNOWN_MEMBER: "该设备已不在账号中",
  LAST_FULL_MEMBER: "这是账号里最后一台管理员设备，无法移出",
  UNAUTHORIZED_SIGNER: "当前设备没有执行此操作的权限",
  NO_TRUSTED_DEVICE: "该邮箱暂无可批准的已登录设备，请使用邮箱验证码或第三方登录",
  DEVICE_ALREADY_ENROLLED: "此设备已在该账号中，请改用邮箱验证码或第三方登录",
  INVALID_PUSH_SESSION: "登录请求已失效，请重新发起",
  TOO_MANY_ATTEMPTS: "验证码错误次数过多，请重新发起",
  ATTEMPT_MISMATCH: "验证状态已更新，请重新输入验证码",
  RESPONSE_PENDING: "正在验证上一条提交，请稍候",
  INVALID_SIGNATURE: "设备签名校验失败，请重新发起",
  authorization_pending: "等待已登录设备完成批准",
  "No trusted enrollment challenge": "已登录设备尚未生成验证码，请先在已登录设备上点击「批准」",
  "Invalid PIN": "请输入 6 位数字验证码",
  access_denied: "登录请求已被已登录设备拒绝",
  expired_token: "登录请求已过期，请重新发起",
};
export function accountError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  const key = Object.keys(ERRORS).find((k) => raw.includes(k));
  if (key) return ERRORS[key];
  const status = (e as { status?: number })?.status;
  if (status === 0 || /fetch|network/i.test(raw)) return "无法连接账号服务";
  return raw && raw.length < 60 ? raw : "操作失败";
}

// ---------------------------------------------------------------- 状态

/** 桌面端由本机后端代表加入信任组；网页控制端与演示模式用浏览器自己的身份 */
const viaHost = () => !isMock() && !isControlOnly();

export function browserLabel() {
  if (typeof navigator === "undefined") return "浏览器";
  const ua = navigator.userAgent || "";
  const isIpad = /iPad/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1);
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : isIpad
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS X/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /Linux/.test(ua)
              ? "Linux"
              : "设备";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "浏览器";
  return `${os} · ${browser}`;
}

export function identityError(e: unknown): string {
  const name = e instanceof Error ? e.name : "";
  const msg = e instanceof Error ? e.message : String(e ?? "");
  const text = `${name} ${msg}`;
  if (/NotSupportedError|Ed25519|algorithm|subtle/i.test(text)) return "当前浏览器不支持所需加密功能，请升级浏览器后重试";
  if (/IndexedDB|IDB|SecurityError|InvalidStateError|QuotaExceeded|AbortError|UnknownError/i.test(text)) return "无法访问浏览器本地存储，请检查隐私模式设置后重试";
  return msg ? `浏览器身份初始化失败：${msg}` : "浏览器身份初始化失败，请重试";
}

/** 本端在信任组里的公钥及初始化错误（订阅 retryEnroll，失败后可重试） */
export function useSelfIdentity(): { pub: string | null; error: string | null } {
  const { account } = useAccount();
  const hostPub = useConn("local")?.info?.public_key || null;
  const host = viaHost();
  const [nonce, setNonce] = useState(0);
  const [browser, setBrowser] = useState<{ account: string; pub: string | null; error: string | null } | null>(null);
  useEffect(() => {
    const f = () => setNonce((n) => n + 1);
    retryListeners.add(f);
    return () => void retryListeners.delete(f);
  }, []);
  useEffect(() => {
    if (!account || host) return;
    let live = true;
    setBrowser((prev) => (prev?.account === account.id && prev.pub ? prev : { account: account.id, pub: null, error: null }));
    loadIdentity(account.id).then(
      (id) => live && setBrowser({ account: account.id, pub: id.pub, error: null }),
      (e) => live && setBrowser({ account: account.id, pub: null, error: identityError(e) }),
    );
    return () => { live = false; };
  }, [account?.id, host, nonce]);
  if (!account) return { pub: null, error: null };
  if (host) return { pub: hostPub, error: null };
  return browser?.account === account.id ? { pub: browser.pub, error: browser.error } : { pub: null, error: null };
}

/** 本端在信任组里的公钥 */
export function useSelfKey(): string | null {
  return useSelfIdentity().pub;
}

export type EnrollPhase = "signed-out" | "loading" | "member" | "waiting" | "bootstrapping";

/** 选择本端待处理入组请求：优先已收到批准方 challenge_nonce 且未过期的请求，避免重复申请时与审批端错配 */
export function selectOwnEnrollRequest(
  requests: readonly EnrollRequest[],
  self: string | null,
  headHash: string,
  now = Date.now() / 1000,
): EnrollRequest | undefined {
  if (!self) return undefined;
  const matching = requests.filter(
    (r) => r.public_key === self && r.status === "pending" && r.head_hash === headHash,
  );
  if (!matching.length) return undefined;
  const reversed = matching.slice().reverse();
  return (
    reversed.find((r) => !!r.challenge_nonce && r.expires_at > now) ??
    reversed.find((r) => r.expires_at > now) ??
    reversed[0]
  );
}

/** 筛选待本端批准的新设备请求：按公钥去重，优先保留本端已发 challenge 的记录或最新请求 */
export function selectIncomingEnrollRequests(
  requests: readonly EnrollRequest[],
  members: readonly { public_key: string }[],
  requireApproval: boolean,
  self: string | null,
  headHash: string,
  now = Date.now() / 1000,
): EnrollRequest[] {
  const filtered = requests.filter(
    (r) =>
      r.status === "pending" &&
      !r.join_mac &&
      r.head_hash === headHash &&
      (requireApproval || r.auto_eligible === false) &&
      (!r.approver_public_key || r.approver_public_key === self) &&
      !members.some((m) => m.public_key === r.public_key) &&
      r.expires_at > now,
  );
  const byKey = new Map<string, EnrollRequest>();
  for (const r of filtered) {
    const prev = byKey.get(r.public_key);
    const prevChallenged = !!prev?.challenge_nonce && prev.approver_public_key === self;
    const currChallenged = !!r.challenge_nonce && r.approver_public_key === self;
    if (!prev || currChallenged || (!prevChallenged && r.created_at >= prev.created_at)) {
      byKey.set(r.public_key, r);
    }
  }
  return [...byKey.values()];
}

export function useEnrollState() {
  const s = useAccount();
  const { pub: self, error: selfError } = useSelfIdentity();
  const member = self ? s.members.find((m) => m.public_key === self) : undefined;
  const now = Date.now() / 1000;
  const own = selectOwnEnrollRequest(s.requests, self, s.fleetHead.hash, now);
  const phase: EnrollPhase = !s.account ? "signed-out" : !self ? "loading" : member ? "member" : s.fleetHead.seq < 0 ? "bootstrapping" : "waiting";
  const canApprove = !!member?.scopes.includes("operate");
  const incoming = canApprove && member?.targets === "*"
    ? selectIncomingEnrollRequests(s.requests, s.members, s.requireApproval, self, s.fleetHead.hash, now)
    : [];
  return { ...s, self, selfError, member, own, phase, canApprove, incoming };
}

// 每个账号 + 身份 + 链头只自动提交一次；进行中请求不允许重试重复提交，失败后释放标记
const submitted = new Set<string>();
const inFlight = new Set<string>();
const retryListeners = new Set<() => void>();
export function retryEnroll() {
  for (const key of [...submitted]) {
    if (!inFlight.has(key)) submitted.delete(key);
  }
  retryListeners.forEach((f) => f());
}
export function runEnrollSubmit(key: string, submit: () => Promise<unknown>): Promise<void> | null {
  if (submitted.has(key) || inFlight.has(key)) return null;
  submitted.add(key);
  inFlight.add(key);
  return Promise.resolve().then(submit).then(
    () => {
      inFlight.delete(key);
      return undefined;
    },
    (e) => {
      inFlight.delete(key);
      submitted.delete(key);
      throw e;
    },
  );
}

/** 在 Gate 中挂载一次：自动提交入组申请、等待期间轮询、入组成功提示；返回当前未恢复的身份或提交错误 */
export function useEnrollDriver(st: ReturnType<typeof useEnrollState>): string | null {
  const host = useConn("local");
  const [nonce, setNonce] = useState(0);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const attemptRef = useRef(0);
  useEffect(() => {
    const f = () => {
      if (inFlight.size === 0) attemptRef.current++;
      setSubmitError(null);
      setNonce((n) => n + 1);
    };
    retryListeners.add(f);
    return () => void retryListeners.delete(f);
  }, []);
  const accountId = st.account?.id;
  useEffect(() => {
    attemptRef.current++;
    setSubmitError(null);
  }, [accountId]);
  useEffect(() => {
    if (st.phase === "member" || st.own) setSubmitError(null);
  }, [st.phase, st.own?.id]);
  useEffect(() => {
    if (!viaHost()) return;
    return getHostConn().events.onEvent((e) => {
      if (e.type === "enroll.pin_rejected") recordPinRejected(e.request_id, e.attempts_left);
      if (e.type === "account.changed" || e.type === "account.revoked" || e.type === "fleet.changed") void refreshDirectory().catch(() => {});
    });
  }, []);
  useEffect(() => {
    if (!accountId || !st.self) return;
    // 信任组为空：网页端自建 genesis；桌面端由本机后端自行初始化
    const needs = (st.phase === "waiting" && !st.own) || (st.phase === "bootstrapping" && !viaHost());
    const key = `${accountId}:${st.self}:${st.fleetHead.seq}`;
    if (st.own) submitted.add(key);
    if (!needs) return;
    const name = viaHost() ? host?.name || "桌面端" : browserLabel();
    const pending = runEnrollSubmit(key, () => submitEnrollRequest(name, viaHost() ? host?.platform ?? "desktop" : "web"));
    if (!pending) return;
    const attempt = ++attemptRef.current;
    setSubmitError(null);
    void pending.catch((e) => {
      if (attempt !== attemptRef.current) return;
      const msg = accountError(e);
      setSubmitError(msg);
      toast(msg, "error");
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, st.self, st.phase, st.own?.id, st.fleetHead.seq, nonce]);
  useEffect(() => {
    if (st.phase !== "waiting") return;
    const t = setInterval(() => void refreshDirectory({ followUp: false }).catch(() => {}), 4000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshDirectory({ followUp: false }).catch(() => {});
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [st.phase]);
  const prev = useRef(st.phase);
  useEffect(() => {
    if (prev.current === "waiting" && st.phase === "member") toast("已加入信任组", "ok");
    prev.current = st.phase;
  }, [st.phase]);
  return st.selfError ?? submitError;
}

// ---------------------------------------------------------------- 等待批准卡片

/** 认证门传入独立页壳；不传时渲染为账号页内的卡片 */
export type EnrollFrame = (p: { title: string; children: ReactNode }) => ReactNode;

export function slowEnrollmentMessage(expired: boolean, session: string, presenceKnown: boolean,
  devices: ReturnType<typeof useAccount>["devices"]) {
  if (expired) return "入组请求已过期";
  if (session === "error") return "账号状态同步失败";
  if (presenceKnown && !devices.some(d => d.kind === "device" && d.online)) return "没有在线的已登录设备";
  return "等待已登录设备确认";
}

export interface EnrollRecoveryState {
  message: string;
  action: "refresh" | "resubmit";
  buttonLabel: string;
}

export function resolveEnrollRecovery(input: {
  hasOwn: boolean;
  samePreviousRequest: boolean;
  needsManual: boolean;
  slow: boolean;
  expired: boolean;
  locked: boolean;
  hasSubmitError: boolean;
  session: string;
  presenceKnown: boolean;
  devices: ReturnType<typeof useAccount>["devices"];
}): EnrollRecoveryState | null {
  const ended = !input.hasOwn && !input.hasSubmitError && input.samePreviousRequest;
  if (
    !(
      (!input.hasOwn && input.hasSubmitError) ||
      input.locked ||
      input.expired ||
      ended ||
      (input.needsManual && !input.hasOwn) ||
      (!input.needsManual && input.slow)
    )
  ) {
    return null;
  }
  if (!input.hasOwn && input.hasSubmitError) {
    return { message: "入组请求提交失败", action: "resubmit", buttonLabel: "重试" };
  }
  if (input.locked) {
    return { message: "验证码错误（还可重试 0 次）", action: "resubmit", buttonLabel: "重新发起" };
  }
  if (input.expired) {
    return { message: "入组请求已过期", action: "resubmit", buttonLabel: "重新发起" };
  }
  if (ended || (input.needsManual && !input.hasOwn)) {
    return { message: "请求已结束", action: "resubmit", buttonLabel: "重新发起" };
  }
  const waitMessage = slowEnrollmentMessage(false, input.session, input.presenceKnown, input.devices);
  if (input.hasOwn) {
    return { message: waitMessage, action: "refresh", buttonLabel: "重试" };
  }
  return { message: waitMessage, action: "resubmit", buttonLabel: "重新发起" };
}

export default function EnrollWait({ frame, submitError }: { frame?: EnrollFrame; submitError?: string | null }) {
  const st = useEnrollState(),
    own = st.own;
  const lastRequest = useRef(own);
  if (own) lastRequest.current = own;
  const previous = lastRequest.current;
  const sameRequest = previous?.account_id === st.account?.id && previous?.public_key === st.self &&
    previous?.head_hash === st.fleetHead.hash;
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const [waitingChallengeHint, setWaitingChallengeHint] = useState(false);
  const [submittedAttempt, setSubmittedAttempt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [slow, setSlow] = useState(false);
  const [legacyConfirm, setLegacyConfirm] = useState<{ qrUri: string; code: string } | null>(null);
  const [nowSec, setNowSec] = useState(() => Date.now() / 1000);
  const pinInputRef = useRef<HTMLInputElement>(null);
  const needsManual = st.requireApproval || own?.auto_eligible === false;
  const isLegacyChallenge = !!own?.challenge_nonce && own.challenge_mode !== "pin6";
  useEffect(() => {
    if (!own?.expires_at) return;
    const t = setInterval(() => setNowSec(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [own?.expires_at]);
  useEffect(() => {
    setInput("");
    setError("");
    setWaitingChallengeHint(false);
    setSubmittedAttempt(null);
    setLegacyConfirm(null);
  }, [own?.id]);
  useEffect(() => {
    if (own?.challenge_nonce && waitingChallengeHint) {
      setWaitingChallengeHint(false);
      setError("");
    }
  }, [own?.challenge_nonce, waitingChallengeHint]);
  useEffect(() => {
    if (!own || !isLegacyChallenge) {
      setLegacyConfirm(null);
      return;
    }
    let live = true;
    void getEnrollConfirmation(own.id)
      .then((c) => live && setLegacyConfirm({ qrUri: c.qrUri, code: c.code }))
      .catch((e) => live && setError(accountError(e)));
    return () => {
      live = false;
    };
  }, [own?.id, own?.challenge_nonce, own?.challenge_mode, isLegacyChallenge]);
  useEffect(() => {
    setSlow(false);
    if (needsManual || st.phase !== "waiting") return;
    const timer = setTimeout(() => setSlow(true), 10000);
    return () => clearTimeout(timer);
  }, [st.phase, needsManual, own?.id]);
  const rejected = st.pinRejected;
  const left = rejected && rejected.requestId === own?.id ? rejected.attemptsLeft : null;
  useEffect(() => {
    if (left !== null) {
      setInput("");
      setSubmittedAttempt(null);
      setError(`验证码错误（还可重试 ${left} 次）`);
      requestAnimationFrame(() => pinInputRef.current?.focus());
    }
  }, [left, rejected?.seq]);
  useEffect(() => {
    if (
      submittedAttempt !== null &&
      own &&
      (own.verify_attempts ?? 0) >= submittedAttempt &&
      !own.response_proof
    ) {
      setSubmittedAttempt(null);
      setInput("");
      setError(`验证码错误（还可重试 ${3 - submittedAttempt} 次）`);
      requestAnimationFrame(() => pinInputRef.current?.focus());
    }
  }, [own, submittedAttempt]);
  const submitCode = async (digits: string) => {
    if (digits.length !== 6 || !own || busy || submittedAttempt !== null) return;
    setBusy(true);
    setError("");
    setWaitingChallengeHint(false);
    try {
      let target: EnrollRequest | undefined = own;
      if (!target.challenge_nonce) {
        await refreshDirectory();
        const latest = getAccountState();
        target = selectOwnEnrollRequest(latest.requests, st.self, latest.fleetHead.hash);
      }
      if (!target?.challenge_nonce) {
        setWaitingChallengeHint(true);
        setError("已登录设备尚未生成验证码，请先在已登录设备上点击「批准」");
        return;
      }
      if (target.challenge_mode !== "pin6") return;
      const r = await submitEnrollPin(target.id, digits);
      setSubmittedAttempt(r.attempt);
      await refreshDirectory();
    } catch (e) {
      setError(accountError(e));
      setInput("");
    } finally {
      setBusy(false);
    }
  };
  const change = async (value: string) => {
    const digits = value.replace(/[^0-9]/g, "").slice(0, 6);
    setInput(digits);
    setError("");
    setWaitingChallengeHint(false);
    if (digits.length !== 6) return;
    await submitCode(digits);
  };
  const manualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refreshDirectory();
    } catch (e) {
      setError(accountError(e));
    } finally {
      setRefreshing(false);
    }
  };
  if (st.revoked && !st.account && !frame) {
    return (
      <div role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
        此设备已被移出账号，请重新登录后再使用。
      </div>
    );
  }
  if (st.phase !== "waiting") return frame ? frame({ title: "等待批准", children: null }) : null;
  const retry = () => {
    if (!own) return retryEnroll();
    void submitEnrollRequest(own.name, own.platform).catch((e) => setError(accountError(e)));
  };
  const locked =
    !own &&
    !!st.pinRejected &&
    st.pinRejected.requestId === previous?.id &&
    st.pinRejected.attemptsLeft === 0;
  const title = needsManual ? "等待批准" : "正在加入…";
  const expiresAt = own?.expires_at ?? (sameRequest ? previous?.expires_at : undefined);
  const secondsLeft = expiresAt !== undefined ? Math.max(0, Math.round(expiresAt - nowSec)) : 0;
  const countdownText = expiresAt !== undefined ? `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}` : "";
  const expired = expiresAt !== undefined && expiresAt <= nowSec;
  const recovery = resolveEnrollRecovery({
    hasOwn: !!own,
    samePreviousRequest: sameRequest,
    needsManual,
    slow,
    expired,
    locked,
    hasSubmitError: !!submitError,
    session: st.session,
    presenceKnown: viaHost() || st.presenceReady,
    devices: st.devices,
  });
  const body = (
    <>
      {needsManual && own && !isLegacyChallenge && (
        <>
          <ol className="space-y-1.5 text-sm">
            <li>1. 在已登录设备上点击「批准」</li>
            <li>2. 输入对方显示的 6 位验证码</li>
          </ol>
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void submitCode(input);
            }}
          >
            <input
              ref={pinInputRef}
              aria-label="6 位验证码"
              className="input h-11 w-full text-center font-mono text-2xl tracking-[0.3em]"
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              autoFocus
              placeholder="000000"
              value={input}
              disabled={busy || submittedAttempt !== null}
              onChange={(e) => void change(e.target.value)}
            />
            <button
              type="submit"
              className="btn-primary h-10 w-full justify-center"
              disabled={busy || submittedAttempt !== null || input.length !== 6}
            >
              {busy || submittedAttempt !== null ? <Spinner /> : "验证"}
            </button>
          </form>
          {!own.challenge_nonce && submittedAttempt === null && (
            <div role="status" className="flex items-center justify-between gap-2 text-2xs text-muted">
              <span className="flex items-center gap-1.5">
                <Spinner className="h-3 w-3" />
                等待已登录设备生成验证码
              </span>
              <span className="flex items-center gap-2">
                {countdownText && <span className="tabular-nums">{countdownText}</span>}
                <button
                  type="button"
                  className="text-action"
                  disabled={refreshing}
                  onClick={() => void manualRefresh()}
                >
                  {refreshing ? "刷新中…" : "刷新"}
                </button>
              </span>
            </div>
          )}
        </>
      )}
      {needsManual && isLegacyChallenge && legacyConfirm && (
        <div className="flex flex-col items-center gap-3">
          <div className="rounded-lg bg-white p-2">
            <QRCode value={legacyConfirm.qrUri} size={160} label="入组确认二维码" />
          </div>
          <p className="font-mono text-2xl tracking-wider">{legacyConfirm.code}</p>
        </div>
      )}
      {import.meta.env.DEV && isMock() && own?.challenge_nonce && !isLegacyChallenge && (
        <p className="text-2xs text-muted">演示验证码 482 916</p>
      )}
      {submittedAttempt !== null && (
        <p role="status" className="text-sm text-muted">
          正在验证…
        </p>
      )}
      {(error || (!own && submitError)) && (
        <p role="alert" className="text-sm text-danger">
          {error || submitError}
        </p>
      )}
      {recovery && (
        <div className="flex items-center justify-between gap-3 text-sm">
          <span>{recovery.message}</span>
          <button
            className="btn-outline"
            onClick={recovery.action === "refresh" ? () => void refreshDirectory().catch(() => {}) : retry}
          >
            <RefreshCw className="h-4 w-4" />
            {recovery.buttonLabel}
          </button>
        </div>
      )}
    </>
  );
  if (frame) {
    return frame({ title, children: body });
  }
  return (
    <section className="flex w-full flex-col gap-3 rounded-xl border border-line/60 bg-panel p-5">
      <h2 className="text-base font-semibold">{title}</h2>
      {body}
      {/* 云端网页（https）无法连接 http 局域网设备，只在本机端提供 */}
      {!isControlOnly() && (
        <div className="mt-1 text-2xs">
          <a className="text-action" href={href("environments", "lan")}>
            离线局域网配对
          </a>
        </div>
      )}
    </section>
  );
}

export function Step({ n }: { n: number }) {
  return <span aria-hidden className="mt-px flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-hover text-[11px] font-medium text-muted">{n}</span>;
}
