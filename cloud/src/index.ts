import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { d1Db } from './db'
import { hash, issuer, publicJwk } from './jwt'
import { jwtKey, type AppEnv, type Deps } from './auth/context'
import { hostedAssets } from './assets'
import { sessions } from './auth/sessions'
import { emailRoutes } from './auth/email'
import { oauthRoutes } from './auth/oauth'
import { appPkce } from './auth/app_pkce'
import { deviceCodes } from './auth/device_code'
import { pushLoginRoutes } from './auth/push_login'
import { directory } from './directory/devices'
import { fleet } from './fleet/routes'
import { DurableObjectRoomHub } from './hub'
export { AccountRoom } from './room/account_room'
export type { Bindings, Deps } from './auth/context'
export function createControlPlaneApp(deps: Deps = {}) {
  const app = new Hono<AppEnv>()
  app.use('/api/*', async (c, next) => {
    await next()
    // Hono copies the final Response (including the Workers webSocket) before editing headers.
    c.header('Cache-Control', 'private, no-store')
  })
  app.use('*', async (c, next) => {
    const baseHub = !deps.roomHub && c.env?.ACCOUNT_ROOM ? new DurableObjectRoomHub(c.env.ACCOUNT_ROOM) : deps.roomHub
    const resolvedDeps: Deps = {
      ...deps,
      ...(baseHub ? { roomHub: baseHub } : {}),
      ...(!deps.onlineEndpoints && baseHub?.onlineSnapshot
        ? {
            onlineEndpoints: async (accountId: string) => {
              const snap = await baseHub.onlineSnapshot!(accountId)
              return new Set([...snap.online_fps, ...snap.online_key_fps])
            },
          }
        : {}),
    }
    c.set('db', resolvedDeps.db ?? d1Db(c.env.DB))
    c.set('deps', resolvedDeps)
    c.set('now', resolvedDeps.now?.() ?? Math.floor(Date.now() / 1000))
    if (c.env?.ASSETS && !c.req.path.startsWith('/api/'))
      return hostedAssets(c, c.env.ASSETS)
    const origin = c.req.header('Origin')
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) &&
      origin &&
      origin !== issuer &&
      c.req.header('Cookie')
    )
      return c.json({ error: 'INVALID_ORIGIN' }, 403)
    await next()
  })
  app.onError((err, c) =>
    err instanceof HTTPException
      ? err.getResponse()
      : err instanceof SyntaxError
        ? c.json({ error: 'INVALID_JSON' }, 400)
        : c.json({ error: 'INTERNAL_ERROR' }, 500),
  )
  sessions(app)
  emailRoutes(app)
  oauthRoutes(app)
  appPkce(app)
  deviceCodes(app)
  pushLoginRoutes(app)
  directory(app)
  fleet(app)
  app.get('/api/cp/.well-known/jwks.json', (c) => c.json({ keys: [publicJwk(jwtKey(c))] }))
  app.get('/api/cp/room', async (c) => {
    const resolved = c.get('deps')
    if (resolved.roomHandler) return resolved.roomHandler(c.req.raw, c.env)
    if (!resolved.roomHub) return c.json({ error: 'ROOM_UNAVAILABLE' }, 503)
    const ticket = c.req.query('ticket')
    if (!ticket) return c.json({ error: 'INVALID_TICKET' }, 401)
    const now = c.get('now')
    const db = c.get('db')
    const [row] = await db.rows<{
      account_id: string
      endpoint_fp: string
      key_fp: string | null
      kind: 'device' | 'client'
      device_id: string | null
    }>(
      'UPDATE room_tickets SET consumed_at=? WHERE ticket_hash=? AND consumed_at IS NULL AND expires_at>? RETURNING account_id,endpoint_fp,key_fp,kind,device_id',
      now,
      await hash(ticket),
      now,
    )
    if (!row) return c.json({ error: 'INVALID_TICKET' }, 401)
    let route_hints: { kind: 'lan' | 'tailscale' | 'direct'; url: string }[] = []
    if (row.device_id) {
      const [dev] = await db.rows<{ route_hints_json: string }>(
        'SELECT route_hints_json FROM devices WHERE account_id=? AND device_id=?',
        row.account_id,
        row.device_id,
      )
      if (dev?.route_hints_json) {
        try {
          route_hints = JSON.parse(dev.route_hints_json)
        } catch {}
      }
    }
    return resolved.roomHub.upgrade(c.req.raw, {
      account_id: row.account_id,
      fp: row.endpoint_fp,
      key_fp: row.key_fp ?? row.endpoint_fp,
      kind: row.kind,
      device_id: row.device_id,
      route_hints,
    })
  })
  return app
}
export default createControlPlaneApp()
