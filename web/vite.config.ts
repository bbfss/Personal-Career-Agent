import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "./", // 相对路径：同源托管、file:// 与 Tauri 自定义协议都能加载
  server: {
    // 开发进度页直接引用仓库根目录的产品截图
    fs: { allow: [".", "../docs/screenshots"] },
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
        // SSE：不缓冲、不压缩
        configure: (proxy) => {
          proxy.on("proxyRes", (res) => {
            if (String(res.headers["content-type"] || "").includes("text/event-stream")) {
              res.headers["cache-control"] = "no-cache";
              res.headers["x-accel-buffering"] = "no";
            }
          });
        },
      },
    },
  },
  build: {
    outDir: "dist",
    target: ["es2021", "chrome109", "edge109", "firefox110", "safari15.4"],
    cssTarget: ["chrome109", "safari15.4"],
    chunkSizeWarningLimit: 600,
  },
});
