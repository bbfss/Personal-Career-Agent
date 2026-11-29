import type { Ctx } from './auth/context'
import { webSession } from './auth/sessions'

const manifests = new WeakMap<Fetcher, Set<string>>()
const manifestPath = '/public-manifest.json'
const privateCache = 'private, no-store'
const fixed = new Set(['/theme-boot.js', '/pca-media-sw.js', '/favicon.ico'])

async function publicPaths(assets: Fetcher, origin: string) {
  const cached = manifests.get(assets)
  if (cached) return cached
  try {
    const res = await assets.fetch(origin + manifestPath)
    if (!res.ok) return
    const manifest = await res.json<{ version: number; public: unknown }>()
    if (manifest.version !== 1 || !Array.isArray(manifest.public)) return
    for (const path of manifest.public) {
      if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') ||
          new URL(path, origin).pathname !== path) return
    }
    const paths = new Set<string>(manifest.public)
    manifests.set(assets, paths)
    return paths
  } catch {
    // A transient failure must not publish any paths or poison the next request.
    return
  }
}

export async function hostedAssets(c: Ctx, assets: Fetcher) {
  const req = c.req.raw
  const url = new URL(req.url)
  const path = url.pathname
  const deny = (status: number, vary = false) => new Response(null, {
    status, headers: { 'Cache-Control': privateCache, ...(vary && { Vary: 'Cookie' }) },
  })
  if (path === manifestPath || path === '/__pca_media' || path.startsWith('/__pca_media/'))
    return deny(404)
  if (req.method !== 'GET' && req.method !== 'HEAD') return deny(405)

  let cache: string
  let vary = false
  const index = path === '/' || path === '/index.html'
  if (index) {
    url.pathname = '/index.html'
    cache = 'no-store'
  } else if (fixed.has(path)) {
    cache = 'no-cache'
  } else if ((await publicPaths(assets, url.origin))?.has(path)) {
    cache = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
  } else {
    if (!path.startsWith('/assets/')) return deny(404)
    if (!(await webSession(c))) return deny(401, true)
    vary = true
    cache = privateCache
  }

  const asset = await assets.fetch(new Request(url, req))
  const res = new Response(asset.body, asset)
  res.headers.set('Cache-Control', cache)
  res.headers.set('X-Content-Type-Options', 'nosniff')
  if (vary) res.headers.set('Vary', 'Cookie')
  if (index) {
    res.headers.set('X-Robots-Tag', 'noindex, nofollow')
    res.headers.set('Referrer-Policy', 'same-origin')
    res.headers.set('Content-Security-Policy', "frame-ancestors 'none'")
  }
  return res
}
