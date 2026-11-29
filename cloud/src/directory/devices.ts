import {
  DOMAIN_ENDPOINT_RENAME,
  DOMAIN_ENDPOINT_REPORT,
  jcsDumps,
  type CloudEndpoint,
} from '../../../web/src/core/cp-types'
import { digest, decode, hex, hash, issuer, random, proof, utf8 } from '../jwt'
import { binary, kind, notify, required, fail, type App } from '../auth/context'
import { session } from '../auth/sessions'
import { activeFleetState } from '../fleet/routes'
import { isFingerprint } from '../room/protocol'

const BIDI_AND_CTRL = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
const HEX_FP_RE = /^[0-9a-f]{32}$/i

export function sanitizeEndpointName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.normalize('NFC').replace(BIDI_AND_CTRL, '').trim().slice(0, 40).trim()
}

function cleanDisplay(raw?: string | null): string | null {
  const s = sanitizeEndpointName(raw ?? '')
  return s && !HEX_FP_RE.test(s) ? s : null
}

export const fingerprint = async (pub: string) =>
  hex((await digest(decode(binary(pub, 32)))).slice(0, 16))
export const tabFingerprint = async (pub: string, tabId: string) => {
  const pubBytes = decode(binary(pub, 32))
  const prefix = utf8('pca-tab:')
  const tabBytes = utf8(tabId)
  const buf = new Uint8Array(prefix.length + pubBytes.length + tabBytes.length)
  buf.set(prefix, 0)
  buf.set(pubBytes, prefix.length)
  buf.set(tabBytes, prefix.length + pubBytes.length)
  return hex((await digest(buf)).slice(0, 16))
}
export function directory(app: App) {
  app.get('/api/cp/devices', async (c) => {
    const { account_id } = await session(c)
    const online = await c.get('deps').onlineEndpoints?.(account_id, c.env)
    const rows = await c.get('db').rows<{
      device_id: string
      public_key: string
      endpoint_fp: string
      kind: 'device' | 'client'
      name: string
      platform: string
      capabilities_json: string
      route_hints_json: string
      key_changed_at: number | null
      last_seen_at: number
      hidden_at: number | null
      custom_name?: string | null
      reported_name?: string | null
    }>(
      `SELECT d.device_id,d.public_key,d.endpoint_fp,d.kind,d.name,d.platform,d.capabilities_json,d.route_hints_json,d.key_changed_at,d.last_seen_at,d.hidden_at,ep.custom_name,ep.reported_name
       FROM devices d
       LEFT JOIN endpoint_profiles ep ON ep.account_id=d.account_id AND ep.key_fp=d.endpoint_fp
       WHERE d.account_id=? AND d.hidden_at IS NULL ORDER BY d.device_id`,
      account_id,
    )
    return c.json({
      devices: rows.map(({ capabilities_json, route_hints_json, custom_name, reported_name, ...d }) => ({
        ...d,
        name: cleanDisplay(custom_name) ?? cleanDisplay(reported_name) ?? d.name,
        capabilities: JSON.parse(capabilities_json),
        route_hints: JSON.parse(route_hints_json),
        online: online?.has(d.endpoint_fp) ?? false,
      })),
    })
  })
  app.put('/api/cp/devices/:device_id', async (c) => {
    const s = await session(c),
      { account_id } = s,
      b = await c.req.json(),
      id = c.req.param('device_id'),
      now = c.get('now'),
      db = c.get('db')
    const pub = binary(b.public_key, 32),
      fp = await fingerprint(pub),
      reportedName = sanitizeEndpointName(required(b.name)) || required(b.name),
      plat = required(b.platform),
      args = [
        kind(b.kind),
        reportedName,
        plat,
        JSON.stringify(b.capabilities ?? []),
        JSON.stringify(b.route_hints ?? []),
        now,
      ]
    const same = await db.run(
      'UPDATE devices SET kind=?,name=?,platform=?,capabilities_json=?,route_hints_json=?,last_seen_at=?,hidden_at=NULL WHERE account_id=? AND device_id=? AND public_key=?',
      ...args,
      account_id,
      id,
      pub,
    )
    if (!same) {
      if (
        !Number.isSafeInteger(b.ts) ||
        Math.abs(now - b.ts) > 300 ||
        !(await proof(pub, b.sig, 'pca-register-v1:' + account_id + ':' + id + ':' + b.ts))
      )
        fail('INVALID_PROOF', 403)
      await db.run(
        `INSERT INTO devices(account_id,device_id,public_key,endpoint_fp,kind,name,platform,capabilities_json,route_hints_json,last_seen_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(account_id,device_id) DO UPDATE SET key_changed_at=CASE WHEN devices.public_key!=excluded.public_key THEN excluded.last_seen_at ELSE devices.key_changed_at END,
        public_key=excluded.public_key,endpoint_fp=excluded.endpoint_fp,kind=excluded.kind,name=excluded.name,platform=excluded.platform,capabilities_json=excluded.capabilities_json,
        route_hints_json=excluded.route_hints_json,last_seen_at=excluded.last_seen_at,hidden_at=NULL`,
        account_id,
        id,
        pub,
        fp,
        ...args,
        now,
      )
    }
    await db.run(
      `INSERT INTO endpoint_profiles(account_id,key_fp,reported_name,custom_name,platform,name_rev,updated_at) VALUES(?,?,?,NULL,?,0,?)
       ON CONFLICT(account_id,key_fp) DO UPDATE SET reported_name=excluded.reported_name,platform=excluded.platform,updated_at=excluded.updated_at`,
      account_id,
      fp,
      reportedName,
      plat,
      now,
    )
    await db.run(
      'UPDATE sessions SET device_id=COALESCE(device_id,?),endpoint_fp=CASE WHEN device_id IS NULL OR device_id=? THEN ? ELSE endpoint_fp END WHERE id=?',
      id,
      id,
      fp,
      s.id,
    )
    return c.json({ ok: true, endpoint_fp: fp })
  })
  app.delete('/api/cp/devices/:device_id', async (c) => {
    const { account_id } = await session(c)
    await c
      .get('db')
      .run(
        'UPDATE devices SET hidden_at=? WHERE account_id=? AND device_id=?',
        c.get('now'),
        account_id,
        c.req.param('device_id'),
      )
    return c.json({ ok: true })
  })
  app.get('/api/cp/endpoints', async (c) => {
    const { account_id } = await session(c)
    const now = c.get('now')
    const db = c.get('db')
    const deps = c.get('deps')
    const [{ members }, profileRows, deviceRows, sessionRows, roomSnap, fallbackOnline] = await Promise.all([
      activeFleetState(c, account_id),
      db.rows<{
        key_fp: string
        reported_name: string | null
        custom_name: string | null
        platform: string
        name_rev: number
        updated_at: number
      }>(
        'SELECT key_fp,reported_name,custom_name,platform,name_rev,updated_at FROM endpoint_profiles WHERE account_id=?',
        account_id,
      ),
      db.rows<{
        device_id: string
        public_key: string
        endpoint_fp: string
        name: string
        platform: string
        capabilities_json: string
        route_hints_json: string
        last_seen_at: number
      }>(
        'SELECT device_id,public_key,endpoint_fp,name,platform,capabilities_json,route_hints_json,last_seen_at FROM devices WHERE account_id=? AND hidden_at IS NULL',
        account_id,
      ),
      db.rows<{
        endpoint_fp: string | null
        device_id: string | null
        revoked_at: number | null
        last_used_at: number
      }>(
        'SELECT endpoint_fp,device_id,revoked_at,last_used_at FROM sessions WHERE account_id=?',
        account_id,
      ),
      deps.roomHub?.onlineSnapshot ? deps.roomHub.onlineSnapshot(account_id) : Promise.resolve(null),
      deps.onlineEndpoints ? deps.onlineEndpoints(account_id, c.env) : Promise.resolve(new Set<string>()),
    ])
    const profiles = new Map(profileRows.map((p) => [p.key_fp, p]))
    const devicesByFp = new Map(deviceRows.map((d) => [d.endpoint_fp, d]))
    const devicesById = new Map(deviceRows.map((d) => [d.device_id, d]))
    const onlineKeyFps = new Set<string>(roomSnap ? [...roomSnap.online_key_fps, ...roomSnap.online_fps] : [...fallbackOnline])
    const countsByKeyFp = roomSnap?.counts_by_key_fp ?? {}

    const endpoints: CloudEndpoint[] = []
    for (const member of members.values()) {
      const keyFp = await fingerprint(member.public_key)
      const prof = profiles.get(keyFp)
      const dev = (member.device_id ? devicesById.get(member.device_id) : undefined) ?? devicesByFp.get(keyFp)
      const caps: string[] = dev ? JSON.parse(dev.capabilities_json) : []
      const hints = dev ? JSON.parse(dev.route_hints_json) : []
      const matchedSessions = sessionRows.filter(
        (s) => s.endpoint_fp === keyFp || (member.device_id && s.device_id === member.device_id),
      )
      const hasActiveSession = matchedSessions.some((s) => s.revoked_at === null)
      const lastSessionUsed = matchedSessions.reduce((acc, s) => Math.max(acc, s.last_used_at), 0)
      const online = onlineKeyFps.has(keyFp) || (!!dev && onlineKeyFps.has(dev.endpoint_fp))
      const connections = countsByKeyFp[keyFp] ?? (online ? 1 : 0)
      const status: CloudEndpoint['status'] = online
        ? 'online'
        : matchedSessions.length > 0 && !hasActiveSession
          ? 'signed_out'
          : 'offline'
      const role: CloudEndpoint['role'] =
        member.kind === 'device' && !caps.includes('remote_only') ? 'server' : 'remote'
      const reportedName = cleanDisplay(prof?.reported_name) ?? cleanDisplay(dev?.name) ?? cleanDisplay(member.label)
      const customName = cleanDisplay(prof?.custom_name)
      const displayName = customName ?? reportedName ?? '未命名设备'
      endpoints.push({
        key_fp: keyFp,
        public_key: member.public_key,
        device_id: member.device_id ?? dev?.device_id ?? null,
        kind: member.kind,
        role,
        name: displayName,
        reported_name: reportedName,
        custom_name: customName,
        name_rev: prof?.name_rev ?? 0,
        platform: prof?.platform && prof.platform !== 'unknown' ? prof.platform : dev?.platform ?? member.platform,
        scopes: member.scopes,
        targets: member.targets,
        online,
        connections,
        status,
        last_seen_at: Math.max(dev?.last_seen_at ?? 0, lastSessionUsed, prof?.updated_at ?? 0),
        capabilities: caps,
        route_hints: hints,
      })
    }
    endpoints.sort((a, b) => {
      if (a.role !== b.role) return a.role === 'server' ? -1 : 1
      if (a.online !== b.online) return a.online ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
    return c.json({ snapshot_ts: now, endpoints })
  })
  app.put('/api/cp/endpoints/:fp/report', async (c) => {
    const { account_id } = await session(c)
    const fp = c.req.param('fp')
    if (!isFingerprint(fp)) fail('INVALID_FP')
    const b = await c.req.json()
    const now = c.get('now')
    const pub = binary(b.public_key, 32)
    if ((await fingerprint(pub)) !== fp) fail('INVALID_PROOF', 403)
    const reportedName = sanitizeEndpointName(b.reported_name)
    const plat = required(b.platform)
    if (!reportedName) fail('INVALID_NAME')
    if (!Number.isSafeInteger(b.ts) || Math.abs(now - b.ts) > 300) fail('INVALID_PROOF', 403)
    const { members } = await activeFleetState(c, account_id)
    if (!members.has(pub)) fail('UNAUTHORIZED_SIGNER', 403)
    const msg =
      DOMAIN_ENDPOINT_REPORT +
      jcsDumps({ account_id, fp, platform: plat, reported_name: reportedName, ts: b.ts })
    if (!(await proof(pub, b.sig, msg))) fail('INVALID_SIGNATURE', 403)
    const db = c.get('db')
    const [existing] = await db.rows<{ reported_name: string | null; custom_name: string | null }>(
      'SELECT reported_name,custom_name FROM endpoint_profiles WHERE account_id=? AND key_fp=?',
      account_id,
      fp,
    )
    await db.run(
      `INSERT INTO endpoint_profiles(account_id,key_fp,reported_name,custom_name,platform,name_rev,updated_at) VALUES(?,?,?,NULL,?,0,?)
       ON CONFLICT(account_id,key_fp) DO UPDATE SET reported_name=excluded.reported_name,platform=excluded.platform,updated_at=excluded.updated_at`,
      account_id,
      fp,
      reportedName,
      plat,
      now,
    )
    if (!existing?.custom_name && existing?.reported_name !== reportedName) {
      await notify(c, account_id, {
        type: 'fleet.endpoint_updated',
        t: 'fleet.endpoint_updated',
        key_fp: fp,
        name: reportedName,
      })
    }
    return c.json({ ok: true, key_fp: fp, reported_name: reportedName })
  })
  app.patch('/api/cp/endpoints/:fp/name', async (c) => {
    const { account_id } = await session(c)
    const fp = c.req.param('fp')
    if (!isFingerprint(fp)) fail('INVALID_FP')
    const b = await c.req.json()
    const now = c.get('now')
    const signerPub = binary(b.signer, 32)
    const baseRev = b.base_rev
    if (!Number.isSafeInteger(baseRev) || baseRev < 0) fail('INVALID_FIELD')
    if (!Number.isSafeInteger(b.ts) || Math.abs(now - b.ts) > 300) fail('INVALID_PROOF', 403)
    const rawCustom = b.custom_name
    if (rawCustom !== null && typeof rawCustom !== 'string') fail('INVALID_NAME')
    const normalized = rawCustom === null || rawCustom.trim() === '' ? '' : sanitizeEndpointName(rawCustom)
    if (rawCustom !== null && rawCustom.trim() !== '' && !normalized) fail('INVALID_NAME')

    const { members } = await activeFleetState(c, account_id)
    const signerGrant = members.get(signerPub)
    if (!signerGrant) fail('UNAUTHORIZED_SIGNER', 403)
    const signerFp = await fingerprint(signerPub)
    const isSelf = signerFp === fp
    const isFullMember = signerGrant.scopes.includes('operate') && signerGrant.targets === '*'
    if (!isSelf && !isFullMember) fail('UNAUTHORIZED_SIGNER', 403)

    let targetMember = null as { platform: string; label: string } | null
    for (const m of members.values()) {
      if ((await fingerprint(m.public_key)) === fp) {
        targetMember = m
        break
      }
    }
    if (!targetMember) fail('UNKNOWN_MEMBER', 404)

    const msg =
      DOMAIN_ENDPOINT_RENAME +
      jcsDumps({ account_id, base_rev: baseRev, custom_name: normalized, fp, ts: b.ts })
    if (!(await proof(signerPub, b.sig, msg))) fail('INVALID_SIGNATURE', 403)

    const db = c.get('db')
    const storedCustom = normalized || null
    const [existing] = await db.rows<{
      reported_name: string | null
      custom_name: string | null
      name_rev: number
    }>(
      'SELECT reported_name,custom_name,name_rev FROM endpoint_profiles WHERE account_id=? AND key_fp=?',
      account_id,
      fp,
    )
    let nextRev: number
    if (!existing) {
      if (baseRev !== 0) {
        return c.json({ detail: 'NAME_CONFLICT', name_rev: 0, custom_name: null, reported_name: null }, 409)
      }
      nextRev = 1
      await db.run(
        `INSERT INTO endpoint_profiles(account_id,key_fp,reported_name,custom_name,platform,name_rev,updated_at) VALUES(?,?,?,?,?,?,?)`,
        account_id,
        fp,
        cleanDisplay(targetMember.label),
        storedCustom,
        targetMember.platform || 'unknown',
        nextRev,
        now,
      )
    } else {
      const updated = await db.run(
        `UPDATE endpoint_profiles SET custom_name=?, name_rev=name_rev+1, updated_at=? WHERE account_id=? AND key_fp=? AND name_rev=?`,
        storedCustom,
        now,
        account_id,
        fp,
        baseRev,
      )
      if (!updated) {
        const [latest] = await db.rows<{
          reported_name: string | null
          custom_name: string | null
          name_rev: number
        }>(
          'SELECT reported_name,custom_name,name_rev FROM endpoint_profiles WHERE account_id=? AND key_fp=?',
          account_id,
          fp,
        )
        return c.json(
          {
            detail: 'NAME_CONFLICT',
            name_rev: latest?.name_rev ?? existing.name_rev,
            custom_name: latest?.custom_name ?? existing.custom_name,
            reported_name: latest?.reported_name ?? existing.reported_name,
          },
          409,
        )
      }
      nextRev = baseRev + 1
    }
    const resolvedName =
      storedCustom ?? cleanDisplay(existing?.reported_name) ?? cleanDisplay(targetMember.label) ?? '未命名设备'
    await notify(c, account_id, {
      type: 'fleet.endpoint_updated',
      t: 'fleet.endpoint_updated',
      key_fp: fp,
      name_rev: nextRev,
      name: resolvedName,
    })
    return c.json({
      ok: true,
      key_fp: fp,
      custom_name: storedCustom,
      name_rev: nextRev,
      name: resolvedName,
    })
  })
  app.post('/api/cp/room-ticket', async (c) => {
    const s = await session(c),
      { account_id } = s,
      b = await c.req.json(),
      now = c.get('now'),
      ticket = random(),
      epKind = kind(b.kind),
      pub = binary(b.public_key, 32),
      deviceId = b.device_id ?? null,
      tabId = b.tab_id === undefined || b.tab_id === null ? '' : required(b.tab_id)
    if (tabId && (epKind !== 'client' || tabId.length > 64)) fail('INVALID_TAB_ID')
    if (epKind === 'device' && !deviceId) fail('INVALID_DEVICE_ID')
    if (!Number.isSafeInteger(b.ts) || Math.abs(now - b.ts) > 120) fail('INVALID_PROOF', 403)
    const msg = `pca-room-ticket-v1:${account_id}:${epKind}:${deviceId ?? ''}:${tabId}:${b.ts}`
    if (!(await proof(pub, b.sig, msg))) fail('INVALID_PROOF', 403)
    if (epKind === 'device') {
      const [reg] = await c
        .get('db')
        .rows<{ public_key: string }>(
          'SELECT public_key FROM devices WHERE account_id=? AND device_id=? AND hidden_at IS NULL',
          account_id,
          deviceId,
        )
      if (!reg || reg.public_key !== pub) fail('INVALID_PROOF', 403)
    }
    const keyFp = await fingerprint(pub)
    const fp = tabId ? await tabFingerprint(pub, tabId) : keyFp
    if (b.endpoint_fp !== undefined && b.endpoint_fp !== fp) fail('INVALID_FP')
    await c
      .get('db')
      .run(
        'UPDATE sessions SET device_id=COALESCE(device_id,?),endpoint_fp=COALESCE(endpoint_fp,?) WHERE id=?',
        deviceId,
        keyFp,
        s.id,
      )
    await c
      .get('db')
      .run(
        'INSERT INTO room_tickets(ticket_hash,account_id,endpoint_fp,key_fp,kind,device_id,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)',
        await hash(ticket),
        account_id,
        fp,
        keyFp,
        epKind,
        deviceId,
        now + 30,
        now,
      )
    return c.json({
      ticket,
      endpoint_fp: fp,
      expires_at: now + 30,
      room_url: issuer.replace('https:', 'wss:') + '/api/cp/room',
    })
  })
}
