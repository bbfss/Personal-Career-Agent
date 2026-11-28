// 新设备入组审批：顶部提示条 + 审批弹窗（优先摄像头扫码，无摄像头时输入 8 位确认码或粘贴二维码内容）。
import { Monitor, ScanLine, ShieldCheck, Smartphone, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  approveEnrollRequest, denyEnrollRequest, isControlOnly, isMock, issueEnrollChallenge, platform,
} from "../core";
import type { CloudScope, EnrollRequest } from "../core/cp-types";
import { cx, href, Modal, Spinner, toast } from "../ui";
import { accountError, useEnrollState } from "./EnrollWait";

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

// ---------------------------------------------------------------- 扫码

interface Detector { detect(source: HTMLVideoElement): Promise<{ rawValue?: string }[]> }
type DetectorCtor = new (opts: { formats: string[] }) => Detector;
const detectorCtor = () => (typeof window === "undefined" ? undefined : (window as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector);
export const canScanQr = () => !!detectorCtor() && typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
const ENROLL_PREFIX = "pca-enroll:v1:";

function QrScanner({ onResult, onError }: { onResult: (uri: string) => void; onError: (msg: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const done = useRef({ onResult, onError });
  done.current = { onResult, onError };
  useEffect(() => {
    let stream: MediaStream | undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
        if (stopped || !video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        const Ctor = detectorCtor()!;
        const detector = new Ctor({ formats: ["qr_code"] });
        const tick = async () => {
          if (stopped || !video.current) return;
          try {
            const hit = (await detector.detect(video.current)).find((c) => c.rawValue?.startsWith(ENROLL_PREFIX));
            if (hit?.rawValue) return done.current.onResult(hit.rawValue);
          } catch {
            /* 当前帧未就绪 */
          }
          timer = setTimeout(() => void tick(), 250);
        };
        void tick();
      } catch (e) {
        if (!stopped) done.current.onError((e as Error)?.name === "NotAllowedError" ? "没有摄像头权限，请输入确认码" : "无法打开摄像头，请输入确认码");
      }
    })();
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);
  return (
    <div className="relative overflow-hidden rounded-lg bg-black">
      <video ref={video} muted playsInline aria-label="摄像头预览" className="aspect-square w-full object-cover" />
      <div aria-hidden className="pointer-events-none absolute inset-[18%] rounded-lg border-2 border-white/80" />
    </div>
  );
}

// ---------------------------------------------------------------- 审批弹窗

const formatCode = (raw: string) => {
  const s = raw.trim();
  if (s.toLowerCase().startsWith("pca-enroll:")) return s;
  const c = s.toUpperCase().replace(/[^0-9A-HJKMNP-TV-Z]/g, "").slice(0, 8);
  return c.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
};
const PLATFORM_TEXT: Record<string, string> = { mac: "Mac", windows: "Windows", linux: "Linux", ios: "iPhone", android: "Android", web: "网页" };
const platformText = (p: string) => PLATFORM_TEXT[p] ?? p;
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
  const [expected, setExpected] = useState<{ qrUri: string; code: string } | null>(null);
  const [code, setCode] = useState("");
  const [scope, setScope] = useState<"operate" | "read">("operate");
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = request?.id;
  const left = useSecondsLeft(request?.expires_at);
  const scan = canScanQr();
  useEffect(() => {
    setExpected(null);
    setCode("");
    setError("");
    setScanning(false);
    if (!id) return;
    let live = true;
    issueEnrollChallenge(id).then((r) => live && setExpected({ qrUri: r.qrUri, code: r.code }), (e) => live && setError(accountError(e)));
    return () => { live = false; };
  }, [id]);
  if (!request) return null;
  const scopes: CloudScope[] = scope === "operate" ? ["read", "operate"] : ["read"];
  const approve = async (proof: { qrUri?: string; code?: string }) => {
    setBusy(true);
    setError("");
    // 先记下名称：批准后目录立即刷新，成员列表要能显示它
    rememberLabel(request.public_key, request.name);
    try {
      await approveEnrollRequest(request.id, { ...proof, scopes });
      toast(`已批准 ${request.name}`, "ok");
      onClose();
    } catch (e) {
      setScanning(false);
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };
  const deny = async () => {
    setBusy(true);
    try {
      await denyEnrollRequest(request.id);
      toast(`已拒绝 ${request.name}`);
      onClose();
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };
  const submitCode = () => {
    const v = code.trim();
    if (v.toLowerCase().startsWith("pca-enroll:")) return void approve({ qrUri: v });
    if (v.replace("-", "").length !== 8) return setError("确认码为 8 位");
    void approve({ code: v });
  };
  const expired = left === 0;
  return (
    <Modal open onClose={onClose} title="批准新设备" width={420}>
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-3 rounded-lg border border-line/60 bg-sunken px-3 py-2.5">
          <span className="text-muted [&>svg]:h-5 [&>svg]:w-5">{requestIcon(request)}</span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-fg">{request.name}</p>
            <p className="truncate text-2xs text-muted">
              {platformText(request.platform)} · 指纹 {request.endpoint_fp.slice(0, 8)} · {expired ? "已过期" : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} 后失效`}
            </p>
          </div>
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-2xs font-medium text-fg" id="approval-scope">权限</span>
          <div className="seg" role="group" aria-labelledby="approval-scope">
            {(["operate", "read"] as const).map((s) => (
              <button key={s} type="button" className={cx("seg-item", scope === s && "seg-on")} aria-pressed={scope === s} onClick={() => setScope(s)}>
                {s === "operate" ? "可操作" : "只读"}
              </button>
            ))}
          </div>
        </div>
        {scan && (scanning ? (
          <div className="flex flex-col gap-2">
            <QrScanner onResult={(uri) => void approve({ qrUri: uri })} onError={(msg) => { setScanning(false); setError(msg); }} />
            <button type="button" className="btn-ghost self-center" onClick={() => setScanning(false)}><X className="h-4 w-4" />停止扫码</button>
          </div>
        ) : (
          <button type="button" className="btn-primary h-10 w-full" disabled={!expected || busy || expired} onClick={() => { setError(""); setScanning(true); }}>
            <ScanLine className="h-4 w-4" />扫码批准
          </button>
        ))}
        {scan && <div className="flex items-center gap-3 text-2xs text-faint"><span className="h-px flex-1 bg-line" />或输入确认码<span className="h-px flex-1 bg-line" /></div>}
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); submitCode(); }}>
          <label className="flex flex-col gap-1.5">
            <span className="text-2xs font-medium text-fg">新设备上显示的确认码</span>
            <input className="input text-center font-mono text-lg uppercase tracking-[0.2em]" value={code} placeholder="XXXX-XXXX"
              onChange={(e) => setCode(formatCode(e.target.value))} spellCheck={false} autoCapitalize="characters" autoComplete="off"
              {...(scan ? {} : { "data-autofocus": true })} />
          </label>
          {!expected && !error && <p className="flex items-center gap-1.5 text-2xs text-muted"><Spinner className="h-3 w-3" />正在通知新设备显示确认码</p>}
          {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
          {isMock() && expected && (
            <p className="flex items-center gap-1 text-2xs text-faint">
              演示 · 新设备显示 <span className="font-mono">{expected.code}</span>
              <button type="button" className="text-action" onClick={() => void approve({ qrUri: expected.qrUri })}>模拟扫码</button>
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost text-danger" disabled={busy} onClick={() => void deny()}>拒绝</button>
            <button type="submit" className={scan ? "btn-outline" : "btn-primary"} disabled={busy || !expected || expired}>{busy ? <Spinner /> : "批准"}</button>
          </div>
        </form>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- 顶部提示条

export default function ApprovalBanner() {
  const st = useEnrollState();
  const [open, setOpen] = useState<EnrollRequest | null>(null);
  const first = st.incoming[0];
  // 弹窗打开期间请求可能被别的设备处理掉：以最新列表为准
  const current = open && st.requests.find((r) => r.id === open.id && r.status === "pending") ? open : null;
  const waiting = st.phase === "waiting" && !isControlOnly() && !/^#\/account(?:\/|$)/.test(location.hash);
  if (!first && !waiting && !current) return null;
  return (
    <>
      {first ? (
        <div role="status" className="flex min-h-9 shrink-0 items-center justify-center gap-2 bg-primary-soft px-3 py-1.5 text-2xs font-medium text-fg">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
          <span className="truncate">{st.incoming.length === 1 ? `「${first.name}」请求加入你的设备` : `${st.incoming.length} 台设备请求加入`}</span>
          <button type="button" className="shrink-0 underline underline-offset-2" onClick={() => setOpen(first)}>{st.incoming.length === 1 ? "批准" : "查看"}</button>
        </div>
      ) : waiting ? (
        <div role="status" className="flex min-h-9 shrink-0 items-center justify-center gap-2 bg-warn-soft px-3 py-1.5 text-2xs font-medium text-warn">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="truncate">本机等待加入信任组</span>
          <a className="shrink-0 underline underline-offset-2" href={href("account")}>查看确认码</a>
        </div>
      ) : null}
      <ApprovalModal request={current} onClose={() => setOpen(null)} />
    </>
  );
}
