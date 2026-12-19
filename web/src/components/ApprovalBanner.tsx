import { Check, ChevronLeft, ChevronRight, Copy, Laptop, Monitor, Server, ShieldCheck, Smartphone, Wifi } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  approveEnrollRequest,
  denyEnrollRequest,
  errText,
  isControlOnly,
  isMock,
  issueEnrollChallenge,
  issueEnrollPinChallenge,
  platform,
  resumeEnrollPinChallenge,
  useAccount,
  useConnections,
  type DeviceConn,
  type NearbyPairRequest,
} from "../core";
import type { CloudScope, EnrollRequest } from "../core/cp-types";
import { cx, href, Modal, Spinner, toast } from "../ui";
import { accountError, useEnrollState, useSelfKey } from "./EnrollWait";

// ---------------------------------------------------------------- 成员名称（信任链只存公钥，批准时记下名字供列表显示）

const LABELS_KEY = "fleet-member-labels.v1";
export function memberLabel(pub: string): string | null {
  try {
    return (JSON.parse(platform().storage.get(LABELS_KEY) ?? "{}") as Record<string, string>)[pub] ?? null;
  } catch {
    return null;
  }
}
function rememberLabel(pub: string, name: string) {
  try {
    const all = JSON.parse(platform().storage.get(LABELS_KEY) ?? "{}") as Record<string, string>;
    platform().storage.set(LABELS_KEY, JSON.stringify({ ...all, [pub]: name }));
  } catch {
    /* 存储不可用 */
  }
}

const PLATFORM_TEXT: Record<string, string> = { mac: "Mac", windows: "Windows", linux: "Linux", ios: "iPhone", android: "Android", web: "网页" };
const platformText = (p: string) => PLATFORM_TEXT[p] ?? p;
function placeText(loc: EnrollRequest["location"]): string {
  const country = loc?.country && /^[A-Z]{2}$/.test(loc.country)
    ? new Intl.DisplayNames(["zh-CN"], { type: "region" }).of(loc.country)
    : loc?.country;
  return [country, loc?.region, loc?.city].filter(Boolean).join(" · ");
}
export const requestIcon = (r: EnrollRequest) => (r.kind === "client" && /ios|android|iphone/i.test(r.platform + r.name) ? <Smartphone /> : <Monitor />);

function useSecondsLeft(until?: number) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [until]);
  return until ? Math.max(0, Math.round(until - now)) : 0;
}

export function ApprovalModal({ request, onClose }: { request: EnrollRequest | null; onClose: () => void }) {
  return request ? <ApprovalSteps key={request.id} request={request} onClose={onClose} /> : null;
}

function ApprovalSteps({ request, onClose }: { request: EnrollRequest; onClose: () => void }) {
  const state = useAccount();
  const self = useSelfKey();
  const [step, setStep] = useState(1);
  const [pin, setPin] = useState("");
  const [legacyCode, setLegacyCode] = useState("");
  const [lostChallenge, setLostChallenge] = useState(false);
  const [scope, setScope] = useState<"operate" | "read">("operate");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const left = useSecondsLeft(request.expires_at);
  const latest = state.requests.find((r) => r.id === request.id) ?? request;
  const legacyQr =
    latest.supports_pin6 === false ||
    (!!latest.challenge_nonce && latest.challenge_mode === "qr");
  const member = state.members.some((m) => m.public_key === request.public_key);
  const pending = state.requests.some((r) => r.id === request.id);
  const autoApprovedOnly = latest.auto_eligible === true;
  const headChanged = latest.head_hash !== state.fleetHead.hash;
  useEffect(() => {
    if (member && step === 3) {
      rememberLabel(request.public_key, request.name);
      toast(`已批准 ${request.name}`, "ok");
    }
    if (member || !pending || autoApprovedOnly || headChanged) onClose();
  }, [member, pending, autoApprovedOnly, headChanged, step, request, onClose]);
  useEffect(() => {
    if (!latest.challenge_nonce || latest.approver_public_key !== self || latest.challenge_mode !== "pin6")
      return;
    let live = true;
    void resumeEnrollPinChallenge(request.id)
      .then((res) => {
        if (!live) return;
        if (res) {
          setScope(res.scopes.includes("operate") ? "operate" : "read");
          setPin(res.pin);
          setStep(3);
        } else {
          setLostChallenge(true);
        }
      })
      .catch(() => live && setLostChallenge(true));
    return () => {
      live = false;
    };
  }, [request.id, latest.challenge_nonce, latest.approver_public_key, latest.challenge_mode, self]);
  const submit = async (allow: boolean) => {
    setBusy(true);
    setError("");
    try {
      if (allow) {
        const scopes: CloudScope[] = scope === "operate" ? ["read", "operate"] : ["read"];
        if (legacyQr) {
          if (!latest.challenge_nonce) await issueEnrollChallenge(request.id);
          setStep(3);
        } else {
          const result = await issueEnrollPinChallenge(request.id, scopes);
          setPin(result.pin);
          setStep(3);
        }
      } else {
        await denyEnrollRequest(request.id);
        onClose();
      }
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };
  const submitLegacyApprove = async () => {
    setBusy(true);
    setError("");
    try {
      const scopes: CloudScope[] = scope === "operate" ? ["read", "operate"] : ["read"];
      await approveEnrollRequest(request.id, { code: legacyCode.trim(), scopes });
      rememberLabel(request.public_key, request.name);
      toast(`已批准 ${request.name}`, "ok");
      onClose();
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };
  const loc = request.location;
  const place = placeText(loc);
  return (
    <Modal
      open
      onClose={onClose}
      title={
        lostChallenge
          ? "验证码已失效"
          : step === 1
            ? "允许新设备登录？"
            : step === 2
              ? "设备权限"
              : legacyQr
                ? "核对确认码"
                : "登录验证码"
      }
      width={400}
    >
      <div className="flex flex-col gap-4">
        {lostChallenge ? (
          <>
            <p className="text-sm text-muted">
              当前页面刷新后未保留原验证码，请先拒绝此请求，再让新设备重新发起。
            </p>
            <div className="flex justify-end gap-2">
              <button disabled={busy} className="btn-primary" onClick={() => void submit(false)}>
                {busy ? <Spinner /> : "拒绝并重来"}
              </button>
            </div>
          </>
        ) : (
          <>
        {step === 1 && (
          <>
            <div className="overflow-hidden rounded-lg bg-sunken">
              {loc?.lat != null && loc.lon != null && (
                <svg
                  viewBox="0 0 360 180"
                  className="h-28 w-full text-muted"
                  aria-label="近似位置经纬网"
                  role="img"
                >
                  <path
                    d="M0 30h360M0 60h360M0 90h360M0 120h360M0 150h360M60 0v180M120 0v180M180 0v180M240 0v180M300 0v180"
                    stroke="currentColor"
                    opacity=".22"
                  />
                  <path
                    d="m12 37 30-20 52 3 33 15-17 15-23 4-15 23-19-7-16-26Zm65 40 29 5 16 18-13 29-19 27-9-37Zm66-31 28-18 33-4 12-10 57 5 54 19-13 20-28 1-15 27-15-11-9-15-30 2-18-9-18 5Zm17 16 37-3 19 21-12 28-15 18-12-22-10-16Zm109 53 27-10 20 14-6 16-31-3Z"
                    fill="currentColor"
                    opacity=".28"
                  />
                  <circle
                    cx={180 + loc.lon}
                    cy={90 - loc.lat}
                    r="9"
                    fill="currentColor"
                    className="text-primary"
                    opacity=".22"
                  />
                  <circle
                    cx={180 + loc.lon}
                    cy={90 - loc.lat}
                    r="4"
                    fill="currentColor"
                    className="text-primary"
                  />
                </svg>
              )}
              <p className="px-3 py-2 text-sm font-medium">
                {place
                  ? place + "附近"
                  : loc?.lat != null && loc.lon != null
                    ? `${loc.lat}°, ${loc.lon}° 附近`
                    : "位置未知"}
              </p>
            </div>
            <div className="flex items-center gap-3">
              {requestIcon(request)}
              <div>
                <p className="font-medium">{request.name}</p>
                <p className="text-2xs text-muted">
                  {platformText(request.platform)} · 指纹 {request.endpoint_fp.slice(0, 8)} ·{" "}
                  {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} 后失效
                </p>
              </div>
            </div>
          </>
        )}
        {step === 2 && (
          <div className="seg" role="group" aria-label="权限">
            {(["operate", "read"] as const).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={scope === s}
                className={cx("seg-item flex-1", scope === s && "seg-on")}
                onClick={() => setScope(s)}
              >
                {s === "operate" ? "可操作" : "只读"}
              </button>
            ))}
          </div>
        )}
        {step === 3 && legacyQr ? (
          <div className="flex flex-col gap-3">
            <input
              aria-label="8 位确认码"
              className="input w-full text-center font-mono text-xl uppercase tracking-widest"
              placeholder="XXXX-XXXX"
              value={legacyCode}
              disabled={busy}
              onChange={(e) => setLegacyCode(e.target.value)}
            />
            <div className="flex justify-end gap-2">
              <button disabled={busy} className="btn-ghost" onClick={() => void submit(false)}>
                不允许
              </button>
              <button
                disabled={!left || busy || !legacyCode.trim()}
                className="btn-primary"
                onClick={() => void submitLegacyApprove()}
              >
                {busy ? <Spinner /> : "批准"}
              </button>
            </div>
          </div>
        ) : step === 3 ? (
          <div className="py-4 text-center">
            <p className="font-mono text-4xl tracking-widest">
              {pin.slice(0, 3)} {pin.slice(3)}
            </p>
            <p role="status" className="mt-4 flex items-center justify-center gap-2 text-sm text-muted">
              {left ? (
                <>
                  <Spinner />
                  等待新设备输入验证码
                </>
              ) : (
                "验证码已过期"
              )}
            </p>
            {isMock() && (
              <button
                className="btn-ghost mt-3"
                onClick={() =>
                  window.dispatchEvent(
                    new CustomEvent("demo.enroll.input", { detail: { id: request.id, pin } }),
                  )
                }
              >
                模拟新设备输入
              </button>
            )}
          </div>
        ) : (
          <div className="flex justify-end gap-2">
            <button
              disabled={busy}
              className="btn-ghost"
              onClick={() => (step === 1 ? void submit(false) : setStep(1))}
            >
              {step === 1 ? "不允许" : "返回"}
            </button>
            <button
              disabled={!left || busy}
              className="btn-primary"
              onClick={() => (step === 1 ? setStep(2) : void submit(true))}
            >
              {busy ? <Spinner /> : step === 1 ? "允许" : "继续"}
            </button>
          </div>
        )}
          </>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- 右上角审批卡片

const LEAVE_MS = 140;

export default function ApprovalBanner() {
  const st = useEnrollState();
  const self = useSelfKey();
  const [open, setOpen] = useState<EnrollRequest | null>(null);
  const [index, setIndex] = useState(0);
  const [snoozed, setSnoozed] = useState<ReadonlySet<string>>(() => new Set());
  const [leaving, setLeaving] = useState(false);
  const [busy, setBusy] = useState<"" | "approve" | "deny">("");
  const [scope, setScope] = useState<"operate" | "read">("operate");
  const [pins, setPins] = useState<Record<string, { pin: string; scopes: CloudScope[] }>>({});
  const [lostPins, setLostPins] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const card = useRef<HTMLDivElement>(null);
  const prevIdsRef = useRef<Set<string>>(new Set());
  const prevTitleRef = useRef<string | null>(null);
  const trackedApprovalsRef = useRef<Map<string, { public_key: string; name: string }>>(new Map());
  const list = st.incoming;
  const i = Math.min(index, Math.max(0, list.length - 1));
  const current = list[i];
  const left = useSecondsLeft(current?.expires_at);
  const activePin = current ? pins[current.id] : undefined;
  const lostPin = current ? !!lostPins[current.id] : false;
  const legacyQr =
    !!current &&
    (current.supports_pin6 === false || (!!current.challenge_nonce && current.challenge_mode === "qr"));
  // 「稍后」只收起已看过的请求；新请求到达时重新展开
  const expanded = !open && list.some((r) => !snoozed.has(r.id));
  const waiting = st.phase === "waiting" && !isControlOnly() && !/^#\/account(?:\/|$)/.test(location.hash);

  // 新请求到达时自动切到最新到达的未延后请求；后台标签页 / 最小化窗口时发出系统通知
  useEffect(() => {
    const prev = prevIdsRef.current;
    const newlyArrived = list.filter((r) => !prev.has(r.id));
    if (newlyArrived.length > 0 && prev.size > 0) {
      const idx = list.findIndex((r) => r.id === newlyArrived[0].id);
      if (idx >= 0) setIndex(idx);
    }
    if (
      newlyArrived.length > 0 &&
      typeof document !== "undefined" &&
      document.hidden &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    ) {
      const newest = newlyArrived[0];
      try {
        const note = new Notification("新设备请求登录", {
          body: `${newest.name}（${platformText(newest.platform)}）请求登录账号`,
          tag: `pca-enroll-${newest.id}`,
        });
        note.onclick = () => {
          window.focus();
          note.close();
        };
      } catch {
        /* ignore notification errors in restricted contexts */
      }
    }
    prevIdsRef.current = new Set(list.map((r) => r.id));
  }, [list]);

  // 有待批准新设备时在标签页标题显示数量提示，处理完毕后还原原标题
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (list.length > 0) {
      if (prevTitleRef.current === null) prevTitleRef.current = document.title;
      document.title = `(${list.length}) 新设备请求登录 · ${prevTitleRef.current}`;
    } else if (prevTitleRef.current !== null) {
      document.title = prevTitleRef.current;
      prevTitleRef.current = null;
    }
    return () => {
      if (prevTitleRef.current !== null) {
        document.title = prevTitleRef.current;
        prevTitleRef.current = null;
      }
    };
  }, [list.length]);

  // 切换请求时清空旧错误提示
  useEffect(() => {
    setError("");
  }, [current?.id]);

  // 新设备通过验证码入组后给出成功反馈并清理本地状态
  useEffect(() => {
    if (!trackedApprovalsRef.current.size) return;
    const members = st.members ?? [];
    const requests = st.requests ?? [];
    const joinedIds: string[] = [];
    for (const [id, info] of trackedApprovalsRef.current) {
      if (members.some((m) => m.public_key === info.public_key)) {
        rememberLabel(info.public_key, info.name);
        toast(`已批准 ${info.name}`, "ok");
        joinedIds.push(id);
      } else if (!requests.some((r) => r.id === id)) {
        joinedIds.push(id);
      }
    }
    if (!joinedIds.length) return;
    for (const id of joinedIds) trackedApprovalsRef.current.delete(id);
    setPins((prev) => {
      const next = { ...prev };
      for (const id of joinedIds) delete next[id];
      return next;
    });
  }, [st.members, st.requests]);

  // 已有本端发出的 pin6 challenge 时自动恢复验证码展示
  useEffect(() => {
    if (
      !current ||
      !current.challenge_nonce ||
      current.approver_public_key !== self ||
      current.challenge_mode !== "pin6" ||
      pins[current.id] ||
      lostPins[current.id]
    ) {
      return;
    }
    let live = true;
    const reqId = current.id;
    const pub = current.public_key;
    const name = current.name;
    void resumeEnrollPinChallenge(reqId)
      .then((res) => {
        if (!live) return;
        if (res) {
          trackedApprovalsRef.current.set(reqId, { public_key: pub, name });
          setPins((prev) => ({ ...prev, [reqId]: { pin: res.pin, scopes: res.scopes } }));
        } else {
          setLostPins((prev) => ({ ...prev, [reqId]: true }));
        }
      })
      .catch(() => live && setLostPins((prev) => ({ ...prev, [reqId]: true })));
    return () => {
      live = false;
    };
  }, [
    current?.id,
    current?.challenge_nonce,
    current?.approver_public_key,
    current?.challenge_mode,
    current?.public_key,
    current?.name,
    self,
    pins,
    lostPins,
  ]);

  const later = useCallback(() => {
    setLeaving(true);
    setTimeout(() => {
      setSnoozed(new Set(list.map((r) => r.id)));
      setLeaving(false);
    }, LEAVE_MS);
  }, [list]);
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const at = document.activeElement;
      if (at && at !== document.body && !card.current?.contains(at)) return;
      e.preventDefault();
      later();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [expanded, later]);

  const approve = async () => {
    if (!current || busy) return;
    if (legacyQr) {
      setOpen(current);
      return;
    }
    setBusy("approve");
    setError("");
    try {
      const scopes: CloudScope[] = scope === "operate" ? ["read", "operate"] : ["read"];
      const result = await issueEnrollPinChallenge(current.id, scopes);
      trackedApprovalsRef.current.set(current.id, { public_key: current.public_key, name: current.name });
      setPins((prev) => ({ ...prev, [current.id]: { pin: result.pin, scopes } }));
      if (typeof Notification !== "undefined" && Notification.permission === "default") {
        void Notification.requestPermission().catch(() => {});
      }
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy("");
    }
  };

  const deny = async () => {
    if (!current || busy) return;
    setBusy("deny");
    setError("");
    try {
      await denyEnrollRequest(current.id);
      trackedApprovalsRef.current.delete(current.id);
      setPins((prev) => {
        if (!prev[current.id]) return prev;
        const next = { ...prev };
        delete next[current.id];
        return next;
      });
      setLostPins((prev) => {
        if (!prev[current.id]) return prev;
        const next = { ...prev };
        delete next[current.id];
        return next;
      });
    } catch (e) {
      const msg = accountError(e);
      setError(msg);
      toast(msg, "error");
    } finally {
      setBusy("");
    }
  };

  const copyPin = (reqId: string, pin: string) => {
    void navigator.clipboard?.writeText(pin).then(
      () => {
        setCopiedId(reqId);
        setTimeout(() => setCopiedId((cur) => (cur === reqId ? null : cur)), 1500);
      },
      () => {},
    );
  };

  const nearbyPopup = <NearbyPairApprovalPopup offsetTop={Boolean(current && expanded)} />;
  if (!current && !waiting && !open) return nearbyPopup;
  const place = current ? placeText(current.location) : "";
  const title = lostPin ? "验证码已失效" : activePin ? "登录验证码" : "新设备请求登录";
  return (
    <>
      {nearbyPopup}
      {createPortal(
        current && expanded ? (
          <div
            ref={card}
            role="dialog"
            aria-modal="false"
            aria-labelledby="approval-pop-title"
            className={cx("corner-pop glass-pop w-[min(340px,calc(100vw-24px))] rounded-xl p-3", leaving ? "corner-pop-out" : "corner-pop-in")}
          >
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 shrink-0 text-primary" aria-hidden />
              <h2 id="approval-pop-title" className="min-w-0 flex-1 truncate text-[13px] font-semibold">{title}</h2>
              {list.length > 1 && (
                <div className="flex shrink-0 items-center text-2xs tabular-nums text-muted">
                  <button type="button" className="icon-btn h-6 w-6" aria-label="上一台" disabled={i === 0} onClick={() => setIndex(i - 1)}><ChevronLeft className="h-3.5 w-3.5" /></button>
                  <span aria-label={`第 ${i + 1} 台，共 ${list.length} 台`}>{i + 1} / {list.length}</span>
                  <button type="button" className="icon-btn h-6 w-6" aria-label="下一台" disabled={i === list.length - 1} onClick={() => setIndex(i + 1)}><ChevronRight className="h-3.5 w-3.5" /></button>
                </div>
              )}
            </div>
            <div className="mt-2.5 flex items-center gap-3 [&>svg]:h-5 [&>svg]:w-5 [&>svg]:shrink-0 [&>svg]:text-muted">
              {requestIcon(current)}
              <div className="min-w-0">
                <p className="truncate text-[13px] font-medium">{current.name}</p>
                <p className="truncate text-2xs text-muted">
                  {[platformText(current.platform), place && place + "附近", `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} 后失效`].filter(Boolean).join(" · ")}
                </p>
              </div>
            </div>
            {lostPin ? (
              <>
                <p className="mt-2.5 text-2xs text-muted">页面刷新后原验证码已失效，请拒绝后让新设备重新发起。</p>
                <div className="mt-3 flex justify-end gap-1.5">
                  <button type="button" className="btn-ghost" onClick={later}>稍后</button>
                  <button type="button" className="btn-primary" disabled={!!busy} onClick={() => void deny()}>
                    {busy === "deny" ? <Spinner /> : "拒绝并重来"}
                  </button>
                </div>
              </>
            ) : activePin ? (
              <>
                <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg bg-sunken px-3 py-2">
                  <p className="select-all font-mono text-2xl font-semibold tracking-[0.22em] tabular-nums">
                    {activePin.pin.slice(0, 3)} {activePin.pin.slice(3)}
                  </p>
                  <button
                    type="button"
                    className="btn-ghost h-7 px-2 text-2xs"
                    aria-label="复制验证码"
                    onClick={() => copyPin(current.id, activePin.pin)}
                  >
                    {copiedId === current.id ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedId === current.id ? "已复制" : "复制"}
                  </button>
                </div>
                <p className="mt-1.5 text-2xs text-muted">仅在本人新设备输入，勿告知他人</p>
                <p role="status" className="mt-2 flex items-center gap-1.5 text-2xs text-muted">
                  {left ? (
                    <>
                      <Spinner className="h-3 w-3" />
                      等待新设备输入验证码
                    </>
                  ) : (
                    "验证码已过期"
                  )}
                </p>
                {isMock() && (
                  <button
                    type="button"
                    className="btn-ghost mt-1.5 h-7 px-2 text-2xs"
                    onClick={() =>
                      window.dispatchEvent(
                        new CustomEvent("demo.enroll.input", { detail: { id: current.id, pin: activePin.pin } }),
                      )
                    }
                  >
                    模拟新设备输入
                  </button>
                )}
                <div className="mt-3 flex justify-end gap-1.5">
                  <button type="button" className="btn-ghost" onClick={later}>稍后</button>
                  <button type="button" className="btn-ghost" disabled={!!busy} onClick={() => void deny()}>
                    {busy === "deny" ? <Spinner /> : "拒绝"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="seg mt-2.5 flex w-full" role="group" aria-label="权限">
                  {(["operate", "read"] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      aria-pressed={scope === s}
                      className={cx("seg-item flex-1 justify-center whitespace-nowrap", scope === s && "seg-on")}
                      onClick={() => setScope(s)}
                    >
                      {s === "operate" ? "可操作" : "只读"}
                    </button>
                  ))}
                </div>
                <div className="mt-3 flex justify-end gap-1.5">
                  <button type="button" className="btn-ghost" onClick={later}>稍后</button>
                  <button type="button" className="btn-ghost" disabled={!!busy} onClick={() => void deny()}>
                    {busy === "deny" ? <Spinner /> : "拒绝"}
                  </button>
                  <button type="button" className="btn-primary" disabled={!left || !!busy} onClick={() => void approve()}>
                    {busy === "approve" ? <Spinner /> : "批准"}
                  </button>
                </div>
              </>
            )}
            {error && (
              <p role="alert" className="mt-2 text-2xs text-danger">
                {error}
              </p>
            )}
          </div>
        ) : current && !open ? (
          <button type="button" className="corner-pop corner-pop-in glass-pop flex items-center gap-1.5 rounded-full px-3 py-1.5 text-2xs font-medium" onClick={() => setSnoozed(new Set())}>
            <ShieldCheck className="h-3.5 w-3.5 text-primary" aria-hidden />
            {list.length} 台设备待批准
          </button>
        ) : !current && waiting ? (
          <div role="status" className="corner-pop corner-pop-in glass-pop flex items-center gap-1.5 rounded-full px-3 py-1.5 text-2xs font-medium">
            <ShieldCheck className="h-3.5 w-3.5 text-warn" aria-hidden />
            本机等待加入信任组
            <a className="ml-1 text-primary underline-offset-2 hover:underline" href={href("account")}>查看进度</a>
          </div>
        ) : null,
        document.body,
      )}
      {current && !open && (
        <span role="status" className="sr-only">{`${list.length} 台设备请求登录`}</span>
      )}
      <ApprovalModal request={open} onClose={() => setOpen(null)} />
    </>
  );
}

// ---------------------------------------------------------------- 附近设备免密连接弹窗审批（AirDrop / 微信确认风格）

interface PendingNearbyItem {
  conn: DeviceConn;
  req: NearbyPairRequest;
}

function nearbyIcon(plat: string) {
  const p = plat.toLowerCase();
  if (p === "mac") return <Laptop />;
  if (p === "linux") return <Server />;
  if (p === "ios" || p === "android") return <Smartphone />;
  return <Monitor />;
}

/** 监听在线可操作服务端的 `pair_request` SSE 事件，在宿主机界面右上角自动弹出免密确认卡 */
function NearbyPairApprovalPopup({ offsetTop }: { offsetTop: boolean }) {
  const conns = useConnections();
  const targets = conns.filter((c) => c.enabled && !c.isRemoteOnly && c.status.phase === "online" && c.scopes.includes("operate"));
  const sig = targets.map((c) => `${c.key}:${c.generation}`).join("|");
  const targetsRef = useRef(targets);
  targetsRef.current = targets;

  const [byConn, setByConn] = useState<Record<string, NearbyPairRequest[]>>({});
  const [index, setIndex] = useState(0);
  const [scope, setScope] = useState<"operate" | "read">("operate");
  const [persistent, setPersistent] = useState(false);
  const [busy, setBusy] = useState<"" | "approve" | "deny">("");
  const [error, setError] = useState("");
  const notifiedRef = useRef(new Set<string>());

  useEffect(() => {
    let stopped = false;
    const activeTargets = targetsRef.current;
    const activeKeys = new Set(activeTargets.map((c) => c.key));
    setByConn((prev) => {
      const next: Record<string, NearbyPairRequest[]> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (activeKeys.has(k)) next[k] = v;
      }
      return next;
    });

    const loadOne = async (c: DeviceConn) => {
      try {
        const res = await c.client.pairRequests();
        if (stopped) return;
        const rows = res.requests ?? [];
        setByConn((prev) => ({ ...prev, [c.key]: rows }));
        for (const r of rows) {
          const nid = `${c.key}:${r.id}`;
          if (!notifiedRef.current.has(nid)) {
            notifiedRef.current.add(nid);
            if (!platform().isForeground()) {
              platform().notify?.({
                title: "附近设备请求连接",
                body: `${r.client_label} 请求连接本机（核对码 ${r.verify_code}）`,
              });
            }
          }
        }
      } catch {
        // 旧版后端未实现 /api/env/pair-requests 或瞬时断网时静默忽略
      }
    };

    const offs: (() => void)[] = [];
    for (const c of activeTargets) {
      void loadOne(c);
      offs.push(
        c.events.onEvent((e) => {
          if (e.type === "pair_request") void loadOne(c);
        }),
        c.events.onReconnect(() => void loadOne(c)),
      );
    }
    return () => {
      stopped = true;
      offs.forEach((off) => off());
    };
  }, [sig]);

  const items: PendingNearbyItem[] = [];
  for (const c of targets) {
    for (const req of byConn[c.key] ?? []) {
      items.push({ conn: c, req });
    }
  }
  const safeIndex = items.length ? Math.min(index, items.length - 1) : 0;
  const active = items[safeIndex] ?? null;
  const left = useSecondsLeft(active?.req.expires_at);

  useEffect(() => {
    if (!active) return;
    setScope(active.req.scopes.includes("operate") ? "operate" : "read");
    setPersistent(active.req.persistent);
    setError("");
  }, [active?.conn.key, active?.req.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // 倒计时归零时自动移出已过期请求
  useEffect(() => {
    if (!active || left > 0) return;
    const { conn, req } = active;
    setByConn((prev) => ({
      ...prev,
      [conn.key]: (prev[conn.key] ?? []).filter((r) => r.id !== req.id),
    }));
  }, [active, left]);

  if (!active || left <= 0 || typeof document === "undefined") return null;

  const { conn, req } = active;
  const decide = async (action: "approve" | "deny") => {
    if (busy) return;
    setBusy(action);
    setError("");
    try {
      await conn.client.decidePairRequest(req.id, {
        action,
        ...(action === "approve" ? { scopes: scope === "operate" ? ["read", "operate"] : ["read"], persistent } : {}),
      });
      setByConn((prev) => ({
        ...prev,
        [conn.key]: (prev[conn.key] ?? []).filter((r) => r.id !== req.id),
      }));
      toast(
        action === "approve"
          ? `已允许 ${req.client_label} 连接${persistent ? "" : "（24 小时临时权限）"}`
          : `已拒绝 ${req.client_label} 的连接请求`,
        "ok",
      );
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy("");
    }
  };

  const subtitle = [
    req.platform && req.platform !== "unknown" ? platformText(req.platform) : "",
    req.source_ip && req.source_ip !== "unknown" ? `来自 ${req.source_ip}` : "",
    `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} 后失效`,
  ]
    .filter(Boolean)
    .join(" · ");

  return createPortal(
    <div
      role="dialog"
      aria-modal="false"
      aria-labelledby="nearby-pair-pop-title"
      style={offsetTop ? { top: "252px" } : undefined}
      className="corner-pop corner-pop-in glass-pop w-[min(340px,calc(100vw-24px))] rounded-xl p-3.5"
    >
      <div className="flex items-center gap-2">
        <Wifi className="h-4 w-4 shrink-0 text-primary" aria-hidden />
        <h2 id="nearby-pair-pop-title" className="min-w-0 flex-1 truncate text-[13px] font-semibold">
          附近设备请求连接
        </h2>
        {items.length > 1 && (
          <div className="flex shrink-0 items-center text-2xs tabular-nums text-muted">
            <button type="button" className="icon-btn h-6 w-6" aria-label="上一台" disabled={safeIndex === 0} onClick={() => setIndex(safeIndex - 1)}>
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <span>{safeIndex + 1} / {items.length}</span>
            <button type="button" className="icon-btn h-6 w-6" aria-label="下一台" disabled={safeIndex === items.length - 1} onClick={() => setIndex(safeIndex + 1)}>
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      <div className="mt-2.5 flex items-center gap-3 [&>svg]:h-5 [&>svg]:w-5 [&>svg]:shrink-0 [&>svg]:text-muted">
        {nearbyIcon(req.platform)}
        <div className="min-w-0">
          <p className="truncate text-[13px] font-medium text-fg">
            {req.client_label}
            {!conn.isLocal && <span className="ml-1.5 text-2xs font-normal text-muted">→ {conn.name}</span>}
          </p>
          <p className="truncate text-2xs text-muted">{subtitle}</p>
        </div>
      </div>

      <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg bg-sunken px-3 py-2">
        <span className="text-2xs text-muted">核对码（与对方屏幕一致）</span>
        <span className="font-mono text-lg font-semibold tracking-[0.22em] tabular-nums text-fg">{req.verify_code}</span>
      </div>

      <div className="seg mt-2.5 flex w-full" role="group" aria-label="授予权限">
        {(["operate", "read"] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={scope === s}
            className={cx("seg-item flex-1 justify-center whitespace-nowrap", scope === s && "seg-on")}
            onClick={() => setScope(s)}
          >
            {s === "operate" ? "可操作" : "只读"}
          </button>
        ))}
      </div>

      <label className="check-row mt-2.5 text-2xs text-muted">
        <input type="checkbox" checked={persistent} onChange={(e) => setPersistent(e.target.checked)} />
        长期信任此设备（不勾选则 24 小时后自动失效）
      </label>

      {error && (
        <p role="alert" className="mt-2 text-2xs text-danger">
          {error}
        </p>
      )}

      <div className="mt-3 flex justify-end gap-1.5">
        <button type="button" className="btn-ghost h-8 px-3 text-xs" disabled={!!busy} onClick={() => void decide("deny")}>
          {busy === "deny" ? <Spinner /> : "拒绝"}
        </button>
        <button type="button" className="btn-primary h-8 px-3.5 text-xs" disabled={!!busy} onClick={() => void decide("approve")}>
          {busy === "approve" ? <Spinner /> : "允许连接"}
        </button>
      </div>
    </div>,
    document.body,
  );
}
