import { issuer, random, hash, proof } from '../jwt'
import { binary, fail, required, type App } from './context'
import { fingerprint } from '../directory/devices'
import { issue, session } from './sessions'
interface Grant {
  status: string
  account_id: string
  public_key: string
  device_id: string
  device_name: string
  expires_at: number
  last_poll_at: number | null
  interval_sec: number
}
export function deviceCodes(app: App) {
  app.post('/api/auth/device/start', async (c) => {
    const b = await c.req.json(),
      now = c.get('now'),
      device_code = random()
    const user_code = Array.from(
      crypto.getRandomValues(new Uint8Array(8)),
      (v) => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[v % 32],
    ).join('')
    await c.get('db').run(
      `INSERT INTO device_auth_codes(device_code_hash,user_code,status,device_id,device_name,platform,public_key,expires_at,created_at)
      VALUES(?,?,'pending',?,?,?,?,?,?)`,
      await hash(device_code),
      user_code,
      required(b.device_id),
      required(b.device_name),
      required(b.platform),
      binary(b.public_key, 32),
      now + 600,
      now,
    )
    const verification_uri = issuer + '/#/account'
    return c.json({
      device_code,
      user_code,
      verification_uri,
      verification_uri_complete: issuer + '/?user_code=' + encodeURIComponent(user_code) + '#/account',
      expires_in: 600,
      interval: 5,
    })
  })
  app.get('/api/auth/device/lookup', async (c) => {
    const s = await session(c)
    if (s.client_kind === 'device') fail('FORBIDDEN', 403)
    const key = 'device-lookup:' + s.account_id + ':' + (c.req.header('CF-Connecting-IP') ?? 'unknown')
    if (!(await c.env.EMAIL_IP_LIMIT.limit({ key })).success) fail('RATE_LIMIT', 429)
    const code = (c.req.query('user_code') ?? '').trim().toUpperCase().replace(/[^0-9A-Z]/g, '')
    const [grant] = await c.get('db').rows(
      "SELECT user_code,device_name,platform,created_at,expires_at,status FROM device_auth_codes WHERE user_code=? AND status='pending' AND expires_at>?",
      code, c.get('now'),
    )
    if (!grant) fail('INVALID_CODE', 404)
    return c.json(grant)
  })
  app.post('/api/auth/device/approve', async (c) => {
    const s = await session(c),
      b = await c.req.json(),
      now = c.get('now')
    if (s.client_kind === 'device') fail('FORBIDDEN', 403)
    if (b.decision !== 'approve' && b.decision !== 'deny') fail('INVALID_DECISION')
    if (
      !(await c
        .get('db')
        .run(
          "UPDATE device_auth_codes SET account_id=?,status=?,approved_at=? WHERE user_code=? AND status='pending' AND expires_at>?",
          s.account_id,
          b.decision === 'approve' ? 'approved' : 'denied',
          now,
          required(b.user_code),
          now,
        ))
    )
      fail('expired_token')
    return c.json({ ok: true })
  })
  app.post('/api/auth/device/token', async (c) => {
    const b = await c.req.json(),
      code = required(b.device_code),
      key = await hash(code),
      now = c.get('now'),
      db = c.get('db')
    const [g] = await db.rows<Grant>('SELECT * FROM device_auth_codes WHERE device_code_hash=?', key)
    if (!g || g.expires_at <= now || g.status === 'consumed') fail('expired_token')
    if (g.status === 'denied') fail('access_denied')
    if (!(await proof(g.public_key, b.sig, 'pca-device-poll-v1:' + code))) fail('invalid_grant')
    if (
      await db.run(
        "UPDATE device_auth_codes SET interval_sec=interval_sec+5,last_poll_at=? WHERE device_code_hash=? AND status IN ('pending','approved') AND last_poll_at+interval_sec>?",
        now,
        key,
        now,
      )
    )
      fail('slow_down')
    if (
      await db.run(
        "UPDATE device_auth_codes SET last_poll_at=? WHERE device_code_hash=? AND status='pending' AND (last_poll_at IS NULL OR last_poll_at+interval_sec<=?)",
        now,
        key,
        now,
      )
    )
      fail('authorization_pending')
    const [approved] = await db.rows<Grant>(
      "UPDATE device_auth_codes SET status='consumed' WHERE device_code_hash=? AND status='approved' AND expires_at>? AND (last_poll_at IS NULL OR last_poll_at+interval_sec<=?) RETURNING *",
      key,
      now,
      now,
    )
    if (!approved) fail('invalid_grant')
    return c.json(
      await issue(
        c,
        approved.account_id,
        'device',
        approved.device_name,
        approved.device_id,
        await fingerprint(approved.public_key),
      ),
    )
  })
}
