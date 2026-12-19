import { lazy, memo, Suspense, useMemo } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { useClient, useDeviceConn, type DeviceKey } from "../core";
import { parseTableEmbedSpec, type TableEmbedSpec } from "./EmbeddedTableView";

const LazyEmbeddedTableView = lazy(() => import("./EmbeddedTableView"));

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

// 不可信内容里会自动加载资源的标签和属性：图片地址可被用来把数据带到外部
const UNTRUSTED = {
  FORBID_TAGS: ["img", "picture", "source", "video", "audio", "track", "iframe", "object", "embed", "svg", "math", "link", "style", "form", "input"],
  FORBID_ATTR: ["style", "srcset", "background", "poster", "src"],
};

const EMBED_FENCE_RE = /^```table-view[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;
type Segment = { kind: "md"; text: string } | { kind: "embed"; spec: TableEmbedSpec };

function splitEmbedSegments(src: string): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  EMBED_FENCE_RE.lastIndex = 0;
  for (let m = EMBED_FENCE_RE.exec(src); m; m = EMBED_FENCE_RE.exec(src)) {
    const spec = parseTableEmbedSpec(m[1]);
    if (!spec) continue;
    if (m.index > last) out.push({ kind: "md", text: src.slice(last, m.index) });
    out.push({ kind: "embed", spec });
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push({ kind: "md", text: src.slice(last) });
  return out;
}

const MarkdownView = memo(function MarkdownView({ text, className, device, untrusted }: { text: string; className?: string; device?: DeviceKey; untrusted?: boolean }) {
  ensureHook();
  const conn = useDeviceConn(device);
  const client = useClient(device);
  const media = conn?.media.param() ?? "";
  const base = client.base();

  const segments = useMemo(() => {
    if (untrusted || !text || !text.includes("```table-view")) return null;
    const parts = splitEmbedSegments(text);
    return parts.some((p) => p.kind === "embed") ? parts : null;
  }, [text, untrusted]);

  const renderHtml = useMemo(() => {
    const toHtml = (md: string) => {
      activeAbsUrl = (u) => client.absUrl(u);
      try {
        return DOMPurify.sanitize(marked.parse(md || "", { async: false }) as string, untrusted ? UNTRUSTED : {});
      } finally {
        activeAbsUrl = null;
      }
    };
    if (!segments) return toHtml(text || "");
    return segments.map((s) => (s.kind === "md" ? toHtml(s.text) : ""));
  }, [text, segments, client, base, media, untrusted]);

  if (!segments) {
    return <div className={className ? `md ${className}` : "md"} dangerouslySetInnerHTML={{ __html: renderHtml as string }} />;
  }

  const htmls = renderHtml as string[];
  return (
    <div className={className}>
      {segments.map((seg, i) => seg.kind === "md"
        ? (htmls[i] ? <div key={i} className="md" dangerouslySetInnerHTML={{ __html: htmls[i] }} /> : null)
        : (
          <Suspense key={i} fallback={<div className="my-4 h-32 animate-pulse rounded-xl border border-line bg-panel" />}>
            <LazyEmbeddedTableView spec={seg.spec} device={device} />
          </Suspense>
        ))}
    </div>
  );
});

export default MarkdownView;
