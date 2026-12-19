import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "./index.css";
// 入口只静态引入认证门；工作台（App）与开发进度页在认证通过后才懒加载
import Gate, { detectMode, type GateIntents } from "./Gate";
import { installPlatform, isDesktop } from "./platform";
import { initTheme } from "./theme";
import { addDevice, checkWebBuild, configureAccountRuntime, consumeLegacyActiveDevice, consumePairingHash, hasReplyDrafts, normalizeUserCode, platform } from "./core";
import { hasUnsaved } from "./ui";

/**
 * 网页更新后，旧页面引用的懒加载文件已不存在：确认服务器上是新构建后自动刷新一次。
 * 断网、登录失效或有未保存内容、未发送的回复时不刷新，由错误页的「刷新页面」处理；每个构建最多自动刷新一次，避免循环。
 */
const RELOADED_KEY = "pca.preload_reload";
function reloadOnStaleChunk() {
  window.addEventListener("vite:preloadError", async () => {
    const { buildId } = platform();
    if (!buildId || (await checkWebBuild(true)) !== "available" || hasUnsaved() || hasReplyDrafts()) return;
    try {
      if (sessionStorage.getItem(RELOADED_KEY) === buildId) return;
      sessionStorage.setItem(RELOADED_KEY, buildId);
    } catch {
      return; // 记不住刷新过，就不自动刷新
    }
    platform().reload?.();
  });
}

async function boot() {
  // 先注入平台适配，core 里的存储、SSE、剪贴板都经由它
  installPlatform();
  reloadOnStaleChunk();
  initTheme();
  const params = new URLSearchParams(location.search);
  // 云端网页（托管构建、云端域名或 ?control_only=1）只做控制端：同源 Worker 不是本机后端，设备一律经账号目录与加密隧道连接
  const mode = detectMode({
    hostedBuild: import.meta.env.VITE_PCA_HOSTED === "1",
    controlOnlyParam: params.get("control_only") === "1",
    origin: location.origin,
    protocol: location.protocol,
    hostname: location.hostname,
    desktop: isDesktop,
  });
  const intents: GateIntents = {};
  // OAuth 回调带回的错误码 / VPS 设备码：暂存为意图，并从地址栏移除
  const authError = params.get("auth_error");
  const deviceUserCode = params.get("user_code");
  let urlDirty = false;
  let hash = location.hash;
  if (authError) {
    intents.authError = authError;
    try {
      sessionStorage.setItem("pca.auth_error", authError);
    } catch {
      /* 隐私模式 */
    }
    params.delete("auth_error");
    urlDirty = true;
  }
  if (deviceUserCode) {
    intents.userCode = normalizeUserCode(deviceUserCode);
    try {
      sessionStorage.setItem("pca.device_user_code", intents.userCode);
    } catch {
      /* 隐私模式 */
    }
    params.delete("user_code");
    // 设备码链接附带的 #/account 只为兼容旧版，批准页由认证门直接显示
    if (/^#\/account\/?$/.test(hash)) hash = "";
    urlDirty = true;
  }
  if (urlDirty) {
    const rest = params.toString();
    history.replaceState(null, "", location.pathname + (rest ? "?" + rest : "") + hash);
  }
  // 演示模式：仅 dev 构建里可用，生产包不含 mock 数据
  if (import.meta.env.DEV && params.has("mock")) {
    const { enableMock } = await import("./mock");
    await enableMock();
  } else {
    configureAccountRuntime({ controlOnly: mode === "hosted" || undefined });
  }
  // 打开别的设备给的配对链接（#pair=…）：用配对码换取本页的访问凭据，再把配对码从地址栏和历史里抹掉。
  // OAuth 回跳（code / state 参数）不按配对链接处理；云端托管网页支持 ?pair_host=<https_url>#pair=<code> 直连配对
  const oauthReturn = params.has("code") || params.has("state") || /[#&?](?:code|state|access_token)=/.test(location.hash);
  const pairHost = params.get("pair_host")?.trim() || "";
  if (mode === "hosted" && pairHost && !oauthReturn && /^#\/?(?:[^#]*&)?pair=/.test(location.hash)) {
    const pairCode = new URLSearchParams(location.hash.replace(/^#\/?/, "")).get("pair") ?? "";
    params.delete("pair_host");
    const rest = params.toString();
    history.replaceState(null, "", location.pathname + (rest ? "?" + rest : ""));
    if (pairCode) {
      try {
        await addDevice(pairHost, pairCode.toUpperCase(), { label: `${navigator.platform || "浏览器"} · 浏览器` });
      } catch {
        intents.pairError = "配对码无效、已过期或目标地址不可达";
      }
    }
  } else if (mode !== "hosted" && !oauthReturn && /^#\/?(?:[^#]*&)?pair=/.test(location.hash)) {
    const pairHash = location.hash;
    history.replaceState(null, "", location.pathname + location.search);
    try {
      await consumePairingHash(pairHash, location.origin, `${navigator.platform || "浏览器"} · 浏览器`);
    } catch {
      intents.pairError = "配对码无效或已过期";
    }
  }
  // 旧版「切换设备」记住的设备：一次性改写成带设备前缀的地址，之后不再读取
  const migrated = consumeLegacyActiveDevice(location.hash);
  if (migrated) history.replaceState(null, "", migrated);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <Gate mode={mode} intents={intents} />
    </StrictMode>,
  );
}
boot();
