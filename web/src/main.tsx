import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "./index.css";
import App from "./App";
import { installPlatform } from "./platform";
import { initTheme } from "./theme";

async function boot() {
  // 先注入平台适配，core 里的存储、SSE、剪贴板都经由它
  installPlatform();
  initTheme();
  // 演示模式：仅 dev 构建里可用，生产包不含 mock 数据
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("mock")) {
    const { enableMock } = await import("./mock");
    enableMock();
  }
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
boot();
