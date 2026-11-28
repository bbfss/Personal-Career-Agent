import { b64url, digest, utf8, hash, random } from '../jwt'
import { fail, required, type App, type Ctx } from './context'
import { issue } from './sessions'
export function loopback(uri: string) {
  const m = /^http:\/\/(127\.0\.0\.1|localhost):([1-9]\d{0,4})\/api\/account\/callback$/.exec(uri)
  if (!m || m[0] !== uri || Number(m[2]) > 65535) fail('INVALID_REDIRECT')
  return uri
}
export function appChallenge(ch: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(ch)) fail('INVALID_PKCE')
  return ch
}
export async function appRedirect(c: Ctx, id: string, uri: string, challenge: string, state: string) {
  const code = random(),
    now = c.get('now')
  await c
    .get('db')
    .run(
      'INSERT INTO app_codes(code_hash,account_id,code_challenge,redirect_uri,expires_at,created_at) VALUES(?,?,?,?,?,?)',
      await hash(code),
      id,
      challenge,
      loopback(uri),
      now + 60,
      now,
    )
  const url = new URL(uri)
  url.searchParams.set('code', code)
  url.searchParams.set('state', state)
  return c.redirect(url.href)
}
export function appPkce(app: App) {
  app.post('/api/auth/app/exchange', async (c) => {
    const b = await c.req.json(),
      now = c.get('now'),
      v = required(b.code_verifier)
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(v)) fail('INVALID_PKCE')
    const ch = b64url(await digest(utf8(v)))
    const [row] = await c
      .get('db')
      .rows<{
        account_id: string
      }>('UPDATE app_codes SET consumed_at=? WHERE consumed_at IS NULL AND expires_at>? AND code_hash=? AND redirect_uri=? AND code_challenge=? RETURNING account_id', now, now, await hash(required(b.code)), loopback(required(b.redirect_uri)), ch)
    if (!row) fail('INVALID_GRANT')
    return c.json(await issue(c, row.account_id, 'desktop', b.client_label))
  })
}
