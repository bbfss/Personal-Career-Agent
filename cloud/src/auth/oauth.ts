import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { issuer, hash, random, b64url, digest, utf8 } from '../jwt'
import { fail, required, type App, type Ctx } from './context'
import { appChallenge, appRedirect, loopback } from './app_pkce'
import { googleAuthorize, googleIdentity } from './google'
import { qqAuthorize, qqIdentity } from './qq'
import { wechatAuthorize, wechatIdentity } from './wechat'
import { identityAccount, issue, session } from './sessions'
import { emailEnabled } from './email'
const binding = '__Host-pca_oauth'
function providers(c: Ctx) {
  return {
    google: !!(c.env.GOOGLE_CLIENT_ID && c.env.GOOGLE_CLIENT_SECRET),
    wechat: !!(c.env.WECHAT_APP_ID && c.env.WECHAT_APP_SECRET),
    qq: !!(c.env.QQ_APP_ID && c.env.QQ_APP_SECRET),
    email: emailEnabled(c),
  }
}
function provider(c: Ctx) {
  const p = c.req.param('provider')
  if ((p !== 'google' && p !== 'wechat' && p !== 'qq') || !providers(c)[p])
    fail('PROVIDER_DISABLED', 404)
  return p
}
interface Transaction {
  account_id: string | null
  pkce_verifier: string
  oidc_nonce: string
  app_redirect_uri: string | null
  app_state: string
  app_code_challenge: string
  intent: string
}
export function oauthRoutes(app: App) {
  app.get('/api/cp/providers', (c) =>
    c.json({
      providers: Object.entries(providers(c)).map(([id, enabled]) => ({
        id,
        enabled,
        mode: id === 'email' ? 'otp' : 'oauth',
      })),
      control_plane_url: issuer,
    }),
  )
  app.get('/api/auth/oauth/:provider/start', async (c) => {
    const p = provider(c),
      q = c.req.query(),
      intent = q.intent ?? 'login',
      now = c.get('now')
    if (intent !== 'login' && intent !== 'link') fail('INVALID_INTENT')
    const account = intent === 'link' ? (await session(c, true)).account_id : null
    if (q.app_redirect_uri !== undefined || q.app_code_challenge !== undefined) {
      loopback(required(q.app_redirect_uri))
      appChallenge(required(q.app_code_challenge))
    }
    const state = random(),
      verifier = random(),
      nonce = random(),
      browser = random()
    await c.get('db').run(
      `INSERT INTO login_transactions(state_hash,provider,intent,account_id,pkce_verifier,oidc_nonce,app_redirect_uri,app_code_challenge,app_state,browser_binding_hash,expires_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      await hash(state),
      p,
      intent,
      account,
      verifier,
      nonce,
      q.app_redirect_uri ?? null,
      q.app_code_challenge ?? null,
      q.app_state ?? '',
      await hash(browser),
      now + 600,
      now,
    )
    setCookie(c, binding, browser, {
      httpOnly: true,
      secure: true,
      path: '/',
      sameSite: 'Lax',
      maxAge: 600,
    })
    const url = new URL({ google: googleAuthorize, qq: qqAuthorize, wechat: wechatAuthorize }[p])
    url.search = new URLSearchParams({
      state,
      response_type: 'code',
      redirect_uri: issuer + '/api/auth/oauth/' + p + '/callback',
      scope: { wechat: 'snsapi_login', qq: 'get_user_info', google: 'openid email profile' }[p],
    }).toString()
    url.searchParams.set(
      p === 'wechat' ? 'appid' : 'client_id',
      { google: c.env.GOOGLE_CLIENT_ID, wechat: c.env.WECHAT_APP_ID, qq: c.env.QQ_APP_ID }[p],
    )
    if (p === 'google') {
      url.searchParams.set('nonce', nonce)
      url.searchParams.set('code_challenge_method', 'S256')
      url.searchParams.set('code_challenge', b64url(await digest(utf8(verifier))))
    }
    if (p === 'wechat') url.hash = 'wechat_redirect'
    return c.redirect(url.href)
  })
  app.get('/api/auth/oauth/:provider/callback', async (c) => {
    const wantsHtml = (c.req.header('Accept') ?? '').includes('text/html')
    const failWeb = async (err: unknown): Promise<Response> => {
      if (!wantsHtml) throw err
      let code = 'OAUTH_FAILED'
      if (err instanceof HTTPException) {
        try {
          const body = (await err.getResponse().clone().json()) as { error?: string }
          if (body.error) code = body.error
        } catch {}
      }
      return c.redirect(`/?auth_error=${encodeURIComponent(code)}#/account`, 302)
    }
    try {
      const p = provider(c),
        q = c.req.query(),
        state = required(q.state),
        browser = required(getCookie(c, binding)),
        now = c.get('now')
      const [tx] = await c.get('db').rows<Transaction>(
        `UPDATE login_transactions SET consumed_at=? WHERE state_hash=? AND provider=? AND browser_binding_hash=?
        AND expires_at>? AND consumed_at IS NULL RETURNING *`,
        now,
        await hash(state),
        p,
        await hash(browser),
        now,
      )
      if (!tx || (q.intent !== undefined && q.intent !== tx.intent)) fail('INVALID_STATE')
      deleteCookie(c, binding, { path: '/', secure: true })
      const code = required(q.code)
      const identity = await (
        p === 'google'
          ? googleIdentity(c, new URL(c.req.url).searchParams, state, tx.pkce_verifier, tx.oidc_nonce)
          : p === 'qq'
            ? qqIdentity(c, code)
            : wechatIdentity(c, code)
      ).catch(() => fail('INVALID_PROVIDER_RESPONSE', 401))
      const account = await identityAccount(c, identity, tx.account_id)
      if (tx.app_redirect_uri)
        return appRedirect(c, account, tx.app_redirect_uri, tx.app_code_challenge, tx.app_state)
      const issued = await issue(c, account, 'web')
      if (wantsHtml) return c.redirect('/#/account', 302)
      return c.json(issued)
    } catch (err) {
      return failWeb(err)
    }
  })
}
