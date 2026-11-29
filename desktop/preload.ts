// 预加载脚本（sandbox）：只通过 contextBridge 暴露最小 API，前端用 window.pcaDesktop 检测桌面端。
// 接口与 web/src/platform/desktop.ts 的 PcaDesktop 保持一致。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

export type DesktopRole = "agent" | "remote";
export type CloseBehavior = "ask" | "minimize" | "quit";

export interface DesktopHostState {
  managed: boolean;
  role: DesktopRole | null;
  activeRole: DesktopRole;
  closeBehavior: CloseBehavior;
  hostStatus: "starting" | "ready" | "switching" | "error" | "external";
  apiBase: string;
  port: number;
  error?: string | null;
}

const arg = (name: string) => {
  const p = `--${name}=`;
  return process.argv.find((a) => a.startsWith(p))?.slice(p.length) ?? "";
};

contextBridge.exposeInMainWorld("pcaDesktop", {
  defaultApiBase: arg("pca-api-base"),
  appVersion: arg("pca-app-version"),
  localToken: arg("pca-local-token") || undefined,
  managedHost: arg("pca-managed-host") === "1",
  notify: (title: string, body: string, contactId?: string, device?: string) =>
    ipcRenderer.send("pca:notify", {
      title: String(title),
      body: String(body),
      contactId: contactId ? String(contactId) : undefined,
      device: device ? String(device) : undefined,
    }),
  setBadge: (count: number) => ipcRenderer.send("pca:badge", Math.max(0, Math.floor(Number(count) || 0))),
  download: (url: string, filename?: string) =>
    ipcRenderer.send("pca:download", { url: String(url), filename: filename ? String(filename) : undefined }),
  onOpenConversation: (cb: (target: string | { device: string; id: string }) => void) => {
    const h = (_e: IpcRendererEvent, p: unknown) => {
      if (typeof p === "string") cb(p);
      else if (
        p &&
        typeof p === "object" &&
        typeof (p as { id?: unknown }).id === "string" &&
        typeof (p as { device?: unknown }).device === "string"
      ) {
        cb({ device: (p as { device: string }).device, id: (p as { id: string }).id });
      }
    };
    ipcRenderer.on("pca:open", h);
    return () => void ipcRenderer.removeListener("pca:open", h);
  },
  getDesktopState: () => ipcRenderer.invoke("pca:desktop-state") as Promise<DesktopHostState>,
  setRole: (role: DesktopRole) => ipcRenderer.invoke("pca:set-role", role) as Promise<DesktopHostState>,
  setCloseBehavior: (behavior: CloseBehavior) =>
    ipcRenderer.invoke("pca:set-close-behavior", behavior) as Promise<DesktopHostState>,
  respondClosePrompt: (action: "minimize" | "quit" | "cancel", remember: boolean) =>
    ipcRenderer.send("pca:close-prompt-reply", { action, remember: Boolean(remember) }),
  ackClosePrompt: () => ipcRenderer.send("pca:close-prompt-shown"),
  ackQuitGuard: (hasUnsaved: boolean) => ipcRenderer.send("pca:quit-guard-shown", { hasUnsaved: Boolean(hasUnsaved) }),
  replyQuitGuard: (proceed: boolean) => ipcRenderer.send("pca:quit-guard-reply", { proceed: Boolean(proceed) }),
  adoptLegacyData: () => ipcRenderer.invoke("pca:adopt-legacy-data") as Promise<{ ok: boolean; path?: string; error?: string }>,
  onDesktopState: (cb: (state: DesktopHostState) => void) => {
    const h = (_e: IpcRendererEvent, state: DesktopHostState) => cb(state);
    ipcRenderer.on("pca:desktop-state", h);
    return () => void ipcRenderer.removeListener("pca:desktop-state", h);
  },
  onClosePrompt: (cb: () => void) => {
    const h = () => cb();
    ipcRenderer.on("pca:close-prompt", h);
    return () => void ipcRenderer.removeListener("pca:close-prompt", h);
  },
  onQuitGuard: (cb: () => void) => {
    const h = () => cb();
    ipcRenderer.on("pca:quit-guard", h);
    return () => void ipcRenderer.removeListener("pca:quit-guard", h);
  },
});
