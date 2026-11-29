import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/** 固定公开的脚本：首屏主题与媒体 Service Worker（位于 public/） */
const ALWAYS_PUBLIC = ["/theme-boot.js", "/pca-media-sw.js"];

/** 解析 CSS 中相对 url(...) 引用到产物根目录下的路径（以 / 开头） */
function resolveFrom(fromFile: string, ref: string): string {
  const parts = fromFile.split("/").slice(0, -1);
  for (const seg of ref.split(/[?#]/)[0].split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/").replace(/^\/*/, "/");
}

/**
 * 生成 public-manifest.json：登录前允许匿名下载的静态资源清单，供 Cloudflare Worker 放行。
 * 只从入口块出发，递归静态 imports（不含 dynamicImports），收集入口 CSS、静态资源及 CSS 中 url(...) 引用的字体；
 * 工作台、各页面等懒加载块与截图都不在清单里，需有效会话才能下载。
 */
function publicManifest(): Plugin {
  return {
    name: "pca-public-manifest",
    apply: "build",
    generateBundle(_options, bundle) {
      const files = new Set<string>(ALWAYS_PUBLIC);
      const seen = new Set<string>();
      const visit = (fileName: string) => {
        if (seen.has(fileName)) return;
        seen.add(fileName);
        const chunk = bundle[fileName];
        if (!chunk || chunk.type !== "chunk") return;
        files.add("/" + chunk.fileName);
        chunk.viteMetadata?.importedCss.forEach((css) => files.add("/" + css));
        chunk.viteMetadata?.importedAssets.forEach((asset) => files.add("/" + asset));
        chunk.imports.forEach(visit);
      };
      for (const output of Object.values(bundle)) if (output.type === "chunk" && output.isEntry) visit(output.fileName);
      for (const file of [...files]) {
        if (!file.endsWith(".css")) continue;
        const asset = bundle[file.slice(1)];
        if (!asset || asset.type !== "asset") continue;
        const css = typeof asset.source === "string" ? asset.source : new TextDecoder().decode(asset.source);
        for (const match of css.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/g)) {
          const ref = match[2].trim();
          if (/^(?:data:|[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) continue;
          const resolved = ref.startsWith("/") ? ref.split(/[?#]/)[0] : resolveFrom(file, ref);
          if (bundle[resolved.slice(1)]) files.add(resolved);
        }
      }
      this.emitFile({
        type: "asset",
        fileName: "public-manifest.json",
        source: JSON.stringify({ version: 1, public: [...files].sort() }, null, 2) + "\n",
      });
    },
  };
}

/**
 * 托管构建剔除开发进度页：代码里的懒加载分支虽在编译期被摇树，但 Progress.tsx 的截图 glob 在加载阶段就会产出资源，
 * 因此在解析阶段把它换成空模块；万一仍有模块引用 docs/screenshots，直接让构建失败。
 */
const HOSTED_STUB = "\0pca-hosted-stub";
function hostedStrip(): Plugin {
  return {
    name: "pca-hosted-strip",
    apply: "build",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!/(?:^|\/)Progress(?:\.tsx)?$/.test(source)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved && /\/src\/pages\/Progress\.tsx$/.test(resolved.id) ? HOSTED_STUB : null;
    },
    load(id) {
      if (id === HOSTED_STUB) return "export {};";
      if (id.includes("/docs/screenshots/")) this.error(`托管构建不得包含开发截图：${id}`);
      return null;
    },
  };
}

export default defineConfig(({ mode }) => {
  // VITE_PCA_HOSTED=1：云端托管构建，输出到 dist-hosted；默认构建供本地桌面端使用
  const hosted = loadEnv(mode, ".", "VITE_").VITE_PCA_HOSTED === "1";
  return {
    plugins: [...(hosted ? [hostedStrip()] : []), react(), publicManifest()],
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
      outDir: hosted ? "dist-hosted" : "dist",
      target: ["es2021", "chrome109", "edge109", "firefox110", "safari15.4"],
      cssTarget: ["chrome109", "safari15.4"],
      chunkSizeWarningLimit: 600,
    },
  };
});
