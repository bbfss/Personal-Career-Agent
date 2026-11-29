import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "./index.css";
import App from "./App";
import { installPlatform } from "./platform";
import { initTheme } from "./theme";
import { configureAccountRuntime, consumeLegacyActiveDevice, consumePairingHash } from "./core";

const CONTROL_ORIGIN = "https://careeragent.bbfss.net";

async function boot() {
  // 先注入平台适配，core 里的存储、SSE、剪贴板都经由它
  installPlatform();
  initTheme();
  const params = new URLSearchParams(location.search);
  // 云端网页（或 ?control_only=1）只做控制端：同源 Worker 不是本机后端，设备一律经账号目录与加密隧道连接
  const controlOnly = params.get("control_only") === "1" || location.origin === CONTROL_ORIGIN;
  // OAuth 回调带回的错误码 / VPS 设备码：暂存给账号页显示或预填一次，并从地址栏移除
  const authError = params.get("auth_error");
  const deviceUserCode = params.get("user_code");
  let urlDirty = false;
  if (authError) {
    try {
      sessionStorage.setItem("pca.auth_error", authError);
    } catch {
      /* 隐私模式 */
    }
    params.delete("auth_error");
    urlDirty = true;
  }
  if (deviceUserCode) {
    try {
      sessionStorage.setItem("pca.device_user_code", deviceUserCode.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 8));
    } catch {
      /* 隐私模式 */
    }
    params.delete("user_code");
    urlDirty = true;
  }
  if (urlDirty) {
    const rest = params.toString();
    const nextHash = deviceUserCode && !location.hash ? "#/account" : location.hash;
    history.replaceState(null, "", location.pathname + (rest ? "?" + rest : "") + nextHash);
  }
  // 演示模式：仅 dev 构建里可用，生产包不含 mock 数据
  if (import.meta.env.DEV && params.has("mock")) {
    const { enableMock } = await import("./mock");
    await enableMock();
  } else {
    configureAccountRuntime({ controlOnly: controlOnly || undefined });
  }
  if (controlOnly && "serviceWorker" in navigator) {
    // 远端设备的图片 / 音视频经隧道由 Service Worker 代理
    void navigator.serviceWorker.register("/pca-media-sw.js").catch(() => {});
  }
  // 打开别的设备给的配对链接（#pair=…）：用配对码换取本页的访问凭据，再把配对码从地址栏和历史里抹掉。
  // OAuth 回跳（code / state 参数）与云端控制端都不是配对链接，不处理
  const oauthReturn = params.has("code") || params.has("state") || /[#&?](?:code|state|access_token)=/.test(location.hash);
  if (!controlOnly && !oauthReturn && /^#\/?(?:[^#]*&)?pair=/.test(location.hash)) {
    const hash = location.hash;
    history.replaceState(null, "", location.pathname + location.search);
    try {
      await consumePairingHash(hash, location.origin, `${navigator.platform || "浏览器"} · 浏览器`);
    } catch {
      alert("配对链接无效或已过期，请在对方设备重新生成。");
    }
  }
  // 旧版「切换设备」记住的设备：一次性改写成带设备前缀的地址，之后不再读取
  const migrated = consumeLegacyActiveDevice(location.hash);
  if (migrated) history.replaceState(null, "", migrated);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
boot();
