import { decode, hash, proof, proofBytes, random, utf8 } from '../jwt'
import { binary, fail, kind, notify, required, type App, type Ctx } from './context'
import { issue } from './sessions'
import { fingerprint } from '../directory/devices'
import { activeFleetState, fleetHead, locationOf, type ActiveMember } from '../fleet/routes'

function normalizeEmail(input: unknown) {
  const email = required(input).trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('INVALID_EMAIL')
  return email
}

async function countOnlineApprovers(
  c: Ctx,
  accountId: string,
  members: Map<string, ActiveMember>,
): Promise<number | null> {
  const lookup = c.get('deps').onlineEndpoints
  if (!lookup) return null
  try {
    const online = await lookup(accountId)
    let count = 0
    for (const m of members.values()) {
      if (!m.scopes.includes('operate') || m.targets !== '*') continue
      if (online.has(await fingerprint(m.public_key))) count++
    }
    return count
  } catch {
    return null
  }
}

interface PushRequestRow {
  id: string
  account_id: string
  public_key: string
  kind: 'device' | 'client'
  device_id: string | null
  name: string
  head_seq: number
  head_hash: string
  approver_public_key: string | null
  challenge_nonce: string | null
  challenge_mode: string | null
  verify_attempts: number
  response_proof_json: string | null
  status: string
  expires_at: number
  updated_at: number
  poll_token_hash: string | null
  join_mac: string | null
  auto_eligible: number
  claimed_at: number | null
}

/**
 * 第三种登录方式：已登录设备远程推送批准登录（Push Login）
 * 复用现有 Fleet 信任链 + 6 位验证码（pin6）协议：
 * 1. 未登录新设备输入邮箱发起请求 -> 向账号下在线已登录设备推送右上角审批弹窗；
 * 2. 已登录设备点击「批准」生成 6 位码（challenge_mode = pin6）；
 * 3. 新设备输入 6 位码提交 Ed25519 签名证明（/respond）；
 * 4. 已登录设备验签通过并签发 op="add" 写入信任链后，新设备凭 poll_token + Ed25519 签名换取会话（/claim），一步完成登录与入组；
 * 5. 新设备中途点击返回或关闭页面时，通过 /cancel 主动撤销待批申请，立即消掉已登录设备上的弹窗。
 */
export function pushLoginRoutes(app: App) {
  app.post('/api/auth/push/start', async (c) => {
    if (!c.env.EMAIL_IP_LIMIT) fail('PROVIDER_DISABLED', 503)
    const b = await c.req.json(),
      now = c.get('now'),
      db = c.get('db')
    const email = normalizeEmail(b.email)
    const pub = binary(b.public_key, 32)
    const epKind = kind(b.kind ?? 'client')
    const deviceId = epKind === 'device' ? required(b.device_id) : null
    const name = required(b.name).trim().slice(0, 60)
    const platform = required(b.platform).trim().slice(0, 32)
    if (!name || !platform) fail('INVALID_REQUEST')

    const ip = c.req.header('CF-Connecting-IP') ?? 'unknown'
    const rl = await c.env.EMAIL_IP_LIMIT.limit({ key: 'push-start:' + ip })
    if (!rl.success) fail('RATE_LIMIT', 429)

    const [acct] = await db.rows<{ id: string; push_login_enabled?: number }>(
      `SELECT a.id, a.push_login_enabled FROM accounts a
       WHERE a.contact_email = ?
          OR EXISTS (
            SELECT 1 FROM identities i
            WHERE i.account_id = a.id AND i.email = ? AND i.email_verified_at IS NOT NULL
          )
       LIMIT 1`,
      email,
      email,
    )
    if (!acct) fail('NO_TRUSTED_DEVICE', 404)
    if (acct.push_login_enabled === 0) fail('PUSH_LOGIN_DISABLED', 403)

    const { head_seq, head_hash } = await fleetHead(c, acct.id)
    if (head_seq < 0 || !head_hash) fail('NO_TRUSTED_DEVICE', 404)

    const { members } = await activeFleetState(c, acct.id)
    const hasApprover = [...members.values()].some(
      (m) => m.scopes.includes('operate') && m.targets === '*',
    )
    if (!hasApprover) fail('NO_TRUSTED_DEVICE', 404)

    if (
      members.has(pub) ||
      (deviceId && [...members.values()].some((m) => m.device_id && m.device_id === deviceId))
    ) {
      fail('DEVICE_ALREADY_ENROLLED', 409)
    }

    const [recent] = await db.rows<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM enroll_requests
       WHERE account_id=? AND poll_token_hash IS NOT NULL AND join_mac IS NULL AND status!='denied' AND created_at>?`,
      acct.id,
      now - 600,
    )
    if ((recent?.cnt ?? 0) >= 10) fail('RATE_LIMIT', 429)

    const id = crypto.randomUUID()
    const pollToken = random()
    const pollTokenHash = await hash(pollToken)
    const fp = await fingerprint(pub)
    const location = locationOf(c)

    await db.run(
      `INSERT INTO enroll_requests(
        id,account_id,public_key,endpoint_fp,kind,device_id,name,platform,
        head_seq,head_hash,status,expires_at,created_at,updated_at,
        approver_public_key,join_mac,poll_token_hash,location_json,auto_eligible,supports_pin6
      ) VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,NULL,NULL,?,?,0,1)`,
      id,
      acct.id,
      pub,
      fp,
      epKind,
      deviceId,
      name,
      platform,
      head_seq,
      head_hash,
      now + 300,
      now,
      now,
      pollTokenHash,
      location ? JSON.stringify(location) : null,
    )

    // 同一账号同一公钥重新发起时，作废之前的 pending 请求避免重复弹窗
    await db.run(
      "UPDATE enroll_requests SET status='expired',updated_at=? WHERE account_id=? AND public_key=? AND status='pending' AND id!=?",
      now,
      acct.id,
      pub,
      id,
    )

    await notify(c, acct.id, {
      type: 'fleet.enroll_request',
      t: 'fleet.enroll_request',
      request_id: id,
      location,
      auto_eligible: false,
      supports_pin6: true,
      public_key: pub,
      head_seq,
      head_hash,
    })

    const approversOnline = await countOnlineApprovers(c, acct.id, members)

    return c.json({
      request_id: id,
      poll_token: pollToken,
      expires_at: now + 300,
      head_seq,
      head_hash,
      approvers_online: approversOnline,
    })
  })

  app.post('/api/auth/push/status', async (c) => {
    const b = await c.req.json(),
      now = c.get('now'),
      db = c.get('db')
    const id = required(b.request_id)
    const pollHash = await hash(required(b.poll_token))
    const [row] = await db.rows<PushRequestRow>(
      'SELECT * FROM enroll_requests WHERE id=? AND poll_token_hash=? AND join_mac IS NULL AND auto_eligible=0',
      id,
      pollHash,
    )
    if (!row) fail('INVALID_PUSH_SESSION', 404)
    const effectiveStatus = row.status === 'pending' && row.expires_at <= now ? 'expired' : row.status
    let approversOnline: number | null = null
    if (effectiveStatus === 'pending' && !row.challenge_nonce) {
      const { members } = await activeFleetState(c, row.account_id)
      approversOnline = await countOnlineApprovers(c, row.account_id, members)
    }
    return c.json({
      status: effectiveStatus,
      expires_at: row.expires_at,
      head_seq: row.head_seq,
      head_hash: row.head_hash,
      challenge_nonce: row.challenge_nonce,
      challenge_mode: row.challenge_mode,
      approver_public_key: row.approver_public_key,
      verify_attempts: row.verify_attempts ?? 0,
      response_pending: row.response_proof_json !== null,
      approvers_online: approversOnline,
    })
  })

  app.post('/api/auth/push/cancel', async (c) => {
    const b = await c.req.json(),
      now = c.get('now'),
      db = c.get('db')
    const id = required(b.request_id)
    const pollHash = await hash(required(b.poll_token))
    const [row] = await db.rows<{ account_id: string }>(
      `UPDATE enroll_requests SET status='expired',updated_at=?
       WHERE id=? AND poll_token_hash=? AND join_mac IS NULL AND auto_eligible=0 AND status='pending'
       RETURNING account_id`,
      now,
      id,
      pollHash,
    )
    if (row) {
      await notify(c, row.account_id, {
        type: 'fleet.enroll_resolved',
        t: 'fleet.enroll_resolved',
        request_id: id,
        status: 'cancelled',
      })
    }
    return c.json({ ok: true, cancelled: !!row })
  })

  app.post('/api/auth/push/respond', async (c) => {
    const b = await c.req.json(),
      now = c.get('now'),
      db = c.get('db')
    const id = required(b.request_id)
    const pollHash = await hash(required(b.poll_token))
    const pin_tag = binary(b.pin_tag, 32)
    const sig = binary(b.sig, 64)
    if (!Number.isSafeInteger(b.attempt) || b.attempt < 1 || b.attempt > 3) fail('INVALID_ATTEMPT')

    const where =
      "id=? AND poll_token_hash=? AND join_mac IS NULL AND auto_eligible=0 AND status='pending' AND expires_at>? AND challenge_nonce IS NOT NULL AND challenge_mode='pin6'"
    const [row] = await db.rows<PushRequestRow>(
      'SELECT * FROM enroll_requests WHERE ' + where,
      id,
      pollHash,
      now,
    )
    if (!row || !row.challenge_nonce || !row.approver_public_key) fail('REQUEST_UNAVAILABLE', 409)
    if (row.verify_attempts >= 3) fail('TOO_MANY_ATTEMPTS', 429)
    if (row.response_proof_json !== null) fail('RESPONSE_PENDING', 409)
    const attempt = row.verify_attempts + 1
    if (b.attempt !== attempt) fail('ATTEMPT_MISMATCH', 409)

    if (
      !(await proofBytes(
        row.public_key,
        sig,
        Uint8Array.from([
          ...utf8('pca-enroll-pin6-sig-v1:'),
          ...utf8(id),
          58,
          ...decode(row.challenge_nonce),
          58,
          ...utf8(String(attempt)),
          58,
          ...decode(pin_tag),
        ]),
      ))
    ) {
      fail('INVALID_SIGNATURE', 403)
    }

    if (
      !(await db.run(
        'UPDATE enroll_requests SET verify_attempts=verify_attempts+1,response_proof_json=?,updated_at=? WHERE ' +
          where +
          ' AND verify_attempts=? AND verify_attempts<3 AND response_proof_json IS NULL',
        JSON.stringify({ pin_tag, sig, attempt }),
        now,
        id,
        pollHash,
        now,
        row.verify_attempts,
      ))
    ) {
      fail('REQUEST_UNAVAILABLE', 409)
    }

    await notify(c, row.account_id, {
      type: 'fleet.enroll_response',
      t: 'fleet.enroll_response',
      request_id: id,
      approver_public_key: row.approver_public_key,
      pin_tag,
      sig,
      attempt,
    })

    return c.json({ ok: true, attempt })
  })

  app.post('/api/auth/push/claim', async (c) => {
    const b = await c.req.json(),
      now = c.get('now'),
      db = c.get('db')
    const id = required(b.request_id)
    const pollHash = await hash(required(b.poll_token))
    const [row] = await db.rows<PushRequestRow>(
      'SELECT * FROM enroll_requests WHERE id=? AND poll_token_hash=? AND join_mac IS NULL AND auto_eligible=0',
      id,
      pollHash,
    )
    if (!row) fail('UNAUTHORIZED', 401)
    if (!(await proof(row.public_key, b.sig, 'pca-push-claim-v1:' + id))) fail('UNAUTHORIZED', 401)
    // 临近 5 分钟才批准时，允许在批准后 120 秒内完成认领
    const claimDeadline = row.status === 'approved' ? Math.max(row.expires_at, row.updated_at + 120) : row.expires_at
    if (row.claimed_at !== null || claimDeadline <= now) fail('expired_token')
    if (row.status === 'denied') fail('access_denied', 403)
    if (row.status === 'pending') fail('authorization_pending')
    if (row.status !== 'approved') fail('expired_token')

    const { members } = await activeFleetState(c, row.account_id)
    if (!members.has(row.public_key)) fail('access_denied', 403)

    const claimed = await db.run(
      "UPDATE enroll_requests SET claimed_at=? WHERE id=? AND status='approved' AND claimed_at IS NULL",
      now,
      id,
    )
    if (!claimed) fail('expired_token')

    const sessionKind = row.kind === 'device' ? 'desktop' : 'web'
    // 远程批准登录签发的会话 reauth_at=0，敏感账号修改（如绑定/解绑登录方式）仍需重新认证
    const result = await issue(
      c,
      row.account_id,
      sessionKind,
      row.name,
      row.device_id,
      await fingerprint(row.public_key),
      0,
    )
    return c.json({
      ok: true,
      ...result,
      ...('access_token' in result ? { session_token: result.access_token } : {}),
    })
  })
}
