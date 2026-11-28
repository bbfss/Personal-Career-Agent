import { memo, useMemo } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { useClient, useDeviceConn, type DeviceKey } from "../core";

marked.setOptions({ gfm: true, breaks: true });
const embedded = typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);

let activeAbsUrl: ((u: string) => string) | null = null;
let hookInstalled = false;
function ensureHook() {
  if (hookInstalled) return;
  hookInstalled = true;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    const resolve = activeAbsUrl;
    if (node.tagName === "A") {
      const href = node.getAttribute("href") || "";
      if (href.startsWith("/api/") && resolve) node.setAttribute("href", resolve(href));
      if (!embedded) node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
    if (node.tagName === "IMG") {
      const src = node.getAttribute("src") || "";
      if (src.startsWith("/api/") && resolve) node.setAttribute("src", resolve(src));
    }
  });
}

const MarkdownView = memo(function MarkdownView({ text, className, device }: { text: string; className?: string; device?: DeviceKey }) {
  ensureHook();
  const conn = useDeviceConn(device);
  const client = useClient(device);
  const media = conn?.media.param() ?? "";
  const base = client.base();
  const html = useMemo(() => {
    activeAbsUrl = (u) => client.absUrl(u);
    try {
      return DOMPurify.sanitize(marked.parse(text || "", { async: false }) as string);
    } finally {
      activeAbsUrl = null;
    }
  }, [text, client, base, media]);
  return <div className={className ? `md ${className}` : "md"} dangerouslySetInnerHTML={{ __html: html }} />;
});

export default MarkdownView;
