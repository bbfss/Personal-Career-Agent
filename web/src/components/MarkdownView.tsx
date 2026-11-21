import { memo, useMemo } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { absUrl } from "../core";
import { cn } from "@/lib/utils";

marked.setOptions({ gfm: true, breaks: true });
const embedded = typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);

let hookInstalled = false;
function ensureHook() {
  if (hookInstalled) return;
  hookInstalled = true;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
      const href = node.getAttribute("href") || "";
      if (href.startsWith("/api/")) node.setAttribute("href", absUrl(href));
      if (!embedded) node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
    if (node.tagName === "IMG") {
      const src = node.getAttribute("src") || "";
      if (src.startsWith("/api/")) node.setAttribute("src", absUrl(src));
    }
  });
}

const MarkdownView = memo(function MarkdownView({ text, className }: { text: string; className?: string }) {
  ensureHook();
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text || "", { async: false }) as string), [text]);
  return <div className={cn("md", className)} dangerouslySetInnerHTML={{ __html: html }} />;
});

export default MarkdownView;
