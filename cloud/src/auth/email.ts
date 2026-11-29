import { fail, required, type App, type Ctx } from './context'
import { identityAccount, issue, session } from './sessions'
import { utf8, hex } from '../jwt'
import { ResendMailer } from '../mailer'
export const emailEnabled = (c: Ctx) =>
  !!(
    c.env.OTP_SECRET &&
    c.env.EMAIL_IP_LIMIT &&
    (c.get('deps').mailer || (c.env.RESEND_API_KEY && c.env.EMAIL_FROM))
  )
async function mac(secret: string, message: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    utf8(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8(message))))
}
function normalize(input: unknown) {
  const email = required(input).trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('INVALID_EMAIL')
  return email
}
export function emailRoutes(app: App) {
  app.post('/api/auth/email/send', async (c) => {
    if (!emailEnabled(c)) fail('PROVIDER_DISABLED', 503)
    const body = await c.req.json(),
      raw = required(body.email).trim().toLowerCase(),
      intent = body.intent ?? 'login'
    if (!['login', 'link'].includes(intent)) fail('INVALID_INTENT')
    const demoAlias = c.env.DEMO_LOGIN_ALIAS?.trim().toLowerCase()
    const demoEmailRaw = c.env.DEMO_LOGIN_EMAIL?.trim()
    if (intent === 'login' && demoAlias && demoEmailRaw && raw === demoAlias) {
      if (
        !(await c.env.EMAIL_IP_LIMIT.limit({ key: c.req.header('CF-Connecting-IP') ?? 'unknown' })).success
      )
        fail('RATE_LIMIT', 429)
      const demoEmail = normalize(demoEmailRaw)
      const account = await identityAccount(
        c,
        { provider: 'email', namespace: 'email', subject: demoEmail, email: demoEmail },
        null,
      )
      const result = await issue(c, account, body.client_kind === 'desktop' ? 'desktop' : 'web')
      return c.json({ ok: true, direct_login: true, ...result, session_token: result.access_token })
    }
    const email = normalize(raw)
    const account = intent === 'link' ? (await session(c, true)).account_id : null
    if (
      !(await c.env.EMAIL_IP_LIMIT.limit({ key: c.req.header('CF-Connecting-IP') ?? 'unknown' })).success
    )
      fail('RATE_LIMIT', 429)
    const id = crypto.randomUUID(),
      now = c.get('now')
    let n: number
    do {
      n = crypto.getRandomValues(new Uint32Array(1))[0]
    } while (n >= 4200000000)
    const code = String(n % 100000000).padStart(8, '0')
    const hash = await mac(c.env.OTP_SECRET, [id, email, code].join(':'))
    const [inserted] = await c.get('db').batch([
      [
        `INSERT INTO email_challenges(id,email,code_hash,intent,account_id,expires_at,created_at)
        SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM email_challenges WHERE email=? AND created_at>?)
        AND (SELECT COUNT(*) FROM email_challenges WHERE email=? AND created_at>?)<5`,
        id,
        email,
        hash,
        intent,
        account,
        now + 300,
        now,
        email,
        now - 60,
        email,
        now - 3600,
      ],
      [
        'UPDATE email_challenges SET consumed_at=? WHERE email=? AND id!=? AND consumed_at IS NULL AND EXISTS(SELECT 1 FROM email_challenges WHERE id=?)',
        now,
        email,
        id,
        id,
      ],
    ])
    if (!inserted) fail('RATE_LIMIT', 429)
    await (c.get('deps').mailer ?? new ResendMailer(c.env.RESEND_API_KEY, c.env.EMAIL_FROM)).send(
      email,
      code,
    )
    return c.json({ ok: true, challenge_id: id, expires_in: 300, cooldown: 60 })
  })
  app.post('/api/auth/email/verify', async (c) => {
    if (!emailEnabled(c)) fail('PROVIDER_DISABLED', 503)
    const b = await c.req.json(),
      email = normalize(b.email),
      id = required(b.challenge_id),
      now = c.get('now')
    const hash = await mac(c.env.OTP_SECRET, [id, email, required(b.code)].join(':'))
    const [row] = await c.get('db').rows<{ consumed_at: number | null; account_id: string | null }>(
      `UPDATE email_challenges SET attempts=attempts+1,consumed_at=CASE WHEN code_hash=? THEN ? END
      WHERE id=? AND email=? AND consumed_at IS NULL AND attempts<max_attempts AND expires_at>? RETURNING consumed_at,account_id`,
      hash,
      now,
      id,
      email,
      now,
    )
    if (row?.consumed_at == null) fail('INVALID_CODE')
    const account = await identityAccount(
      c,
      { provider: 'email', namespace: 'email', subject: email, email },
      row.account_id,
    )
    const result = await issue(c, account, b.client_kind === 'desktop' ? 'desktop' : 'web')
    return c.json({ ...result, session_token: result.access_token })
  })
}
