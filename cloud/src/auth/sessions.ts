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
  key_bound_at?: number | null
}
export interface Identity {
  provider: string
  namespace: string
  subject: string
  email?: string
  union_id?: string
}
export async function webSession(c: Ctx): Promise<Session | undefined> {
  if (c.req.raw.headers.has('Authorization')) return
  const token = getCookie(c, cookie)
  if (!token) return
  const [row] = await c.get('db').rows<Session>(
    "SELECT * FROM sessions WHERE refresh_hash=? AND client_kind='web' AND revoked_at IS NULL AND expires_at>?",
    await hash(token), c.get('now'),
  )
  return row
}
async function findSession(c: Ctx): Promise<Session | undefined> {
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
  } else if (auth === undefined) return webSession(c)
  return row
}
export async function session(c: Ctx, recent = false): Promise<Session> {
  const row = await findSession(c), now = c.get('now')
  if (!row) fail('UNAUTHORIZED', 401)
  if (recent && row.reauth_at + 300 <= now) fail('REAUTH_REQUIRED', 403)
  return row
}
function syncContactEmailQuery(
  accountId: string,
  now: number,
  overwrite: boolean,
  onlyIfChanged = false,
): import('../db').Query {
  return [
    `UPDATE accounts
     SET contact_email=(
       SELECT i.email FROM identities i
       WHERE i.account_id=accounts.id
         AND i.email IS NOT NULL
         AND i.email_verified_at IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM accounts other WHERE other.contact_email=i.email AND other.id!=accounts.id)
       ORDER BY (i.provider='email') DESC, i.created_at ASC
       LIMIT 1
     ), updated_at=?
     WHERE id=?` +
      (overwrite ? '' : ' AND contact_email IS NULL') +
      (onlyIfChanged ? ' AND changes()=1' : ''),
    now,
    accountId,
  ]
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
  const email = i.email?.trim().toLowerCase() ?? null
  if (id) {
    if (link && link !== id) fail('IDENTITY_IN_USE', 409)
    if (i.provider === 'google') {
      await db.batch([
        [
          'UPDATE identities SET email=?,email_verified_at=? WHERE provider=? AND namespace=? AND subject=?',
          email,
          email ? now : null,
          i.provider,
          i.namespace,
          i.subject,
        ],
        syncContactEmailQuery(id, now, true),
      ])
    }
    return id
  }
  const account = link ?? crypto.randomUUID()
  try {
    await db.batch([
      ...(!link
        ? [
            [
              'INSERT INTO accounts(id,display_name,contact_email,created_at,updated_at) VALUES(?,?,?,?,?)',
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
      ...(link && email ? [syncContactEmailQuery(account, now, false)] : []),
    ])
  } catch (e) {
    const existing = await lookup()
    if (existing && (!link || link === existing)) return existing
    if (existing) fail('IDENTITY_IN_USE', 409)
    if (email && (await db.rows('SELECT id FROM accounts WHERE contact_email=?', email)).length)
      fail('EMAIL_EXISTS_USE_EXISTING_LOGIN', 409)
    throw e
  }
  return account
}
export const accountFor = async (c: Ctx, id: string) => {
  const row = (
    await c
      .get('db')
      .rows<{
        id: string
        display_name: string
        contact_email: string | null
        avatar: string | null
        push_login_enabled?: number
        created_at: number
      }>('SELECT id,display_name,contact_email,avatar,push_login_enabled,created_at FROM accounts WHERE id=?', id)
  )[0]
  return row ? { ...row, push_login_enabled: row.push_login_enabled !== 0 } : undefined
}
export async function issue(
  c: Ctx,
  id: string,
  kind: 'web' | 'desktop' | 'device',
  label: string = kind,
  device: string | null = null,
  endpointFp: string | null = null,
  reauthAt?: number,
) {
  const now = c.get('now'),
    sid = crypto.randomUUID(),
    refresh = random()
  const access = await sign(jwtKey(c), id, sid, now)
  const resolvedReauthAt = reauthAt ?? (kind === 'device' ? 0 : now)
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
      // A device grant or push-login grant proves possession of a device key, not fresh account re-authentication.
      resolvedReauthAt,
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
  app.patch('/api/cp/me', async (c) => {
    const { account_id } = await session(c)
    const body = await c.req
      .json<{ display_name?: unknown; avatar?: unknown; push_login_enabled?: unknown }>()
      .catch(() => ({} as Record<string, unknown>))
    const sets: string[] = []
    const params: unknown[] = []
    let disablePendingPush = false
    if ('display_name' in body) {
      if (typeof body.display_name !== 'string') fail('INVALID_DISPLAY_NAME', 400)
      const cleaned = body.display_name.normalize('NFC').replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim()
      if (!cleaned || cleaned.length > 40) fail('INVALID_DISPLAY_NAME', 400)
      sets.push('display_name=?')
      params.push(cleaned)
    }
    if ('avatar' in body) {
      if (body.avatar === null || body.avatar === '') {
        sets.push('avatar=NULL')
      } else if (typeof body.avatar === 'string') {
        const raw = body.avatar.trim()
        if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(raw) || raw.length > 96_000) {
          fail('INVALID_AVATAR', 400)
        }
        sets.push('avatar=?')
        params.push(raw)
      } else {
        fail('INVALID_AVATAR', 400)
      }
    }
    if ('push_login_enabled' in body) {
      if (typeof body.push_login_enabled !== 'boolean') fail('INVALID_REQUEST', 400)
      sets.push('push_login_enabled=?')
      params.push(body.push_login_enabled ? 1 : 0)
      if (!body.push_login_enabled) disablePendingPush = true
    }
    if (sets.length) {
      sets.push('updated_at=?')
      params.push(c.get('now'), account_id)
      await c.get('db').run(`UPDATE accounts SET ${sets.join(',')} WHERE id=?`, ...params)
    }
    if (disablePendingPush) {
      await c
        .get('db')
        .run(
          "UPDATE enroll_requests SET status='expired',updated_at=? WHERE account_id=? AND poll_token_hash IS NOT NULL AND status IN ('pending','challenged')",
          c.get('now'),
          account_id,
        )
    }
    return c.json({ account: await accountFor(c, account_id) })
  })
  app.delete('/api/auth/identities/:id', async (c) => {
    const { account_id } = await session(c, true),
      db = c.get('db'),
      id = c.req.param('id'),
      now = c.get('now')
    const [deleted] = await db.batch([
      [
        'DELETE FROM identities WHERE id=? AND account_id=? AND (SELECT count(*) FROM identities WHERE account_id=?)>1',
        id,
        account_id,
        account_id,
      ],
      syncContactEmailQuery(account_id, now, true, true),
    ])
    if (!deleted) {
      if (
        (await db.rows('SELECT id FROM identities WHERE id=? AND account_id=?', id, account_id)).length
      )
        fail('LAST_IDENTITY', 409)
      fail('NOT_FOUND', 404)
    }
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
    const s = await findSession(c)
    if (!s && c.req.raw.headers.has('Authorization')) fail('UNAUTHORIZED', 401)
    if (s) await c.get('db').run('UPDATE sessions SET revoked_at=? WHERE id=?', c.get('now'), s.id)
    if (!c.req.raw.headers.has('Authorization') && getCookie(c, cookie) !== undefined)
      deleteCookie(c, cookie, { path: '/', secure: true })
    return c.json({ ok: true })
  })
}
