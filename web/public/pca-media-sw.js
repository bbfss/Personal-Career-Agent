self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("message", (event) => {
  if (event.data?.type === "pca.media.owner" && event.source?.type === "window") {
    event.ports[0]?.postMessage(event.source.id);
  }
});
function mediaHeaders(source) {
  const incoming = new Headers(source),
    headers = new Headers();
  for (const key of [
    "content-type",
    "content-range",
    "content-length",
    "accept-ranges",
    "content-disposition",
  ]) {
    if (incoming.has(key)) headers.set(key, incoming.get(key));
  }
  const type = (headers.get("content-type") || "").split(";")[0].trim();
  if (!/^(image\/(png|jpeg|gif|webp|avif)|(?:audio|video)\/[a-z0-9.+-]+|application\/pdf)$/i.test(type))
    headers.set("content-disposition", "attachment");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  return headers;
}
async function serve(handle, request) {
  const owner = /^([a-zA-Z0-9{}_-]+)\.[a-f0-9-]{36}$/.exec(handle)?.[1];
  const client = owner && (await self.clients.get(owner));
  if (!client) return new Response(null, { status: 404, headers: mediaHeaders([]) });
  const channel = new MessageChannel();
  return new Promise((resolve) => {
    let finished = false;
    const finish = (status, headers, body) => {
      if (finished) {
        if (body && typeof body.cancel === "function") void body.cancel().catch(() => {});
        return;
      }
      finished = true;
      clearTimeout(timer);
      channel.port1.close();
      resolve(new Response(body, { status, headers: mediaHeaders(headers) }));
    };
    const timer = setTimeout(() => {
      try {
        channel.port1.postMessage({ type: "abort" });
      } catch {}
      finish(504, [], null);
    }, 30000);
    channel.port1.onmessage = ({ data }) => finish(data.status, data.headers, data.body);
    client.postMessage({ handle, range: request.headers.get("range") }, [channel.port2]);
  });
}
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith("/__pca_media/")) {
    event.respondWith(serve(url.pathname.slice(13), event.request));
  }
});
