import { describe, it, expect, vi } from 'vitest'
import mig01 from '../migrations/0001_init.sql?raw'
import mig02 from '../migrations/0002_audit_columns.sql?raw'
import mig03 from '../migrations/0003_enroll_location.sql?raw'
import mig04 from '../migrations/0004_endpoint_profiles.sql?raw'
import mig05 from '../migrations/0005_stage3_kick_and_lan_guests.sql?raw'
import mig06 from '../migrations/0006_account_avatar.sql?raw'
import mig07 from '../migrations/0007_push_login_enabled.sql?raw'
const migration = mig01 + '\n' + mig02 + '\n' + mig03 + '\n' + mig04 + '\n' + mig05 + '\n' + mig06 + '\n' + mig07
import { createControlPlaneApp, type Bindings } from '../src'
import { sqliteDb } from '../src/db'
import { CapturingMailer } from '../src/mailer'
import { issuer, base64, b64url, digest, utf8 } from '../src/jwt'
import { qqFields } from '../src/auth/qq'
const nodeSqlite = 'node:sqlite'
const { DatabaseSync } = await import(nodeSqlite)
const key = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
const privateJwk = await crypto.subtle.exportKey('jwk', key.privateKey)
const pub = base64(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey)))
const rsa = await crypto.subtle.generateKey(
  {
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: 'SHA-256',
  },
  true,
  ['sign', 'verify'],
)
const now = () => Math.floor(Date.now() / 1000)
const address = 'a.li+work@example.com'
function fixture() {
  const db = sqliteDb(new DatabaseSync(':memory:'), migration),
    mailer = new CapturingMailer(),
    clock = { now: now() }
  const remote = vi.fn<typeof fetch>()
  const env = {
    JWT_PRIVATE_JWK: JSON.stringify(privateJwk),
    OTP_SECRET: 'unit-test',
    GOOGLE_CLIENT_ID: 'google-app',
    GOOGLE_CLIENT_SECRET: 'google-secret',
    QQ_APP_ID: 'qq-app',
    QQ_APP_SECRET: 'qq-secret',
    WECHAT_APP_ID: 'wx-app',
    WECHAT_APP_SECRET: 'wx-secret',
    EMAIL_IP_LIMIT: { limit: vi.fn(async () => ({ success: true })) },
  } as unknown as Bindings
  const app = createControlPlaneApp({ db, mailer, fetch: remote, now: () => clock.now })
  const call = (
    path: string,
    body?: unknown,
    cookie = '',
    method = body === undefined ? 'GET' : 'POST',
    bearer = '',
  ) =>
    app.request(
      issuer + path,
      {
        method,
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/json',
          ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
        },
        body: JSON.stringify(body),
      },
      env,
    )
  async function challenge(email = address, intent = 'login', cookie = '') {
    const r = await call('/api/auth/email/send', { email, intent }, cookie)
    expect(r.status).toBe(200)
    return {
      email,
      challenge_id: (await r.json<{ challenge_id: string }>()).challenge_id,
      code: mailer.messages.at(-1)!.code,
    }
  }
  const verify = (data: unknown, cookie = '') => call('/api/auth/email/verify', data, cookie)
  async function oauth(provider: string, query = '', cookie = '') {
    const start = await call('/api/auth/oauth/' + provider + '/start?' + query, undefined, cookie)
    expect(start.status).toBe(302)
    const url = new URL(start.headers.get('location')!)
    const cookies = [cookie, start.headers.get('set-cookie')!.split(';')[0]].filter(Boolean).join('; ')
    const path =
      '/api/auth/oauth/' + provider + '/callback?code=test&state=' + url.searchParams.get('state')
    return { url, callback: (browserCookie = cookies) => call(path, undefined, browserCookie) }
  }
  return { app, db, mailer, clock, remote, env, call, challenge, verify, oauth }
}
describe('email and sessions', () => {
  it('stores the specified HMAC, preserves dots and tags and consumes a raced OTP once', async () => {
    const f = fixture(),
      b = await f.challenge(' A.Li+work@Example.com ')
    expect(f.mailer.messages[0].email).toBe(address)
    expect(b.code).toMatch(/^\d{8}$/)
    const key = await crypto.subtle.importKey(
      'raw',
      utf8('unit-test'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    )
    const mac = Array.from(
      new Uint8Array(
        await crypto.subtle.sign('HMAC', key, utf8(b.challenge_id + ':' + address + ':' + b.code)),
      ),
      (b) => b.toString(16).padStart(2, '0'),
    ).join('')
    expect(await f.db.rows('SELECT code_hash FROM email_challenges')).toEqual([{ code_hash: mac }])
    const responses = await Promise.all([f.verify(b), f.verify(b)])
    expect(responses.map((r) => r.status).sort()).toEqual([200, 400])
    const cookie = responses.find((r) => r.ok)!.headers.get('set-cookie')!
    expect(cookie).toMatch(/__Host-pca_session=/)
    for (const flag of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/']) expect(cookie).toContain(flag)
  })
  it('enforces cooldown, invalidates the prior code and limits attempts', async () => {
    const f = fixture(),
      b = await f.challenge()
    expect((await f.call('/api/auth/email/send', { email: address })).status).toBe(429)
    f.clock.now += 60
    const next = await f.challenge()
    expect((await f.verify(b)).status).toBe(400)
    for (let i = 0; i < 5; i++) expect((await f.verify({ ...next, code: 'invalid' })).status).toBe(400)
    expect((await f.verify(next)).status).toBe(400)
  })
  it('expires codes at 300s and enforces hourly email and IP limits', async () => {
    const f = fixture(),
      b = await f.challenge()
    f.clock.now += 300
    expect((await f.verify(b)).status).toBe(400)
    for (let i = 0; i < 4; i++) {
      f.clock.now += 60
      await f.challenge()
    }
    f.clock.now += 60
    expect((await f.call('/api/auth/email/send', { email: address })).status).toBe(429)
    f.env.EMAIL_IP_LIMIT.limit = async () => ({ success: false })
    expect((await f.call('/api/auth/email/send', { email: 'new@example.org' })).status).toBe(429)
  })
  it('publishes only the public key, rotates refresh once and revokes on logout', async () => {
    const f = fixture(),
      b = await f.challenge()
    const tokens = await (
      await f.verify({ ...b, client_kind: 'desktop' })
    ).json<{ session_token: string; access_token: string; refresh_token: string }>()
    expect(tokens.session_token).toBe(tokens.access_token)
    const me = () => f.call('/api/cp/me', undefined, '', 'GET', tokens.session_token)
    expect((await me()).status).toBe(200)
    const refresh = () => f.call('/api/auth/refresh', { refresh_token: tokens.refresh_token })
    expect((await refresh()).status).toBe(200)
    expect((await refresh()).status).toBe(401)
    const jwks = await (await f.call('/api/cp/.well-known/jwks.json')).json<{ keys: JsonWebKey[] }>()
    expect(jwks.keys[0].x).toBe(privateJwk.x)
    expect(jwks.keys[0].d).toBeUndefined()
    await f.call('/api/auth/logout', {}, '', 'POST', tokens.access_token)
    expect((await me()).status).toBe(401)
  })
  it('enables providers only with required configuration', async () => {
    const f = fixture()
    f.env.QQ_APP_SECRET = ''
    f.env.OTP_SECRET = ''
    const p = await (
      await f.call('/api/cp/providers')
    ).json<{ providers: { id: string; enabled: boolean }[] }>()
    expect(
      Object.fromEntries(p.providers.map((v: { id: string; enabled: boolean }) => [v.id, v.enabled])),
    ).toEqual({ google: true, wechat: true, email: false, qq: false })
  })
})
async function google(f: ReturnType<typeof fixture>, mode: string, query = '', cookie = '') {
  const flow = await f.oauth('google', query, cookie),
    n = now()
  const claims = {
    iss: mode === 'iss' ? 'https://other.example' : 'https://accounts.google.com',
    aud: mode === 'aud' ? 'other' : 'google-app',
    sub: 'google-user',
    iat: n,
    exp: mode === 'exp' ? n - 3600 : n + 600,
    nonce: mode === 'nonce' ? 'wrong' : flow.url.searchParams.get('nonce'),
    email: address,
    email_verified: true,
  }
  const encode = (x: unknown) => b64url(utf8(JSON.stringify(x)))
  const body = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode(claims)
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', rsa.privateKey, utf8(body)))
  if (mode === 'signature') sig[0] ^= 1
  f.remote.mockImplementation(async (input, init) => {
    if (String(input).includes('certs'))
      return Response.json({
        keys: [{ ...(await crypto.subtle.exportKey('jwk', rsa.publicKey)), kid: 'test' }],
      })
    const v = new URLSearchParams(String(init?.body)).get('code_verifier')!
    expect(b64url(await digest(utf8(v)))).toBe(flow.url.searchParams.get('code_challenge'))
    return Response.json({
      access_token: 'upstream',
      token_type: 'Bearer',
      id_token: body + '.' + b64url(sig),
    })
  })
  return flow.callback()
}
describe('federated providers', () => {
  it.each(['signature', 'iss', 'aud', 'exp', 'nonce'])(
    'rejects Google token with invalid %s',
    async (mode) => {
      const f = fixture()
      expect((await google(f, mode)).status).toBe(401)
      expect(await f.db.rows('SELECT id FROM identities')).toHaveLength(0)
    },
  )
  it('requires explicit recent link for an email collision and protects last identity', async () => {
    const f = fixture(),
      r = await f.verify(await f.challenge()),
      cookie = r.headers.get('set-cookie')!.split(';')[0]
    const collision = await google(f, 'valid')
    expect(collision.status).toBe(409)
    expect((await collision.json<{ error: string }>()).error).toBe('EMAIL_EXISTS_USE_EXISTING_LOGIN')
    expect((await google(f, 'valid', 'intent=link', cookie)).status).toBe(200)
    const me = await (
      await f.call('/api/cp/me', undefined, cookie)
    ).json<{ identities: { id: string }[] }>()
    expect(me.identities.length).toBe(2)
    const unlink = (id: string) => f.call('/api/auth/identities/' + id, undefined, cookie, 'DELETE')
    expect((await unlink(me.identities[0].id)).status).toBe(200)
    const last = await unlink(me.identities[1].id)
    expect(last.status).toBe(409)
    expect((await last.json<{ error: string }>()).error).toBe('LAST_IDENTITY')
    f.clock.now += 301
    expect((await f.call('/api/auth/oauth/google/start?intent=link', undefined, cookie)).status).toBe(
      403,
    )
  })
  it('syncs accounts.contact_email when linking or unlinking verified email identities', async () => {
    const f = fixture()
    // 1. WeChat-only account starts with contact_email = null, then links verified email -> updated
    const wx = await f.oauth('wechat')
    f.remote.mockResolvedValueOnce(Response.json({ openid: 'wx-sync-user' }))
    const wxRes = await wx.callback()
    expect(wxRes.status).toBe(200)
    const wxCookie = wxRes.headers.get('set-cookie')!.match(/__Host-pca_session=[^;]+/)![0]
    const me0 = await (await f.call('/api/cp/me', undefined, wxCookie)).json<{
      account: { contact_email: string | null }
      identities: { id: string; provider: string }[]
    }>()
    expect(me0.account.contact_email).toBeNull()
    const c1 = await f.challenge('first@example.org', 'link', wxCookie)
    expect((await f.verify(c1, wxCookie)).status).toBe(200)
    const me1 = await (await f.call('/api/cp/me', undefined, wxCookie)).json<{
      account: { contact_email: string | null }
      identities: { id: string; provider: string; email: string | null }[]
    }>()
    expect(me1.account.contact_email).toBe('first@example.org')
    // 2. Link second email, unlink first -> contact_email rotates to second
    const c2 = await f.challenge('second@example.org', 'link', wxCookie)
    expect((await f.verify(c2, wxCookie)).status).toBe(200)
    const firstId = me1.identities.find((i) => i.email === 'first@example.org')!.id
    expect((await f.call('/api/auth/identities/' + firstId, undefined, wxCookie, 'DELETE')).status).toBe(200)
    const me2 = await (await f.call('/api/cp/me', undefined, wxCookie)).json<{
      account: { contact_email: string | null }
      identities: { id: string; provider: string; email: string | null }[]
    }>()
    expect(me2.account.contact_email).toBe('second@example.org')
    // 3. Unlink second email (WeChat remains) -> contact_email clears to null
    const secondId = me2.identities.find((i) => i.email === 'second@example.org')!.id
    expect((await f.call('/api/auth/identities/' + secondId, undefined, wxCookie, 'DELETE')).status).toBe(200)
    const me3 = await (await f.call('/api/cp/me', undefined, wxCookie)).json<{
      account: { contact_email: string | null }
    }>()
    expect(me3.account.contact_email).toBeNull()
  })
  it('updates verified email when Google OIDC re-login changes address and handles concurrent unlinks atomically', async () => {
    const f = fixture()
    async function googleWithEmail(email: string, sub = 'google-rename-sub') {
      const flow = await f.oauth('google'),
        n = now()
      const claims = {
        iss: 'https://accounts.google.com',
        aud: 'google-app',
        sub,
        iat: n,
        exp: n + 600,
        nonce: flow.url.searchParams.get('nonce'),
        email,
        email_verified: true,
      }
      const enc = (x: unknown) => b64url(utf8(JSON.stringify(x)))
      const body = enc({ alg: 'RS256', kid: 'test' }) + '.' + enc(claims)
      const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', rsa.privateKey, utf8(body)))
      f.remote.mockImplementation(async (input) => {
        if (String(input).includes('certs'))
          return Response.json({
            keys: [{ ...(await crypto.subtle.exportKey('jwk', rsa.publicKey)), kid: 'test' }],
          })
        return Response.json({
          access_token: 'upstream',
          token_type: 'Bearer',
          id_token: body + '.' + b64url(sig),
        })
      })
      return flow.callback()
    }
    const r1 = await googleWithEmail('old-google@example.org')
    expect(r1.status).toBe(200)
    const r2 = await googleWithEmail('new-google@example.org')
    expect(r2.status).toBe(200)
    const gCookie = r2.headers.get('set-cookie')!.match(/__Host-pca_session=[^;]+/)![0]
    const me = await (await f.call('/api/cp/me', undefined, gCookie)).json<{
      account: { contact_email: string | null }
      identities: { id: string; provider: string; email: string | null }[]
    }>()
    expect(me.account.contact_email).toBe('new-google@example.org')
    expect(me.identities[0].email).toBe('new-google@example.org')

    // Link WeChat + another email, then concurrently unlink both email identities
    const wx = await f.oauth('wechat', 'intent=link', gCookie)
    f.remote.mockResolvedValueOnce(Response.json({ openid: 'wx-conc' }))
    expect((await wx.callback()).status).toBe(200)
    const cExtra = await f.challenge('extra@example.org', 'link', gCookie)
    expect((await f.verify(cExtra, gCookie)).status).toBe(200)
    const allIds = (
      await (await f.call('/api/cp/me', undefined, gCookie)).json<{
        identities: { id: string; email: string | null }[]
      }>()
    ).identities.filter((i) => i.email !== null)
    expect(allIds).toHaveLength(2)
    const results = await Promise.all(
      allIds.map((i) => f.call('/api/auth/identities/' + i.id, undefined, gCookie, 'DELETE')),
    )
    expect(results.every((r) => r.status === 200)).toBe(true)
    const meFinal = await (await f.call('/api/cp/me', undefined, gCookie)).json<{
      account: { contact_email: string | null }
    }>()
    expect(meFinal.account.contact_email).toBeNull()
  })
  it('binds state to the browser, consumes it once and expires at ten minutes', async () => {
    const f = fixture(),
      first = await f.oauth('wechat')
    expect((await first.callback('__Host-pca_oauth=other')).status).toBe(400)
    f.remote.mockResolvedValueOnce(Response.json({ openid: 'user' }))
    expect((await first.callback()).status).toBe(200)
    expect((await first.callback()).status).toBe(400)
    const expired = await f.oauth('wechat')
    f.clock.now += 600
    expect((await expired.callback()).status).toBe(400)
    expect(f.remote).toHaveBeenCalledTimes(1)
  })
  it('checks WeChat errcode and stores only the app-scoped subject and union id', async () => {
    const f = fixture()
    const start = await f.oauth('wechat')
    expect(start.url.searchParams.get('scope')).toBe('snsapi_login')
    f.remote.mockResolvedValueOnce(Response.json({ errcode: 40029, openid: 'bad' }))
    expect((await start.callback()).status).toBe(401)
    f.remote.mockResolvedValueOnce(
      Response.json({ access_token: 'secret', openid: 'user', unionid: 'union' }),
    )
    expect((await (await f.oauth('wechat')).callback()).status).toBe(200)
    expect(
      await f.db.rows('SELECT namespace,subject,union_id,raw_profile_json FROM identities'),
    ).toEqual([{ namespace: 'wx-app', subject: 'user', union_id: 'union', raw_profile_json: null }])
  })
  it('parses QQ form, JSON and JSONP; rejects app mismatch', async () => {
    const f = fixture()
    expect(qqFields('{"a":"b"}')).toEqual({ a: 'b' })
    for (const client of ['different', 'qq-app']) {
      f.remote
        .mockResolvedValueOnce(new Response('access_token=test'))
        .mockResolvedValueOnce(
          new Response('callback( ' + JSON.stringify({ client_id: client, openid: '123' }) + ' );'),
        )
      expect((await (await f.oauth('qq')).callback()).status).toBe(client === 'qq-app' ? 200 : 401)
      expect(String(f.remote.mock.calls.at(-1)![0])).toContain('unionid=1')
    }
  })
})
describe('desktop loopback', () => {
  it.each([
    'http://127.1:42',
    'http://localhost.evil:42',
    'https://localhost:42',
    'http://localhost',
    'http://u@localhost:42',
    'http://localhost:65536',
    'http://localhost:42/other/..',
  ])('rejects %s', async (origin) => {
    const f = fixture()
    const q = new URLSearchParams({
      app_redirect_uri: origin + '/api/account/callback',
      app_code_challenge: 'x'.repeat(43),
    })
    expect((await f.call('/api/auth/oauth/google/start?' + q)).status).toBe(400)
  })
  it('expires the desktop code at sixty seconds', async () => {
    const f = fixture(),
      uri = 'http://localhost:4242/api/account/callback',
      verifier = 'a'.repeat(64)
    const q = new URLSearchParams({
      app_redirect_uri: uri,
      app_code_challenge: b64url(await digest(utf8(verifier))),
    })
    const response = await google(f, 'valid', q.toString())
    const code = new URL(response.headers.get('location')!).searchParams.get('code')
    f.clock.now += 60
    expect(
      (await f.call('/api/auth/app/exchange', { code, redirect_uri: uri, code_verifier: verifier }))
        .status,
    ).toBe(400)
  })
  it.each(['localhost', '127.0.0.1'])('exchanges exact %s redirect with S256 once', async (host) => {
    const f = fixture(),
      uri = 'http://' + host + ':12345/api/account/callback',
      verifier = 'x'.repeat(64)
    const q = new URLSearchParams({
      app_redirect_uri: uri,
      app_state: 'desktop-state',
      app_code_challenge: b64url(await digest(utf8(verifier))),
    })
    const r = await google(f, 'valid', q.toString())
    expect(r.status).toBe(302)
    const redirect = new URL(r.headers.get('location')!)
    expect(redirect.searchParams.get('state')).toBe('desktop-state')
    const b = { code: redirect.searchParams.get('code'), code_verifier: verifier, redirect_uri: uri }
    const exchange = (v: unknown) => f.call('/api/auth/app/exchange', v)
    expect((await exchange({ ...b, code_verifier: 'y'.repeat(64) })).status).toBe(400)
    expect((await exchange({ ...b, redirect_uri: uri.replace('12345', '12346') })).status).toBe(400)
    expect((await Promise.all([exchange(b), exchange(b)])).map((r) => r.status).sort()).toEqual([
      200, 400,
    ])
  })
})
it('requires Ed25519 poll proof and enforces pending, slow_down, denial, expiry and single-use approval', async () => {
  const f = fixture(),
    cookie = (await f.verify(await f.challenge())).headers.get('set-cookie')!.split(';')[0]
  async function start() {
    const r = await f.call('/api/auth/device/start', {
      public_key: pub,
      device_id: 'vps',
      device_name: 'VPS',
      platform: 'linux',
    })
    const g = await r.json<{ device_code: string; user_code: string }>(),
      sig = base64(
        new Uint8Array(
          await crypto.subtle.sign(
            'Ed25519',
            key.privateKey,
            utf8('pca-device-poll-v1:' + g.device_code),
          ),
        ),
      )
    return {
      poll: (s = sig) => f.call('/api/auth/device/token', { device_code: g.device_code, sig: s }),
      decide: (decision: string) =>
        f.call('/api/auth/device/approve', { user_code: g.user_code, decision }, cookie),
    }
  }
  const g = await start()
  expect((await (await g.poll()).json<{ error: string }>()).error).toBe('authorization_pending')
  expect((await (await g.poll()).json<{ error: string }>()).error).toBe('slow_down')
  f.clock.now += 10
  await g.decide('approve')
  expect((await g.poll('bad')).status).toBe(400)
  expect((await (await g.poll()).json<{ access_token: string }>()).access_token).toBeTruthy()
  expect((await (await g.poll()).json<{ error: string }>()).error).toBe('expired_token')
  const denied = await start()
  await denied.decide('deny')
  expect((await (await denied.poll()).json<{ error: string }>()).error).toBe('access_denied')
  const expired = await start()
  f.clock.now += 600
  expect((await (await expired.poll()).json<{ error: string }>()).error).toBe('expired_token')
})

describe('hosted assets', () => {
  function hosted() {
    const f = fixture()
    const entry = '/assets/index-test.js', chunk = '/assets/private-test.js'
    const manifest = { version: 1, public: [entry] }
    const fetchAsset = vi.fn(async (input: RequestInfo | URL) => {
      const r = new Request(input)
      const path = new URL(r.url).pathname
      if (path === '/public-manifest.json') return Response.json(manifest)
      const status = path.includes('missing') ? 404 : r.headers.has('Range') ? 206 :
        r.headers.has('If-None-Match') ? 304 : 200
      return new Response(status === 304 || r.method === 'HEAD' ? null : path, {
        status, headers: { 'Cache-Control': 'public', ETag: '"asset"' },
      })
    })
    f.env.ASSETS = { fetch: fetchAsset } as unknown as Fetcher
    const get = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
      f.app.request(issuer + path, { headers, method }, f.env)
    return { ...f, entry, chunk, fetchAsset, get }
  }

  it('serves only the entry, fixed scripts, favicon and manifest dependencies publicly', async () => {
    const f = hosted()
    for (const path of ['/', '/index.html']) {
      const r = await f.get(path)
      expect(await r.text()).toBe('/index.html')
      expect(Object.fromEntries(r.headers)).toMatchObject({
        'cache-control': 'no-store', 'content-security-policy': "frame-ancestors 'none'",
        'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff',
        'x-robots-tag': 'noindex, nofollow',
      })
    }
    for (const path of ['/theme-boot.js', '/pca-media-sw.js', '/favicon.ico']) {
      const r = await f.get(path)
      expect(await r.text()).toBe(path)
      expect(r.headers.get('Cache-Control')).toBe('no-cache')
      expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff')
    }
    const entry = await f.get(f.entry)
    expect(await entry.text()).toBe(f.entry)
    expect(entry.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable')
    expect(entry.headers.get('X-Content-Type-Options')).toBe('nosniff')
    f.fetchAsset.mockClear()
    for (const path of ['/__pca_media', '/__pca_media/a', '/public-manifest.json', '/account']) {
      const r = await f.get(path)
      expect(r.status).toBe(404)
      expect(r.headers.get('Cache-Control')).toBe('private, no-store')
    }
    const r = await f.get('/', { Cookie: 'session=x', Origin: 'https://other.example' }, 'POST')
    expect(r.status).toBe(405)
    expect(r.headers.get('Cache-Control')).toBe('private, no-store')
    expect(f.fetchAsset).not.toHaveBeenCalled()
  })

  it('fails closed on missing and malformed manifests and retries the next read', async () => {
    const f = hosted()
    for (const manifest of [
      new Response(null, { status: 404 }), new Response('invalid json'),
      Response.json({ version: 2, public: [f.entry] }), Response.json({ version: 1, public: f.entry }),
      Response.json({ version: 1, public: [f.entry, 'relative.js'] }),
    ]) {
      f.fetchAsset.mockResolvedValueOnce(manifest)
      expect((await f.get(f.entry)).status).toBe(401)
    }
    expect(f.fetchAsset.mock.calls.every(([input]) => String(input) === issuer + '/public-manifest.json')).toBe(true)
    expect((await f.get(f.entry)).status).toBe(200)
  })

  it('authenticates every private request before reading the asset, preserving conditional responses', async () => {
    const f = hosted()
    const cookie = (await f.verify(await f.challenge())).headers.get('Set-Cookie')!.split(';')[0]
    const { access_token, refresh_token } = await (await f.verify({
      ...(await f.challenge('desktop@example.com')), client_kind: 'desktop',
    })).json<{ access_token: string; refresh_token: string }>()
    await f.get(f.entry)
    f.fetchAsset.mockClear()
    const expectDenied = async (headers: Record<string, string>, method = 'GET', path = f.chunk) => {
      const r = await f.get(path, headers, method)
      expect(r.status).toBe(401)
      expect(r.headers.get('Vary')).toBe('Cookie')
      expect(r.headers.get('Cache-Control')).toBe('private, no-store')
      expect(f.fetchAsset).not.toHaveBeenCalled()
    }
    await expectDenied({})
    await expectDenied({}, 'GET', '/assets/Progress-test.js')
    await expectDenied({}, 'GET', '/assets/inbox-test.png')
    await expectDenied({}, 'HEAD')
    await expectDenied({ Range: 'bytes=0-3' })
    await expectDenied({ 'If-None-Match': '"asset"' })
    await expectDenied({ Cookie: cookie, Authorization: '' })
    await expectDenied({ Cookie: cookie, Authorization: 'Bearer ' + access_token })
    await expectDenied({ Cookie: '__Host-pca_session=' + refresh_token })
    for (const [method, headers, path, status] of [
      ['GET', {}, f.chunk, 200], ['HEAD', {}, f.chunk, 200],
      ['GET', {}, '/assets/Progress-test.js', 200],
      ['GET', {}, '/assets/inbox-test.png', 200],
      ['GET', { Range: 'bytes=0-3' }, f.chunk, 206],
      ['GET', { 'If-None-Match': '"asset"' }, f.chunk, 304],
      ['GET', {}, '/assets/missing.js', 404],
    ] as const) {
      const r = await f.get(path, { Cookie: cookie, ...headers }, method)
      expect(r.status).toBe(status)
      expect(await r.text()).toBe(method === 'HEAD' || status === 304 ? '' : path)
      expect(Object.fromEntries(r.headers)).toMatchObject({
        'cache-control': 'private, no-store', vary: 'Cookie', 'x-content-type-options': 'nosniff',
        etag: '"asset"',
      })
      expect((f.fetchAsset.mock.lastCall![0] as Request).method).toBe(method)
    }
    f.fetchAsset.mockClear()
    f.clock.now += 2592000
    await expectDenied({ Cookie: cookie })
    f.clock.now -= 2592000
    await f.call('/api/auth/logout', {}, cookie)
    await expectDenied({ Cookie: cookie })
  })
})

it('applies private cache policy to API success, redirects, middleware failures and exceptions', async () => {
  const f = fixture()
  const cookie = (await f.verify(await f.challenge())).headers.get('Set-Cookie')!.split(';')[0]
  const check = (r: Response, status: number) => {
    expect(r.status).toBe(status)
    expect(r.headers.get('Cache-Control')).toBe('private, no-store')
  }
  check(await f.call('/api/cp/me', undefined, cookie), 200)
  const signedOut = await f.call('/api/cp/me')
  check(signedOut, 401)
  expect(await signedOut.json()).toEqual({ error: 'UNAUTHORIZED', detail: 'UNAUTHORIZED' })
  check(await f.call('/api/missing'), 404)
  check(await f.app.request(issuer + '/api/auth/logout', {
    method: 'POST', headers: { Cookie: cookie, Origin: 'https://other.example' },
  }, f.env), 403)
  const redirect = await f.call('/api/auth/oauth/google/start')
  check(redirect, 302)
  expect(redirect.headers.get('Location')).toBeTruthy()
  expect(redirect.headers.get('Set-Cookie')).toBeTruthy()
  vi.spyOn(f.db, 'rows').mockRejectedValueOnce(new Error('D1 unavailable'))
  check(await f.call('/api/cp/me', undefined, cookie), 500)
})

it('clears present browser sessions on logout without emitting Set-Cookie for anonymous or bearer requests', async () => {
  const f = fixture()
  const login = async (email: string) => (await f.verify(await f.challenge(email))).headers.get('Set-Cookie')!.split(';')[0]
  const logout = async (cookie: string) => {
    const r = await f.call('/api/auth/logout', {}, cookie)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ok: true })
    expect(r.headers.get('Set-Cookie')).toMatch(/__Host-pca_session=;.*Max-Age=0/i)
  }
  const cookie = await login(address)
  for (const Authorization of ['', 'Basic invalid', 'Bearer invalid']) {
    const r = await f.app.request(issuer + '/api/auth/logout', { method: 'POST', headers: { Cookie: cookie, Authorization } }, f.env)
    expect(r.status).toBe(401)
    expect(r.headers.get('Set-Cookie')).toBeNull()
  }
  // Cross-site top-level POST without SameSite=Lax cookie must not emit Set-Cookie to log out the victim.
  for (const headers of [{}, { Origin: 'https://evil.example' }] as Record<string, string>[]) {
    const r = await f.app.request(issuer + '/api/auth/logout', { method: 'POST', headers }, f.env)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ok: true })
    expect(r.headers.get('Set-Cookie')).toBeNull()
  }
  const crossWithCookie = await f.app.request(
    issuer + '/api/auth/logout',
    { method: 'POST', headers: { Cookie: cookie, Origin: 'https://evil.example' } },
    f.env,
  )
  expect(crossWithCookie.status).toBe(403)
  expect(crossWithCookie.headers.get('Set-Cookie')).toBeNull()
  expect((await f.call('/api/cp/me', undefined, cookie)).status).toBe(200)
  // Valid bearer logout revokes bearer session without touching web cookies.
  const desktop = await (await f.verify({ ...(await f.challenge('desktop@example.com')), client_kind: 'desktop' })).json<{ access_token: string }>()
  const bearerLogout = await f.call('/api/auth/logout', {}, '', 'POST', desktop.access_token)
  expect(bearerLogout.status).toBe(200)
  expect(bearerLogout.headers.get('Set-Cookie')).toBeNull()
  expect((await f.call('/api/cp/me', undefined, '', 'GET', desktop.access_token)).status).toBe(401)
  // Valid, already-revoked, and expired browser cookies are cleared on same-origin logout.
  await logout(cookie)
  expect((await f.call('/api/cp/me', undefined, cookie)).status).toBe(401)
  await logout(cookie)
  const expired = await login('next@example.com')
  f.clock.now += 2592000
  await logout(expired)
})

it('publishes the configured desktop download URL only when present', async () => {
  const f = fixture()
  expect(await (await f.call('/api/cp/providers')).json()).not.toHaveProperty('desktop_download_url')
  f.env.DESKTOP_DOWNLOAD_URL = 'https://example.com/download'
  expect(await (await f.call('/api/cp/providers')).json()).toHaveProperty('desktop_download_url', f.env.DESKTOP_DOWNLOAD_URL)
})

it('returns only live pending grant details and limits lookups by account and IP', async () => {
  const f = fixture()
  const login = await f.verify(await f.challenge())
  const { account } = await login.json<{ account: { id: string } }>()
  const cookie = login.headers.get('Set-Cookie')!.split(';')[0]
  const grant = await f.call('/api/auth/device/start', {
    public_key: pub, device_id: 'vps', device_name: 'First VPS', platform: 'linux',
  })
  const { user_code, device_code } = await grant.json<{ user_code: string; device_code: string }>()
  const query = new URLSearchParams({ user_code: ' ' + user_code.slice(0, 4).toLowerCase() + '- ' + user_code.slice(4) })
  const path = '/api/auth/device/lookup?' + query
  const lookup = () => f.app.request(issuer + path, { headers: { Cookie: cookie, 'CF-Connecting-IP': '192.0.2.1' } }, f.env)
  expect((await f.call(path)).status).toBe(401)
  const r = await lookup()
  expect(r.status).toBe(200)
  expect(await r.json()).toEqual({
    user_code, status: 'pending', platform: 'linux', device_name: 'First VPS',
    created_at: f.clock.now, expires_at: f.clock.now + 600,
  })
  expect(f.env.EMAIL_IP_LIMIT.limit).toHaveBeenLastCalledWith({ key: 'device-lookup:' + account.id + ':192.0.2.1' })
  vi.mocked(f.env.EMAIL_IP_LIMIT.limit).mockResolvedValueOnce({ success: false })
  expect((await lookup()).status).toBe(429)
  f.clock.now += 600
  const expired = await lookup()
  expect(expired.status).toBe(404)
  expect(await expired.json()).toEqual({ error: 'INVALID_CODE', detail: 'INVALID_CODE' })
  f.clock.now -= 600
  expect((await f.call('/api/auth/device/approve', { user_code, decision: 'approve' }, cookie)).status).toBe(200)
  expect((await lookup()).status).toBe(404)
  const sig = base64(new Uint8Array(await crypto.subtle.sign('Ed25519', key.privateKey, utf8('pca-device-poll-v1:' + device_code))))
  const { access_token } = await (await f.call('/api/auth/device/token', { device_code, sig })).json<{ access_token: string }>()
  expect((await f.call(path, undefined, '', 'GET', access_token)).status).toBe(403)
})

it('allows passwordless demo alias login only when configured via env and never for link intent', async () => {
  const f = fixture()
  // 未配置 DEMO_LOGIN_ALIAS 时普通别名仍被拒
  expect((await f.call('/api/auth/email/send', { email: 'yingdian' })).status).toBe(400)
  f.env.DEMO_LOGIN_ALIAS = 'yingdian'
  f.env.DEMO_LOGIN_EMAIL = 'demo@example.com'
  const res = await f.call('/api/auth/email/send', { email: 'YingDian' })
  expect(res.status).toBe(200)
  const cookie = res.headers.get('Set-Cookie')
  expect(cookie).toContain('__Host-pca_session=')
  const body = await res.json<{ ok: boolean; direct_login: boolean; account: { contact_email: string }; access_token: string }>()
  expect(body.ok).toBe(true)
  expect(body.direct_login).toBe(true)
  expect(body.account.contact_email).toBe('demo@example.com')
  expect(f.mailer.messages).toHaveLength(0)
  // 已获得有效会话，可直接调 /api/cp/me
  expect((await f.call('/api/cp/me', undefined, cookie!.split(';')[0])).status).toBe(200)
  // link 意图绝不走免密分支
  expect((await f.call('/api/auth/email/send', { email: 'yingdian', intent: 'link' }, cookie!.split(';')[0])).status).toBe(400)
})

it('updates account display_name and safe image data-url avatar via PATCH /api/cp/me', async () => {
  const f = fixture()
  const ch = await f.challenge()
  const login = await f.verify({ email: ch.email, challenge_id: ch.challenge_id, code: ch.code })
  const cookie = login.headers.get('Set-Cookie')!.split(';')[0]
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const updated = await f.call('/api/cp/me', { display_name: '测试昵称', avatar: tinyPng }, cookie, 'PATCH')
  expect(updated.status).toBe(200)
  const body = await updated.json<{ account: { display_name: string; avatar: string | null } }>()
  expect(body.account.display_name).toBe('测试昵称')
  expect(body.account.avatar).toBe(tinyPng)
  // 清空头像
  const cleared = await f.call('/api/cp/me', { avatar: null }, cookie, 'PATCH')
  expect(cleared.status).toBe(200)
  expect((await cleared.json<{ account: { avatar: string | null } }>()).account.avatar).toBeNull()
  // 拒绝非法 SVG 与空白昵称
  expect((await f.call('/api/cp/me', { avatar: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }, cookie, 'PATCH')).status).toBe(400)
  expect((await f.call('/api/cp/me', { display_name: '   ' }, cookie, 'PATCH')).status).toBe(400)
})
