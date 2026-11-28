import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { fail, jwtKey, required, type App, type Ctx } from './context'
import { sign, verify, hash, random } from '../jwt'
const cookie = '__Host-pca_session'
interface Session {
  id: string
  account_id: string
  reauth_at: number
  client_kind: string
  device_id: string | null
  endpoint_fp: string | null
}
export interface Identity {
  provider: string
  namespace: string
  subject: string
  email?: string
  union_id?: string
}
export async function session(c: Ctx, recent = false): Promise<Session> {
  const auth = c.req.header('Authorization'),
    db = c.get('db'),
    now = c.get('now')
  let row: Session | undefined
  if (auth?.startsWith('Bearer ')) {
    const claims = await verify(jwtKey(c), auth.slice(7), now)
    if (claims)
      [row] = await db.rows(
        'SELECT * FROM sessions WHERE id=? AND account_id=? AND revoked_at IS NULL AND expires_at>?',
        claims.sid,
        claims.sub,
        now,
      )
  } else if (!auth) {
    const token = getCookie(c, cookie)
    if (token)
      [row] = await db.rows(
        "SELECT * FROM sessions WHERE refresh_hash=? AND client_kind='web' AND revoked_at IS NULL AND expires_at>?",
        await hash(token),
        now,
      )
  }
  if (!row) fail('UNAUTHORIZED', 401)
  if (recent && row.reauth_at + 300 <= now) fail('REAUTH_REQUIRED', 403)
  return row
}
export async function identityAccount(
  c: Ctx,
  i: Identity,
  link: string | null,
  linkVerified = false,
) {
  const db = c.get('db'),
    now = c.get('now')
  if (link && !linkVerified && (await session(c, true)).account_id !== link)
    fail('ACCOUNT_MISMATCH', 403)
  const lookup = async () =>
    (
      await db.rows<{ account_id: string }>(
        'SELECT account_id FROM identities WHERE provider=? AND namespace=? AND subject=?',
        i.provider,
        i.namespace,
        i.subject,
      )
    )[0]?.account_id
  const id = await lookup()
  if (id) {
    if (link && link !== id) fail('IDENTITY_IN_USE', 409)
    return id
  }
  const account = link ?? crypto.randomUUID(),
    email = i.email?.trim().toLowerCase() ?? null
  try {
    await db.batch([
      ...(!link
        ? [
            [
              'INSERT INTO accounts VALUES(?,?,?,?,?)',
              account,
              email ?? i.provider,
              email,
              now,
              now,
            ] as import('../db').Query,
          ]
        : []),
      [
        'INSERT INTO identities(id,account_id,provider,namespace,subject,union_id,email,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
        crypto.randomUUID(),
        account,
        i.provider,
        i.namespace,
        i.subject,
        i.union_id ?? null,
        email,
        email ? now : null,
        now,
      ],
    ])
  } catch (e) {
    const existing = await lookup()
    if (existing && (!link || link === existing)) return existing
    if (existing) fail('IDENTITY_IN_USE', 409)
    if (email && (await db.rows('SELECT id FROM accounts WHERE contact_email=?', email)).length)
      fail('EMAIL_EXISTS_USE_EXISTING_LOGIN', 409)
    throw e
  }
  if (link && email) await syncContactEmail(db, account, now, false)
  return account
}
async function syncContactEmail(
  db: import('../db').Db,
  accountId: string,
  now: number,
  overwrite: boolean,
) {
  const [next] = await db.rows<{ email: string }>(
    "SELECT email FROM identities WHERE account_id=? AND email IS NOT NULL AND email_verified_at IS NOT NULL ORDER BY (provider='email') DESC, created_at ASC LIMIT 1",
    accountId,
  )
  const target = next?.email ?? null
  try {
    await db.run(
      overwrite
        ? 'UPDATE accounts SET contact_email=?,updated_at=? WHERE id=?'
        : 'UPDATE accounts SET contact_email=?,updated_at=? WHERE id=? AND contact_email IS NULL',
      target,
      now,
      accountId,
    )
  } catch {
    // Another account already claims that contact_email; keep contact_email nullable rather than failing unlink/link.
    if (overwrite) {
      await db.run('UPDATE accounts SET contact_email=NULL,updated_at=? WHERE id=?', now, accountId)
    }
  }
}
export const accountFor = async (c: Ctx, id: string) =>
  (
    await c
      .get('db')
      .rows('SELECT id,display_name,contact_email,created_at FROM accounts WHERE id=?', id)
  )[0]
export async function issue(
  c: Ctx,
  id: string,
  kind: 'web' | 'desktop' | 'device',
  label: string = kind,
  device: string | null = null,
  endpointFp: string | null = null,
) {
  const now = c.get('now'),
    sid = crypto.randomUUID(),
    refresh = random()
  const access = await sign(jwtKey(c), id, sid, now)
  await c
    .get('db')
    .run(
      'INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,device_id,endpoint_fp,reauth_at,expires_at,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      sid,
      id,
      await hash(refresh),
      kind,
      label,
      device,
      endpointFp,
      // A device grant proves possession of the device key, not fresh account authentication.
      kind === 'device' ? 0 : now,
      now + 2592000,
      now,
      now,
    )
  const account = await accountFor(c, id)
  if (kind === 'web') {
    setCookie(c, cookie, refresh, {
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: 2592000,
    })
    return { account }
  }
  return { account, access_token: access, refresh_token: refresh, expires_in: 900 }
}
export function sessions(app: App) {
  app.get('/api/cp/me', async (c) => {
    const { account_id } = await session(c)
    const identities = await c
      .get('db')
      .rows(
        "SELECT id,provider,substr(subject,1,2)||'***' AS subject_masked,email,created_at FROM identities WHERE account_id=?",
        account_id,
      )
    return c.json({ account: await accountFor(c, account_id), identities })
  })
  app.delete('/api/auth/identities/:id', async (c) => {
    const { account_id } = await session(c, true),
      db = c.get('db'),
      id = c.req.param('id')
    if (
      !(await db.run(
        'DELETE FROM identities WHERE id=? AND account_id=? AND (SELECT count(*) FROM identities WHERE account_id=?)>1',
        id,
        account_id,
        account_id,
      ))
    ) {
      if (
        (await db.rows('SELECT id FROM identities WHERE id=? AND account_id=?', id, account_id)).length
      )
        fail('LAST_IDENTITY', 409)
      fail('NOT_FOUND', 404)
    }
    await syncContactEmail(db, account_id, c.get('now'), true)
    return c.json({ ok: true })
  })
  app.post('/api/auth/refresh', async (c) => {
    const token = random(),
      now = c.get('now')
    const [s] = await c
      .get('db')
      .rows<Session>(
        "UPDATE sessions SET refresh_hash=?,last_used_at=? WHERE refresh_hash=? AND revoked_at IS NULL AND expires_at>? AND client_kind!='web' RETURNING *",
        await hash(token),
        now,
        await hash(required((await c.req.json()).refresh_token)),
        now,
      )
    if (!s) fail('INVALID_REFRESH', 401)
    return c.json({
      access_token: await sign(jwtKey(c), s.account_id, s.id, now),
      refresh_token: token,
      expires_in: 900,
    })
  })
  app.post('/api/auth/logout', async (c) => {
    const s = await session(c)
    await c.get('db').run('UPDATE sessions SET revoked_at=? WHERE id=?', c.get('now'), s.id)
    deleteCookie(c, cookie, { path: '/', secure: true })
    return c.json({ ok: true })
  })
}
