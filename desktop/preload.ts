// 预加载脚本（sandbox）：只通过 contextBridge 暴露最小 API，前端用 window.pcaDesktop 检测桌面端。
// 接口与 web/src/platform/desktop.ts 的 PcaDesktop 保持一致。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

const arg = (name: string) => {
  const p = `--${name}=`;
  return process.argv.find((a) => a.startsWith(p))?.slice(p.length) ?? "";
};

contextBridge.exposeInMainWorld("pcaDesktop", {
  defaultApiBase: arg("pca-api-base"),
  notify: (title: string, body: string, contactId?: string, device?: string) =>
    ipcRenderer.send("pca:notify", {
      title: String(title),
      body: String(body),
      contactId: contactId ? String(contactId) : undefined,
      device: device ? String(device) : undefined,
    }),
  setBadge: (count: number) => ipcRenderer.send("pca:badge", Math.max(0, Math.floor(Number(count) || 0))),
  download: (url: string, filename?: string) => ipcRenderer.send("pca:download", { url: String(url), filename: filename ? String(filename) : undefined }),
  onOpenConversation: (cb: (target: string | { device: string; id: string }) => void) => {
    const h = (_e: IpcRendererEvent, p: string | { device: string; id: string }) =>
      cb(typeof p === "string" ? p : { device: String(p.device), id: String(p.id) });
    ipcRenderer.on("pca:open", h);
    return () => void ipcRenderer.removeListener("pca:open", h);
  },
});
