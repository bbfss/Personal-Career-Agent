import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { installPlatform } from "./platform";
import { initTheme } from "./theme";
import { apiBase, consumePairingHash, refreshMedia } from "./core";

async function boot() {
  try { sessionStorage.removeItem("device-switching"); } catch { /* 存储不可用 */ }
  // 先注入平台适配，core 里的存储、SSE、剪贴板都经由它
  installPlatform();
  initTheme();
  // 演示模式：仅 dev 构建里可用，生产包不含 mock 数据
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("mock")) {
    const { enableMock } = await import("./mock");
    enableMock();
  }
  // 打开别的设备给的配对链接（#pair=…）：用配对码换取本页的访问凭据，再把配对码从地址栏和历史里抹掉
  if (/[#&]pair=/.test(location.hash)) {
    const hash = location.hash;
    history.replaceState(null, "", location.pathname + location.search);
    try {
      await consumePairingHash(hash, location.origin, `${navigator.platform || "浏览器"} · 浏览器`);
    } catch {
      alert("配对链接无效或已过期，请在对方设备重新生成。");
    }
  }
  // 远端设备：先取媒体票据，图片和附件链接才能带上凭据；每 50 分钟续一次
  await refreshMedia(apiBase());
  setInterval(() => void refreshMedia(apiBase()), 50 * 60_000);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
boot();
