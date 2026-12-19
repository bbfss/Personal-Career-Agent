import {
  DOMAIN_REMOVAL_PROOF,
  DOMAIN_SESSION_REVOKE,
  jcsDumps,
  type EnrollLocation,
  type FleetEntryBody,
} from '../../../web/src/core/cp-types'
import { hash, base64, decode, proof, proofBytes, random, utf8 } from '../jwt'
import { binary, evict, fail, kind, notify, required, type App, type Ctx } from '../auth/context'
import { fingerprint, tabFingerprint } from '../directory/devices'
import { issue, session } from '../auth/sessions'
import type { Query } from '../db'
import { ResendMailer } from '../mailer'
const log = '/api/cp/fleet/log',
  requests = '/api/cp/fleet/requests'
export const fleetHead = async (c: Ctx, id: string) =>
  (
    await c
      .get('db')
      .rows<{
        head_seq: number
        head_hash: string
      }>('SELECT seq head_seq,hash head_hash FROM fleet_entries WHERE account_id=? ORDER BY seq DESC LIMIT 1', id)
  )[0] ?? { head_seq: -1, head_hash: '' }
const conflict = async (c: Ctx, id: string) =>
  c.json({ detail: 'HEAD_CONFLICT', ...(await fleetHead(c, id)) }, 409)

export interface ActiveMember {
  public_key: string
  scopes: ('read' | 'operate')[]
  targets: '*' | string[]
  device_id?: string | null
  kind: 'device' | 'client'
  label: string
  platform: string
}

export async function activeFleetState(c: Ctx, accountId: string, beforeSeq?: number) {
  const prior = await c
    .get('db')
    .rows<{ body_jcs: string; created_at: number }>(
      beforeSeq === undefined
        ? 'SELECT body_jcs,created_at FROM fleet_entries WHERE account_id=? ORDER BY seq ASC'
        : 'SELECT body_jcs,created_at FROM fleet_entries WHERE account_id=? AND seq<? ORDER BY seq ASC',
      ...(beforeSeq === undefined ? [accountId] : [accountId, beforeSeq]),
    )
  const members = new Map<string, ActiveMember>()
  const removedAt = new Map<string, number>()
  let lastRemoveAt = -1
  let requireApproval = true
  for (const row of prior) {
    const prev = JSON.parse(row.body_jcs) as FleetEntryBody
    if (prev.op === 'genesis' || prev.op === 'set-policy') requireApproval = prev.policy?.require_approval ?? true
    if ((prev.op === 'genesis' || prev.op === 'add') && prev.subject) {
      members.set(prev.subject.public_key, {
        public_key: prev.subject.public_key,
        scopes: prev.scopes ?? ['read'],
        targets: prev.targets ?? '*',
        device_id: prev.subject.device_id ?? null,
        kind: prev.subject.kind,
        label: prev.subject.label ?? '',
        platform: prev.subject.platform ?? 'unknown',
      })
    } else if (prev.op === 'remove' && prev.subject) {
      members.delete(prev.subject.public_key)
      removedAt.set(prev.subject.public_key, row.created_at)
      if (row.created_at > lastRemoveAt) lastRemoveAt = row.created_at
    }
  }
  return { members, requireApproval, removedAt, lastRemoveAt }
}

async function verifyApproverProof(
  c: Ctx,
  accountId: string,
  approverPub: string,
  sig: unknown,
  domainMsg: string,
) {
  const pub = binary(approverPub, 32),
    signature = binary(sig, 64)
  const { members } = await activeFleetState(c, accountId)
  const signer = members.get(pub)
  if (!signer || !signer.scopes.includes('operate')) fail('UNAUTHORIZED_SIGNER', 403)
  if (!(await proof(pub, signature, domainMsg))) fail('INVALID_SIGNATURE', 403)
  return pub
}

async function verifyEntryCryptographically(c: Ctx, accountId: string, e: FleetEntryBody) {
  const { sig, ...unsigned } = e
  const okSig = await proof(e.signer, sig, 'pca-fleet-v1:' + jcsDumps(unsigned))
  if (!okSig) fail('INVALID_SIGNATURE', 403)
  if ((e.op === 'genesis' || e.op === 'add') && e.subject?.kind === 'device' && !e.subject.device_id) {
    fail('INVALID_GRANT')
  }
  if (e.op === 'genesis') return { members: new Map<string, ActiveMember>(), requireApproval: e.policy?.require_approval ?? true }
  const { members, requireApproval } = await activeFleetState(c, accountId, e.seq)
  const signer = members.get(e.signer)
  if (!signer || !signer.scopes.includes('operate')) fail('UNAUTHORIZED_SIGNER', 403)
  if (e.op === 'add' && e.subject) {
    if (members.has(e.subject.public_key)) fail('DUPLICATE_MEMBER', 409)
    if (
      e.subject.device_id &&
      [...members.values()].some((m) => m.device_id && m.device_id === e.subject!.device_id)
    ) {
      fail('DUPLICATE_DEVICE', 409)
    }
    const grantedScopes = e.scopes ?? []
    const grantedTargets = e.targets ?? '*'
    if (grantedScopes.some((s) => !signer.scopes.includes(s))) fail('UNAUTHORIZED_SIGNER', 403)
    if (signer.targets !== '*') {
      if (grantedTargets === '*' || grantedTargets.some((t) => !signer.targets.includes(t))) {
        fail('UNAUTHORIZED_SIGNER', 403)
      }
    }
  } else if (e.op === 'remove' && e.subject) {
    if (signer.targets !== '*') fail('UNAUTHORIZED_SIGNER', 403)
    const target = members.get(e.subject.public_key)
    if (!target) fail('UNKNOWN_MEMBER', 404)
    const targetIsFull = target.scopes.includes('operate') && target.targets === '*'
    if (targetIsFull) {
      const fullCount = [...members.values()].filter(
        (m) => m.scopes.includes('operate') && m.targets === '*',
      ).length
      if (fullCount <= 1) fail('LAST_FULL_MEMBER', 409)
    }
  } else if (e.op === 'set-policy' && signer.targets !== '*') {
    fail('UNAUTHORIZED_SIGNER', 403)
  }
  return { members, requireApproval }
}
async function append(c: Ctx, id: string, e: FleetEntryBody, requestId?: string) {
  if (
    !e ||
    e.account_id !== id ||
    e.v !== 1 ||
    !Number.isSafeInteger(e.seq) ||
    e.seq < 0 ||
    !Number.isSafeInteger(e.ts) ||
    typeof e.prev_hash !== 'string'
  )
    fail('INVALID_ENTRY')
  binary(e.signer, 32)
  binary(e.sig, 64)
  if (!['genesis', 'add', 'remove', 'set-policy'].includes(e.op)) fail('INVALID_OP')
  if (e.op !== 'set-policy') {
    binary(e.subject?.public_key, 32)
    kind(e.subject?.kind)
    required(e.subject?.label)
    required(e.subject?.platform)
  }
  if (e.op === 'add' || e.op === 'genesis') {
    if (
      !Array.isArray(e.scopes) ||
      !e.scopes.length ||
      e.scopes.some((s) => s !== 'read' && s !== 'operate') ||
      (e.targets !== '*' && !(Array.isArray(e.targets) && e.targets.every((t) => typeof t === 'string')))
    )
      fail('INVALID_GRANT')
  }
  if (
    (e.seq === 0) !== (e.op === 'genesis') ||
    (e.op === 'genesis' &&
      (e.signer !== e.subject?.public_key ||
        e.targets !== '*' ||
        !e.scopes?.includes('operate') ||
        !e.scopes.includes('read')))
  )
    fail('INVALID_GENESIS')
  if ((e.policy || e.op === 'set-policy') && typeof e.policy?.require_approval !== 'boolean')
    fail('INVALID_POLICY')
  const { members, requireApproval } = await verifyEntryCryptographically(c, id, e)
  const body = jcsDumps(e),
    entryHash = await hash(body),
    now = c.get('now')
  const insert: Query = [
    `INSERT INTO fleet_entries SELECT ?,?,?,?,?,?
    WHERE ?=COALESCE((SELECT MAX(seq)+1 FROM fleet_entries WHERE account_id=?),0)
    AND ?=COALESCE((SELECT hash FROM fleet_entries WHERE account_id=? ORDER BY seq DESC LIMIT 1),'')`,
    id,
    e.seq,
    e.prev_hash,
    entryHash,
    body,
    now,
    e.seq,
    id,
    e.prev_hash,
    id,
  ]
  const queries = [insert]
  if (requestId) {
    if (e.op !== 'add') fail('INVALID_GRANT')
    insert[0] += ` AND EXISTS(SELECT 1 FROM enroll_requests WHERE id=? AND account_id=? AND status='pending' AND expires_at>?
      AND public_key=? AND kind=? AND device_id IS ? AND head_seq=? AND head_hash=?`
    insert.push(
      requestId,
      id,
      now,
      e.subject!.public_key,
      e.subject!.kind,
      e.subject!.device_id ?? null,
      e.seq - 1,
      e.prev_hash,
    )
    const canAutoApprove = !requireApproval && members.get(e.signer)?.targets === '*'
    insert[0] += canAutoApprove
      ? ' AND ((auto_eligible=1 AND challenge_nonce IS NULL AND approver_public_key IS NULL AND join_mac IS NULL) OR (challenge_nonce IS NOT NULL AND approver_public_key=?)))'
      : ' AND challenge_nonce IS NOT NULL AND approver_public_key=?)'
    insert.push(e.signer)
    queries.push([
      "UPDATE enroll_requests SET status='approved',updated_at=? WHERE id=? AND changes()=1",
      now,
      requestId,
    ])
  }
  let removedFp: string | null = null
  let verifiedRemovedDeviceId: string | null = null
  if (e.op === 'remove' && e.subject) {
    verifiedRemovedDeviceId = members.get(e.subject.public_key)?.device_id ?? null
    removedFp = await fingerprint(e.subject.public_key)
    queries.push([
      `UPDATE sessions SET revoked_at=?
       WHERE account_id=? AND revoked_at IS NULL
         AND (endpoint_fp=? OR (? IS NOT NULL AND device_id=?))
         AND EXISTS(SELECT 1 FROM fleet_entries WHERE account_id=? AND seq=? AND hash=?)`,
      now,
      id,
      removedFp,
      verifiedRemovedDeviceId,
      verifiedRemovedDeviceId,
      id,
      e.seq,
      entryHash,
    ])
    queries.push([
      `UPDATE room_tickets SET consumed_at=?
       WHERE account_id=? AND consumed_at IS NULL
         AND (endpoint_fp=? OR key_fp=? OR (? IS NOT NULL AND device_id=?))
         AND EXISTS(SELECT 1 FROM fleet_entries WHERE account_id=? AND seq=? AND hash=?)`,
      now,
      id,
      removedFp,
      removedFp,
      verifiedRemovedDeviceId,
      verifiedRemovedDeviceId,
      id,
      e.seq,
      entryHash,
    ])
    queries.push([
      `UPDATE devices SET hidden_at=?
       WHERE account_id=? AND hidden_at IS NULL
         AND (endpoint_fp=? OR (? IS NOT NULL AND device_id=?))
         AND EXISTS(SELECT 1 FROM fleet_entries WHERE account_id=? AND seq=? AND hash=?)`,
      now,
      id,
      removedFp,
      verifiedRemovedDeviceId,
      verifiedRemovedDeviceId,
      id,
      e.seq,
      entryHash,
    ])
    queries.push([
      `UPDATE enroll_requests SET status='denied', updated_at=?
       WHERE account_id=? AND public_key=? AND status='pending'
         AND EXISTS(SELECT 1 FROM fleet_entries WHERE account_id=? AND seq=? AND hash=?)`,
      now,
      id,
      e.subject.public_key,
      id,
      e.seq,
      entryHash,
    ])
  }
  const [written] = await c.get('db').batch(queries)
  if (!written) return conflict(c, id)
  if (removedFp) {
    try {
      await evict(c, id, removedFp, verifiedRemovedDeviceId)
    } catch (err) {
      console.error('Room eviction failed after member removal', err)
    }
  }
  const result = { head_seq: e.seq, head_hash: entryHash }
  if (requestId && !requireApproval) {
    const delivery = sendAutoAlert(c, id, requestId, now).catch((err) => {
      console.error('Auto-enroll alert email failed', err)
    })
    try { c.executionCtx.waitUntil(delivery) } catch { /* No execution context in local adapters. */ }
  }
  try {
    await notify(c, id, { type: 'fleet.updated', t: 'fleet.updated', ...result })
  } catch (err) {
    console.error('Room fleet.updated notify failed', err)
  }
  if (requestId) {
    try {
      await notify(c, id, {
        type: 'fleet.enroll_resolved',
        t: 'fleet.enroll_resolved',
        request_id: requestId,
        status: 'approved',
      })
    } catch (err) {
      console.error('Room fleet.enroll_resolved notify failed', err)
    }
  }
  return c.json(result)
}
export function locationOf(c: Ctx): EnrollLocation | null {
  const req = c.req.raw as Request & { cf?: Record<string, unknown> }
  const geo = c.get('deps').geo?.(req) ?? req.cf ?? {}
  const location: EnrollLocation = {}
  for (const key of ['city', 'region', 'country'] as const) {
    const value = geo[key]
    if (typeof value === 'string' && value.trim()) location[key] = value.trim()
  }
  for (const [key, value, limit] of [
    ['lat', geo.latitude ?? geo.lat, 90],
    ['lon', geo.longitude ?? geo.lon, 180],
  ] as const) {
    if ((typeof value !== 'number' && typeof value !== 'string') || !String(value).trim()) continue
    const n = Number(value)
    if (Number.isFinite(n) && Math.abs(n) <= limit) location[key] = Number(n.toFixed(2))
  }
  return Object.keys(location).length ? location : null
}
async function sendAutoAlert(c: Ctx, account: string, id: string, now: number) {
  const mailer =
    c.get('deps').mailer ??
    (c.env.RESEND_API_KEY && c.env.EMAIL_FROM
      ? new ResendMailer(c.env.RESEND_API_KEY, c.env.EMAIL_FROM)
      : undefined)
  if (!mailer?.sendAlert) return
  const [row] = await c
    .get('db')
    .rows<{
      alert_email: string | null
      name: string
      platform: string
      location_json: string | null
    }>(
      `SELECT (
        SELECT email FROM identities
        WHERE account_id=r.account_id AND email IS NOT NULL AND email_verified_at IS NOT NULL
        ORDER BY (provider='email') DESC, created_at ASC LIMIT 1
      ) AS alert_email, r.name, r.platform, r.location_json
      FROM enroll_requests r
      WHERE r.account_id=? AND r.id=? AND r.challenge_nonce IS NULL`,
      account,
      id,
    )
  if (!row?.alert_email) return
  const loc = JSON.parse(row.location_json ?? 'null') as EnrollLocation | null
  const place = [loc?.country, loc?.region, loc?.city].filter(Boolean).join(' / ') || '位置未知'
  await mailer.sendAlert(
    row.alert_email,
    'ServiceAgent 新设备已自动登录',
    `设备：${row.name}（${row.platform}）\n大概位置：${place}\nUTC 时间：${new Date(now * 1000).toISOString()}\n如非本人操作请前往设置 › 账号移除该设备`,
  )
}
export function fleet(app: App) {
  app.get(log, async (c) => {
    const { account_id } = await session(c),
      since = Number(c.req.query('since') ?? -1)
    if (!Number.isSafeInteger(since)) fail('INVALID_SEQ')
    // A single statement gives the entries and head the same SQLite snapshot.
    const rows = await c
      .get('db')
      .rows<{
        head_seq: number
        head_hash: string
        seq: number | null
        prev_hash: string
        hash: string
        body_jcs: string
      }>(
        `SELECT h.seq head_seq,h.hash head_hash,e.seq,e.prev_hash,e.hash,e.body_jcs
      FROM (SELECT seq,hash FROM fleet_entries WHERE account_id=? ORDER BY seq DESC LIMIT 1) h
      LEFT JOIN fleet_entries e ON e.account_id=? AND e.seq>? ORDER BY e.seq`,
        account_id,
        account_id,
        since,
      )
    return c.json({
      head_seq: rows[0]?.head_seq ?? -1,
      head_hash: rows[0]?.head_hash ?? '',
      entries: rows
        .filter((r) => r.seq !== null)
        .map((r) => ({
          seq: r.seq,
          prev_hash: r.prev_hash,
          hash: r.hash,
          entry: JSON.parse(r.body_jcs),
        })),
    })
  })
  app.post(log, async (c) => append(c, (await session(c)).account_id, await c.req.json()))
  app.post(requests, async (c) => {
    const b = await c.req.json(),
      now = c.get('now'),
      id = crypto.randomUUID()
    if (b.tab_id !== undefined && (b.kind !== 'client' || typeof b.tab_id !== 'string' || !b.tab_id || b.tab_id.length > 64))
      fail('INVALID_TAB_ID')
    const keyFp = await fingerprint(b.public_key)
    const fp = b.tab_id ? await tabFingerprint(b.public_key, b.tab_id) : keyFp
    if (
      !Number.isSafeInteger(b.head_seq) ||
      b.head_seq < -1 ||
      typeof b.head_hash !== 'string' ||
      !(b.head_hash === '' || /^[0-9a-f]{64}$/.test(b.head_hash))
    )
      fail('INVALID_HEAD')
    const hasAuth = !!(c.req.header('Authorization') || c.req.header('Cookie'))
    const freshVpsJoin = !hasAuth && b.enroll_token !== undefined && b.join_mac !== undefined
    let account_id: string
    const queries: Query[] = []
    let approver: string | null = null
    let joinMac: string | null = null
    let autoEligible = 0
    if (freshVpsJoin) {
      const tokenHash = await hash(binary(b.enroll_token, 32))
      joinMac = binary(b.join_mac, 32)
      const [grant] = await c
        .get('db')
        .rows<{
          account_id: string
          creator_public_key: string
        }>(
          'SELECT account_id,creator_public_key FROM enroll_tokens WHERE token_hash=? AND expires_at>? AND consumed_at IS NULL',
          tokenHash,
          now,
        )
      if (!grant) fail('INVALID_ENROLL_TOKEN')
      account_id = grant.account_id
      approver = grant.creator_public_key
      queries.push([
        'UPDATE enroll_tokens SET consumed_at=? WHERE token_hash=? AND account_id=? AND expires_at>? AND consumed_at IS NULL',
        now,
        tokenHash,
        account_id,
        now,
      ])
    } else {
      const s = await session(c)
      account_id = s.account_id
      if (
        s.client_kind === 'device' &&
        ((s.endpoint_fp && s.endpoint_fp !== keyFp) || (s.device_id && s.device_id !== (b.device_id ?? null)))
      ) {
        fail('UNAUTHORIZED_SESSION', 403)
      }
      if (b.enroll_token !== undefined) {
        const tokenHash = await hash(binary(b.enroll_token, 32))
        if (b.join_mac !== undefined && b.join_proof === undefined) {
          joinMac = binary(b.join_mac, 32)
        } else {
          const secret = decode(binary(b.enroll_token, 32)),
            pub = decode(b.public_key)
          const message = new Uint8Array(utf8('pca-vps-join-v1').length + 64)
          message.set(utf8('pca-vps-join-v1'))
          message.set(pub, message.length - 64)
          if (b.head_hash)
            message.set(
              Uint8Array.from(b.head_hash.match(/../g) as string[], (h) => parseInt(h, 16)),
              message.length - 32,
            )
          const key = await crypto.subtle.importKey(
            'raw',
            secret,
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['verify'],
          )
          const proof = decode(binary(b.join_proof, 32))
          if (!(await crypto.subtle.verify('HMAC', key, proof, message))) fail('INVALID_JOIN_PROOF')
        }
        const [grant] = await c
          .get('db')
          .rows<{
            creator_public_key: string
          }>(
            'SELECT creator_public_key FROM enroll_tokens WHERE token_hash=? AND account_id=?',
            tokenHash,
            account_id,
          )
        if (!grant) fail('INVALID_ENROLL_TOKEN')
        approver = grant.creator_public_key
        queries.push([
          'UPDATE enroll_tokens SET consumed_at=? WHERE token_hash=? AND account_id=? AND expires_at>? AND consumed_at IS NULL',
          now,
          tokenHash,
          account_id,
          now,
        ])
      } else if (
        s.client_kind !== 'device' &&
        s.reauth_at > 0 &&
        (!s.endpoint_fp || s.endpoint_fp === keyFp) &&
        (!s.device_id || s.device_id === (b.device_id ?? null))
      ) {
        const withinFreshWindow = s.reauth_at + 600 > now
        const boundWithinFreshWindow =
          s.endpoint_fp === keyFp &&
          typeof s.key_bound_at === 'number' &&
          s.key_bound_at >= s.reauth_at &&
          s.key_bound_at - s.reauth_at <= 600
        if (withinFreshWindow || boundWithinFreshWindow) {
          const { removedAt, lastRemoveAt } = await activeFleetState(c, account_id)
          const keyRemovedAt = removedAt.get(b.public_key) ?? -1
          if (s.reauth_at > keyRemovedAt && (s.endpoint_fp !== null || s.reauth_at > lastRemoveAt)) {
            autoEligible = 1
            if (withinFreshWindow && s.endpoint_fp === null) {
              queries.push([
                'UPDATE sessions SET endpoint_fp=?, key_bound_at=? WHERE id=? AND endpoint_fp IS NULL',
                keyFp,
                now,
                s.id,
              ])
            }
          }
        }
      }
    }
    const supportsPin6 = b.supports_pin6 === true ? 1 : 0
    const location = locationOf(c)
    const pollToken = freshVpsJoin ? random() : null
    const pollTokenHash = pollToken ? await hash(pollToken) : null
    queries.push([
      `INSERT INTO enroll_requests(id,account_id,public_key,endpoint_fp,kind,device_id,name,platform,head_seq,head_hash,status,expires_at,created_at,updated_at,approver_public_key,join_mac,poll_token_hash,location_json,auto_eligible,supports_pin6)
      SELECT ?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?` + (approver ? ' WHERE changes()=1' : ''),
      id,
      account_id,
      b.public_key,
      fp,
      kind(b.kind),
      b.device_id ?? null,
      required(b.name),
      required(b.platform),
      b.head_seq,
      b.head_hash,
      now + 300,
      now,
      now,
      approver,
      joinMac,
      pollTokenHash,
      location ? JSON.stringify(location) : null,
      autoEligible,
      supportsPin6,
    ])
    if (!(await c.get('db').batch(queries)).at(-1)) fail('INVALID_ENROLL_TOKEN')
    // 同一账号下同一公钥重新发起申请时，作废旧的 pending 请求，避免审批端出现重复弹窗或与新设备错配
    await c
      .get('db')
      .run(
        "UPDATE enroll_requests SET status='expired',updated_at=? WHERE account_id=? AND public_key=? AND status='pending' AND id!=?",
        now,
        account_id,
        b.public_key,
        id,
      )
    await notify(c, account_id, {
      type: 'fleet.enroll_request',
      t: 'fleet.enroll_request',
      request_id: id,
      location,
      auto_eligible: Boolean(autoEligible),
      supports_pin6: Boolean(supportsPin6),
      public_key: b.public_key,
      head_seq: b.head_seq,
      head_hash: b.head_hash,
      ...(approver ? { approver_public_key: approver } : {}),
      ...(b.join_proof ? { join_proof: b.join_proof } : {}),
      ...(joinMac ? { join_mac: joinMac } : {}),
    })
    if (freshVpsJoin) {
      return c.json({
        id,
        request_id: id,
        status: 'pending',
        expires_at: now + 300,
        poll_token: pollToken,
      })
    }
    return c.json({ id, request_id: id, expires_at: now + 300 })
  })
  app.post(requests + '/:id/claim', async (c) => {
    const id = required(c.req.param('id')),
      b = await c.req.json(),
      now = c.get('now'),
      db = c.get('db')
    const pollHash = await hash(required(b.poll_token))
    const [row] = await db.rows<{
      id: string
      account_id: string
      public_key: string
      device_id: string | null
      name: string
      status: string
      expires_at: number
      poll_token_hash: string | null
      join_mac: string | null
      claimed_at: number | null
    }>('SELECT * FROM enroll_requests WHERE id=?', id)
    if (!row || !row.join_mac || !row.poll_token_hash || row.poll_token_hash !== pollHash) fail('UNAUTHORIZED', 401)
    if (!(await proof(row.public_key, b.sig, 'pca-join-claim-v1:' + id))) fail('UNAUTHORIZED', 401)
    if (row.claimed_at !== null || row.expires_at <= now) fail('expired_token')
    if (row.status === 'denied') fail('access_denied', 403)
    if (row.status === 'pending') fail('authorization_pending')
    if (row.status !== 'approved') fail('expired_token')
    const { members } = await activeFleetState(c, row.account_id)
    if (!members.has(row.public_key)) fail('access_denied', 403)
    const claimed = await db.run(
      "UPDATE enroll_requests SET claimed_at=? WHERE id=? AND status='approved' AND claimed_at IS NULL AND expires_at>?",
      now,
      id,
      now,
    )
    if (!claimed) fail('expired_token')
    return c.json(
      await issue(
        c,
        row.account_id,
        'device',
        row.name,
        row.device_id,
        await fingerprint(row.public_key),
      ),
    )
  })
  app.get(requests, async (c) => {
    const { account_id } = await session(c)
    const rows = await c
      .get('db')
      .rows<{
        location_json: string | null
        response_proof_json: string | null
        poll_token_hash: string | null
        auto_eligible: number
        supports_pin6: number
        challenge_mode: string | null
      }>("SELECT * FROM enroll_requests WHERE account_id=? AND status='pending' AND expires_at>? ORDER BY created_at", account_id, c.get('now'))
    return c.json({
      requests: rows.map(
        ({ location_json, response_proof_json, poll_token_hash, auto_eligible, supports_pin6, challenge_mode, ...row }) => ({
          ...row,
          auto_eligible: Boolean(auto_eligible),
          supports_pin6: Boolean(supports_pin6),
          challenge_mode: challenge_mode ?? null,
          location: JSON.parse(location_json ?? 'null'),
          response_proof: JSON.parse(response_proof_json ?? 'null'),
        }),
      ),
    })
  })
  app.post(requests + '/:id/respond', async (c) => {
    const { account_id } = await session(c)
    const b = await c.req.json(),
      id = required(c.req.param('id')),
      now = c.get('now'),
      db = c.get('db')
    const pin_tag = binary(b.pin_tag, 32),
      sig = binary(b.sig, 64)
    if (!Number.isSafeInteger(b.attempt) || b.attempt < 1 || b.attempt > 3) fail('INVALID_ATTEMPT')
    const where =
      "account_id=? AND id=? AND status='pending' AND expires_at>? AND challenge_nonce IS NOT NULL AND challenge_mode='pin6'"
    const [row] = await db.rows<{
      public_key: string
      approver_public_key: string
      challenge_nonce: string
      verify_attempts: number
      response_proof_json: string | null
    }>(
      'SELECT public_key,approver_public_key,challenge_nonce,verify_attempts,response_proof_json FROM enroll_requests WHERE ' +
        where,
      account_id,
      id,
      now,
    )
    if (!row) fail('REQUEST_UNAVAILABLE', 409)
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
    )
      fail('INVALID_SIGNATURE', 403)
    if (
      !(await db.run(
        'UPDATE enroll_requests SET verify_attempts=verify_attempts+1,response_proof_json=?,updated_at=? WHERE ' +
          where +
          ' AND verify_attempts=? AND verify_attempts<3 AND response_proof_json IS NULL',
        JSON.stringify({ pin_tag, sig, attempt }),
        now,
        account_id,
        id,
        now,
        row.verify_attempts,
      ))
    )
      fail('REQUEST_UNAVAILABLE', 409)
    await notify(c, account_id, {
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
  app.post(requests + '/:id/reject-pin', async (c) => {
    const { account_id } = await session(c)
    const b = await c.req.json(),
      id = required(c.req.param('id')),
      now = c.get('now')
    if (!Number.isSafeInteger(b.attempt) || b.attempt < 1 || b.attempt > 3) fail('INVALID_ATTEMPT')
    const approverPub = await verifyApproverProof(
      c,
      account_id,
      b.approver_public_key,
      b.approver_sig,
      'pca-reject-pin-v1:' + id + ':' + b.attempt,
    )
    const [row] = await c.get('db').rows<{ endpoint_fp: string; verify_attempts: number }>(
      `UPDATE enroll_requests SET status=CASE WHEN verify_attempts>=3 THEN 'denied' ELSE status END,response_proof_json=NULL,updated_at=?
       WHERE account_id=? AND id=? AND approver_public_key=? AND status='pending' AND expires_at>?
       AND verify_attempts=? AND response_proof_json IS NOT NULL RETURNING endpoint_fp,verify_attempts`,
      now,
      account_id,
      id,
      approverPub,
      now,
      b.attempt,
    )
    if (!row) fail('REQUEST_UNAVAILABLE', 409)
    const attempts_left = 3 - row.verify_attempts,
      denied = attempts_left === 0
    const type = denied ? 'fleet.enroll_resolved' : 'fleet.enroll_pin_rejected'
    await notify(
      c,
      account_id,
      {
        type,
        t: type,
        request_id: id,
        attempts_left,
        ...(denied ? { status: 'denied', reason: 'TOO_MANY_ATTEMPTS' } : {}),
      },
      denied ? undefined : row.endpoint_fp,
    )
    return c.json({ ok: true, denied, attempts_left })
  })
  app.post(requests + '/:id/challenge', async (c) => {
    const { account_id } = await session(c),
      b = await c.req.json(),
      id = required(c.req.param('id')),
      now = c.get('now')
    const mode = b.mode === undefined ? 'qr' : b.mode
    if (mode !== 'pin6' && mode !== 'qr') fail('INVALID_MODE')
    const nonce = binary(b.challenge_nonce, 16),
      pub = await verifyApproverProof(
        c,
        account_id,
        b.approver_public_key,
        b.approver_sig,
        'pca-challenge-v1:' + id + ':' + mode + ':' + nonce,
      )
    const [updated] = await c
      .get('db')
      .rows<{ endpoint_fp: string }>(
        "UPDATE enroll_requests SET challenge_nonce=?,approver_public_key=?,challenge_mode=?,updated_at=? WHERE account_id=? AND id=? AND status='pending' AND expires_at>? AND challenge_nonce IS NULL AND (approver_public_key IS NULL OR approver_public_key=?) RETURNING endpoint_fp",
        nonce,
        pub,
        mode,
        now,
        account_id,
        id,
        now,
        pub,
      )
    if (!updated) fail('REQUEST_UNAVAILABLE', 409)
    await notify(
      c,
      account_id,
      {
        type: 'fleet.enroll_challenge',
        t: 'fleet.enroll_challenge',
        request_id: id,
        challenge_nonce: nonce,
        approver_public_key: pub,
        challenge_mode: mode,
      },
      updated.endpoint_fp,
    )
    return c.json({ ok: true })
  })
  app.post(requests + '/:id/resolve', async (c) => {
    const { account_id } = await session(c),
      b = await c.req.json(),
      id = required(c.req.param('id')),
      now = c.get('now')
    if (b.status === 'approved') return append(c, account_id, b.fleet_entry, id)
    if (b.status !== 'denied') fail('INVALID_STATUS')
    await verifyApproverProof(
      c,
      account_id,
      b.approver_public_key,
      b.approver_sig,
      'pca-deny-v1:' + id,
    )
    if (
      !(await c
        .get('db')
        .run(
          "UPDATE enroll_requests SET status='denied',updated_at=? WHERE account_id=? AND id=? AND status='pending' AND expires_at>?",
          now,
          account_id,
          id,
          now,
        ))
    )
      fail('REQUEST_UNAVAILABLE', 409)
    await notify(c, account_id, {
      type: 'fleet.enroll_resolved',
      t: 'fleet.enroll_resolved',
      request_id: id,
      status: 'denied',
    })
    return c.json({ ok: true })
  })
  app.post('/api/cp/enroll-tokens', async (c) => {
    const { account_id } = await session(c),
      b = await c.req.json(),
      token = base64(crypto.getRandomValues(new Uint8Array(32))),
      now = c.get('now')
    const creator = binary(b.approver_public_key ?? b.preauth_grant_hint?.signer, 32)
    await c
      .get('db')
      .run(
        'INSERT INTO enroll_tokens(token_hash,account_id,creator_public_key,scopes_json,targets_json,expires_at,created_at) VALUES(?,?,?,?,?,?,?)',
        await hash(token),
        account_id,
        creator,
        JSON.stringify(b.scopes ?? ['read', 'operate']),
        JSON.stringify(b.targets ?? '*'),
        now + 900,
        now,
      )
    return c.json({
      enroll_token: token,
      expires_at: now + 900,
      approver_public_key: creator,
      preauth_grant_hint: b.preauth_grant_hint,
    })
  })
  app.post('/api/cp/fleet/removal-proof', async (c) => {
    const b = await c.req.json()
    const now = c.get('now')
    const accountId = required(b.account_id)
    const pub = binary(b.public_key, 32)
    const sinceSeq = typeof b.since_seq === 'number' && Number.isSafeInteger(b.since_seq) ? b.since_seq : -1
    if (sinceSeq < -1) fail('INVALID_SEQ')
    if (!Number.isSafeInteger(b.ts) || Math.abs(now - b.ts) > 300) fail('INVALID_PROOF', 403)
    const keyFp = await fingerprint(pub)
    if (c.env.EMAIL_IP_LIMIT) {
      const lim = await c.env.EMAIL_IP_LIMIT.limit({ key: `removal-proof:${accountId}:${keyFp}` })
      if (!lim.success) fail('RATE_LIMIT', 429)
    }
    const msg =
      DOMAIN_REMOVAL_PROOF +
      jcsDumps({ account_id: accountId, public_key: pub, since_seq: sinceSeq, ts: b.ts })
    if (!(await proof(pub, b.sig, msg))) fail('INVALID_SIGNATURE', 403)
    const { members, removedAt } = await activeFleetState(c, accountId)
    if (members.has(pub) || !removedAt.has(pub)) {
      return c.json({ removed: false })
    }
    const rows = await c
      .get('db')
      .rows<{
        head_seq: number
        head_hash: string
        seq: number | null
        prev_hash: string
        hash: string
        body_jcs: string
      }>(
        `SELECT h.seq head_seq,h.hash head_hash,e.seq,e.prev_hash,e.hash,e.body_jcs
         FROM (SELECT seq,hash FROM fleet_entries WHERE account_id=? ORDER BY seq DESC LIMIT 1) h
         LEFT JOIN fleet_entries e ON e.account_id=? AND e.seq>? ORDER BY e.seq`,
        accountId,
        accountId,
        sinceSeq,
      )
    return c.json({
      removed: true,
      head_seq: rows[0]?.head_seq ?? -1,
      head_hash: rows[0]?.head_hash ?? '',
      entries: rows
        .filter((r) => r.seq !== null)
        .map((r) => ({
          seq: r.seq,
          prev_hash: r.prev_hash,
          hash: r.hash,
          entry: JSON.parse(r.body_jcs),
        })),
    })
  })
  app.delete('/api/cp/sessions/:id', async (c) => {
    const { account_id } = await session(c)
    const sessionId = required(c.req.param('id'))
    const b = await c.req.json()
    const now = c.get('now')
    const signerPub = binary(b.signer, 32)
    if (!Number.isSafeInteger(b.ts) || Math.abs(now - b.ts) > 300) fail('INVALID_PROOF', 403)
    const { members } = await activeFleetState(c, account_id)
    const signer = members.get(signerPub)
    if (!signer || !signer.scopes.includes('operate') || signer.targets !== '*') {
      fail('UNAUTHORIZED_SIGNER', 403)
    }
    const msg =
      DOMAIN_SESSION_REVOKE + jcsDumps({ account_id, session_id: sessionId, ts: b.ts })
    if (!(await proof(signerPub, b.sig, msg))) fail('INVALID_SIGNATURE', 403)
    const db = c.get('db')
    const [target] = await db.rows<{ endpoint_fp: string | null; device_id: string | null }>(
      'UPDATE sessions SET revoked_at=? WHERE id=? AND account_id=? AND revoked_at IS NULL RETURNING endpoint_fp,device_id',
      now,
      sessionId,
      account_id,
    )
    if (!target) fail('NOT_FOUND', 404)
    if (target.endpoint_fp) {
      try {
        await evict(c, account_id, target.endpoint_fp, target.device_id)
      } catch (err) {
        console.error('Room eviction failed after session revoke', err)
      }
    }
    return c.json({ ok: true })
  })
}
