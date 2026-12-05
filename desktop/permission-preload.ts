// 置顶权限拖拽悬浮窗专用预加载脚本（sandbox）：仅暴露权限检测、跳转系统设置、拖拽应用包与重启所需最小 API。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { DesktopPermissionGuide, DesktopPermissionTarget } from "./preload";

contextBridge.exposeInMainWorld("pcaPermHelper", {
  getGuide: (refresh = false) =>
    ipcRenderer.invoke("pca:perm-guide", Boolean(refresh)) as Promise<DesktopPermissionGuide>,
  getAppIconDataUrl: () =>
    ipcRenderer.invoke("pca:perm-app-icon") as Promise<string>,
  openSettings: (target: DesktopPermissionTarget) =>
    ipcRenderer.invoke("pca:perm-open-settings", String(target)) as Promise<{ opened: boolean; message?: string }>,
  startDragApp: () =>
    ipcRenderer.send("pca:perm-drag-app"),
  revealApp: () =>
    ipcRenderer.invoke("pca:perm-reveal-app") as Promise<{ ok: boolean }>,
  relaunchApp: () =>
    ipcRenderer.invoke("pca:perm-relaunch") as Promise<void>,
  closeHelper: () =>
    ipcRenderer.invoke("pca:perm-close-helper") as Promise<void>,
  focusMainWindow: () =>
    ipcRenderer.invoke("pca:perm-focus-main") as Promise<void>,
  onGuideUpdate: (cb: (guide: DesktopPermissionGuide) => void) => {
    const h = (_e: IpcRendererEvent, guide: DesktopPermissionGuide) => cb(guide);
    ipcRenderer.on("pca:permission-guide", h);
    return () => void ipcRenderer.removeListener("pca:permission-guide", h);
  },
  onTargetChange: (cb: (target: DesktopPermissionTarget) => void) => {
    const h = (_e: IpcRendererEvent, target: DesktopPermissionTarget) => cb(target);
    ipcRenderer.on("pca:permission-target", h);
    return () => void ipcRenderer.removeListener("pca:permission-target", h);
  },
});
