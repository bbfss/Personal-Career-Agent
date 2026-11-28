import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { d1Db } from './db'
import { issuer, publicJwk } from './jwt'
import { jwtKey, type AppEnv, type Deps } from './auth/context'
import { sessions } from './auth/sessions'
import { emailRoutes } from './auth/email'
import { oauthRoutes } from './auth/oauth'
import { appPkce } from './auth/app_pkce'
import { deviceCodes } from './auth/device_code'
import { directory } from './directory/devices'
import { fleet } from './fleet/routes'
export type { Bindings, Deps } from './auth/context'
export function createControlPlaneApp(deps: Deps = {}) {
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('db', deps.db ?? d1Db(c.env.DB))
    c.set('deps', deps)
    c.set('now', deps.now?.() ?? Math.floor(Date.now() / 1000))
    c.header('Cache-Control', 'no-store')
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
  directory(app)
  fleet(app)
  app.get('/api/cp/.well-known/jwks.json', (c) => c.json({ keys: [publicJwk(jwtKey(c))] }))
  app.get('/api/cp/room', (c) =>
    deps.roomHandler ? deps.roomHandler(c.req.raw, c.env) : c.json({ error: 'ROOM_UNAVAILABLE' }, 503),
  )
  return app
}
export default createControlPlaneApp()
