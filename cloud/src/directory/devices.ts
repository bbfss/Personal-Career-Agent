import {
  DOMAIN_ENDPOINT_RENAME,
  DOMAIN_ENDPOINT_REPORT,
  DOMAIN_LAN_GUEST_REVOKE,
  DOMAIN_LAN_GUEST_SYNC,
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

const VALID_HINT_KINDS = new Set(['lan', 'tailscale', 'direct'])

export function sanitizeRouteHints(raw: unknown): { kind: 'lan' | 'tailscale' | 'direct'; url: string }[] {
  if (!Array.isArray(raw)) return []
  const out: { kind: 'lan' | 'tailscale' | 'direct'; url: string }[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const k = obj.kind
    const u = typeof obj.url === 'string' ? obj.url.trim() : ''
    if (typeof k !== 'string' || !VALID_HINT_KINDS.has(k) || !u || u.length > 512) continue
    try {
      const parsed = new URL(u)
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) continue
      const normalized = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
      const dedup = `${k}:${normalized}`
      if (seen.has(dedup)) continue
      seen.add(dedup)
      out.push({ kind: k as 'lan' | 'tailscale' | 'direct', url: normalized })
      if (out.length >= 16) break
    } catch {
      continue
    }
  }
  return out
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
        JSON.stringify(sanitizeRouteHints(b.route_hints)),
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
    const [{ members }, profileRows, deviceRows, sessionRows, lanGuestRows, roomSnap, fallbackOnline] = await Promise.all([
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
        expires_at: number
        last_used_at: number
      }>(
        'SELECT endpoint_fp,device_id,revoked_at,expires_at,last_used_at FROM sessions WHERE account_id=?',
        account_id,
      ),
      db.rows<{
        host_device_id: string
        host_key_fp: string
        session_id: string
        label: string
        scopes_json: string
        expires_at: number | null
        last_seen_at: number
      }>(
        'SELECT host_device_id,host_key_fp,session_id,label,scopes_json,expires_at,last_seen_at FROM lan_guests WHERE account_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)',
        account_id,
        now,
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
      const devById = member.device_id ? devicesById.get(member.device_id) : undefined
      const dev = (devById && devById.endpoint_fp === keyFp ? devById : undefined) ?? devicesByFp.get(keyFp)
      const caps: string[] = dev ? JSON.parse(dev.capabilities_json) : []
      const hints = dev ? JSON.parse(dev.route_hints_json) : []
      const matchedSessions = sessionRows.filter(
        (s) => s.endpoint_fp === keyFp || (member.device_id && s.device_id === member.device_id && (!s.endpoint_fp || s.endpoint_fp === keyFp)),
      )
      const hasActiveSession = matchedSessions.some((s) => s.revoked_at === null && s.expires_at > now)
      const lastSessionUsed = matchedSessions.reduce((acc, s) => Math.max(acc, s.last_used_at), 0)
      const online = onlineKeyFps.has(keyFp)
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
        last_seen_at: Math.max(dev?.last_seen_at ?? 0, lastSessionUsed),
        capabilities: caps,
        route_hints: hints,
      })
    }
    const hostNames = new Map(
      endpoints.filter((e) => e.device_id).map((e) => [e.device_id!, { name: e.name, online: e.online }]),
    )
    for (const g of lanGuestRows) {
      const host = hostNames.get(g.host_device_id)
      const guestOnline = host ? host.online : onlineKeyFps.has(g.host_key_fp)
      const scopes = JSON.parse(g.scopes_json) as ('read' | 'operate')[]
      const guestName = cleanDisplay(g.label) ?? '临时局域网设备'
      endpoints.push({
        key_fp: `lan:${g.host_device_id}:${g.session_id}`,
        public_key: '',
        device_id: null,
        kind: 'lan_guest',
        role: 'lan_guest',
        temporary: true,
        host_device_id: g.host_device_id,
        host_name: host?.name ?? g.host_device_id.slice(0, 8),
        session_id: g.session_id,
        expires_at: g.expires_at,
        name: guestName,
        reported_name: guestName,
        custom_name: null,
        name_rev: 0,
        platform: 'lan',
        scopes,
        targets: '*',
        online: guestOnline,
        connections: guestOnline ? 1 : 0,
        status: guestOnline ? 'online' : 'offline',
        last_seen_at: g.last_seen_at,
      })
    }
    const roleRank = { server: 0, remote: 1, lan_guest: 2 } as const
    endpoints.sort((a, b) => {
      if (a.role !== b.role) return roleRank[a.role] - roleRank[b.role]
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
    // Atomically seed a rev-0 row if absent when baseRev === 0 so concurrent /report or first renames never throw PK error.
    if (baseRev === 0) {
      await db.run(
        `INSERT INTO endpoint_profiles(account_id,key_fp,reported_name,custom_name,platform,name_rev,updated_at)
         VALUES(?,?,?,NULL,?,0,?)
         ON CONFLICT(account_id,key_fp) DO NOTHING`,
        account_id,
        fp,
        cleanDisplay(targetMember.label),
        targetMember.platform || 'unknown',
        now,
      )
    }
    const updated = await db.run(
      `UPDATE endpoint_profiles SET custom_name=?, name_rev=name_rev+1, updated_at=? WHERE account_id=? AND key_fp=? AND name_rev=?`,
      storedCustom,
      now,
      account_id,
      fp,
      baseRev,
    )
    const [latest] = await db.rows<{
      reported_name: string | null
      custom_name: string | null
      name_rev: number
    }>(
      'SELECT reported_name,custom_name,name_rev FROM endpoint_profiles WHERE account_id=? AND key_fp=?',
      account_id,
      fp,
    )
    if (!updated) {
      return c.json(
        {
          detail: 'NAME_CONFLICT',
          name_rev: latest?.name_rev ?? 0,
          custom_name: latest?.custom_name ?? null,
          reported_name: latest?.reported_name ?? null,
        },
        409,
      )
    }
    const nextRev = baseRev + 1
    const resolvedName =
      storedCustom ?? cleanDisplay(latest?.reported_name) ?? cleanDisplay(targetMember.label) ?? '未命名设备'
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
  app.put('/api/cp/lan-guests', async (c) => {
    const { account_id } = await session(c)
    const b = await c.req.json()
    const now = c.get('now')
    const deviceId = required(b.device_id)
    const pub = binary(b.public_key, 32)
    if (!Number.isSafeInteger(b.ts) || Math.abs(now - b.ts) > 300) fail('INVALID_PROOF', 403)
    const rawGuests = Array.isArray(b.guests) ? b.guests : null
    if (!rawGuests || rawGuests.length > 64) fail('INVALID_FIELD')
    const { members } = await activeFleetState(c, account_id)
    const hostMember = members.get(pub)
    if (!hostMember || hostMember.kind !== 'device' || hostMember.device_id !== deviceId) {
      fail('UNAUTHORIZED_SIGNER', 403)
    }
    const signedGuests: {
      session_id: string
      label: string
      scopes: ('read' | 'operate')[]
      expires_at: number | null
      last_seen_at: number
    }[] = rawGuests.map((g: Record<string, unknown>) => {
      const sid = required(g.session_id)
      const rawLabel = typeof g.label === 'string' ? g.label : ''
      const scopes = Array.isArray(g.scopes)
        ? g.scopes.filter((x): x is 'read' | 'operate' => x === 'read' || x === 'operate')
        : ['read']
      const expiresAt =
        g.expires_at === null || g.expires_at === undefined
          ? null
          : Number.isSafeInteger(g.expires_at)
            ? Number(g.expires_at)
            : fail('INVALID_FIELD')
      const lastSeenAt = Number.isSafeInteger(g.last_seen_at) ? Number(g.last_seen_at) : now
      return {
        session_id: sid,
        label: rawLabel,
        scopes: scopes.length ? scopes : ['read'],
        expires_at: expiresAt,
        last_seen_at: lastSeenAt,
      }
    })
    const guestsHash = await hash(jcsDumps(signedGuests))
    const msg =
      DOMAIN_LAN_GUEST_SYNC + jcsDumps({ account_id, device_id: deviceId, guests_hash: guestsHash, ts: b.ts })
    if (!(await proof(pub, b.sig, msg))) fail('INVALID_SIGNATURE', 403)
    const guests = signedGuests.map((g) => ({
      ...g,
      label: sanitizeEndpointName(g.label) || '临时局域网设备',
    }))

    const hostKeyFp = await fingerprint(pub)
    const db = c.get('db')
    const existingRows = await db.rows<{ session_id: string; revoked_at: number | null; label: string }>(
      'SELECT session_id,revoked_at,label FROM lan_guests WHERE account_id=? AND host_device_id=?',
      account_id,
      deviceId,
    )
    const existingById = new Map(existingRows.map((r) => [r.session_id, r]))
    const reportedIds = new Set(guests.map((g) => g.session_id))
    const revokedIds: string[] = []
    let changed = false

    for (const g of guests) {
      const prev = existingById.get(g.session_id)
      if (prev?.revoked_at !== null && prev?.revoked_at !== undefined) {
        revokedIds.push(g.session_id)
        continue
      }
      if (!prev || prev.label !== g.label) changed = true
      await db.run(
        `INSERT INTO lan_guests(account_id,host_device_id,host_key_fp,session_id,label,scopes_json,expires_at,last_seen_at,revoked_at,created_at)
         VALUES(?,?,?,?,?,?,?,?,NULL,?)
         ON CONFLICT(account_id,host_device_id,session_id) DO UPDATE SET
           host_key_fp=excluded.host_key_fp,
           label=excluded.label,
           scopes_json=excluded.scopes_json,
           expires_at=excluded.expires_at,
           last_seen_at=excluded.last_seen_at
         WHERE lan_guests.revoked_at IS NULL`,
        account_id,
        deviceId,
        hostKeyFp,
        g.session_id,
        g.label,
        JSON.stringify(g.scopes),
        g.expires_at,
        g.last_seen_at,
        now,
      )
    }
    for (const row of existingRows) {
      if (!reportedIds.has(row.session_id) && row.revoked_at === null) {
        changed = true
        await db.run(
          'DELETE FROM lan_guests WHERE account_id=? AND host_device_id=? AND session_id=? AND revoked_at IS NULL',
          account_id,
          deviceId,
          row.session_id,
        )
      }
    }
    if (changed) {
      try {
        await notify(c, account_id, {
          type: 'fleet.endpoint_updated',
          t: 'fleet.endpoint_updated',
          key_fp: hostKeyFp,
        })
      } catch (err) {
        console.error('Room notify failed after lan_guests sync', err)
      }
    }
    return c.json({ ok: true, revoked_session_ids: revokedIds })
  })
  app.post('/api/cp/lan-guests/:host_device_id/:session_id/revoke', async (c) => {
    const { account_id } = await session(c)
    const hostDeviceId = required(c.req.param('host_device_id'))
    const sessionId = required(c.req.param('session_id'))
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
      DOMAIN_LAN_GUEST_REVOKE +
      jcsDumps({ account_id, host_device_id: hostDeviceId, session_id: sessionId, ts: b.ts })
    if (!(await proof(signerPub, b.sig, msg))) fail('INVALID_SIGNATURE', 403)
    const db = c.get('db')
    const [row] = await db.rows<{ host_key_fp: string }>(
      'UPDATE lan_guests SET revoked_at=? WHERE account_id=? AND host_device_id=? AND session_id=? AND revoked_at IS NULL RETURNING host_key_fp',
      now,
      account_id,
      hostDeviceId,
      sessionId,
    )
    if (!row) {
      const existing = await db.rows(
        'SELECT 1 FROM lan_guests WHERE account_id=? AND host_device_id=? AND session_id=?',
        account_id,
        hostDeviceId,
        sessionId,
      )
      if (!existing.length) fail('NOT_FOUND', 404)
    }
    const deps = c.get('deps')
    let hostOnline = false
    if (row?.host_key_fp) {
      try {
        const snap = deps.roomHub?.onlineSnapshot ? await deps.roomHub.onlineSnapshot(account_id) : null
        if (snap) {
          hostOnline = snap.online_key_fps.includes(row.host_key_fp) || snap.online_fps.includes(row.host_key_fp)
        }
      } catch {
        hostOnline = false
      }
    }
    let pushed = false
    try {
      await notify(c, account_id, {
        type: 'fleet.lan_guest_revoked',
        t: 'fleet.lan_guest_revoked',
        host_device_id: hostDeviceId,
        session_id: sessionId,
      })
      pushed = hostOnline
    } catch (err) {
      console.error('Room lan_guest_revoked notify failed', err)
    }
    try {
      await notify(c, account_id, {
        type: 'fleet.endpoint_updated',
        t: 'fleet.endpoint_updated',
        key_fp: row?.host_key_fp ?? '',
      })
    } catch (err) {
      console.error('Room endpoint_updated notify failed after lan_guest revoke', err)
    }
    return c.json({ ok: true, delivery: pushed ? 'pushed' : 'queued' })
  })

  const DEVICE_CODE_RE = /^[1-9]\d{8}$/
  const HEX64_RE = /^[0-9a-f]{64}$/i
  const timingSafeEqualHex = (a: string, b: string) => {
    const aa = a.toLowerCase()
    const bb = b.toLowerCase()
    if (aa.length !== bb.length) return false
    let diff = 0
    for (let i = 0; i < aa.length; i++) diff |= aa.charCodeAt(i) ^ bb.charCodeAt(i)
    return diff === 0
  }

  // Host 设备同步 9 位设备码 + 密码哈希（绝不上传明文密码）与最新 route_hints
  app.put('/api/cp/device-code', async (c) => {
    const { account_id } = await session(c)
    const b = await c.req.json()
    const deviceId = required(b.device_id)
    const deviceCode = String(b.device_code ?? '').replace(/[\s-]+/g, '')
    const passwordHash = String(b.password_hash ?? '').trim().toLowerCase()
    if (!DEVICE_CODE_RE.test(deviceCode)) fail('INVALID_DEVICE_CODE', 400)
    if (!HEX64_RE.test(passwordHash)) fail('INVALID_PASSWORD_HASH', 400)
    const enabled = b.enabled !== false
    const name = sanitizeEndpointName(b.name) || '未命名设备'
    const platform = typeof b.platform === 'string' && b.platform.trim() ? b.platform.trim().slice(0, 32) : 'unknown'
    const routeHints = sanitizeRouteHints(b.route_hints)
    const now = c.get('now')
    const db = c.get('db')

    const [owner] = await db.rows<{ account_id: string; device_id: string; password_hash: string }>(
      'SELECT account_id, device_id, password_hash FROM device_access_codes WHERE device_code=?',
      deviceCode,
    )
    if (owner && (owner.account_id !== account_id || owner.device_id !== deviceId)) {
      fail('DEVICE_CODE_CONFLICT', 409)
    }

    const [prev] = await db.rows<{ device_code: string; password_hash: string }>(
      'SELECT device_code, password_hash FROM device_access_codes WHERE account_id=? AND device_id=?',
      account_id,
      deviceId,
    )
    if (prev && prev.device_code !== deviceCode) {
      await db.run('DELETE FROM device_access_codes WHERE account_id=? AND device_id=?', account_id, deviceId)
    }

    const passwordChanged = !prev || prev.password_hash !== passwordHash
    if (prev && prev.device_code === deviceCode) {
      await db.run(
        passwordChanged
          ? 'UPDATE device_access_codes SET name=?, platform=?, password_hash=?, enabled=?, route_hints_json=?, failed_attempts=0, locked_until=0, updated_at=? WHERE device_code=?'
          : 'UPDATE device_access_codes SET name=?, platform=?, enabled=?, route_hints_json=?, updated_at=? WHERE device_code=?',
        ...(passwordChanged
          ? [name, platform, passwordHash, enabled ? 1 : 0, JSON.stringify(routeHints), now, deviceCode]
          : [name, platform, enabled ? 1 : 0, JSON.stringify(routeHints), now, deviceCode]),
      )
    } else {
      await db.run(
        'INSERT INTO device_access_codes(device_code, account_id, device_id, name, platform, password_hash, enabled, route_hints_json, failed_attempts, locked_until, updated_at) VALUES (?,?,?,?,?,?,?,?,0,0,?)',
        deviceCode,
        account_id,
        deviceId,
        name,
        platform,
        passwordHash,
        enabled ? 1 : 0,
        JSON.stringify(routeHints),
        now,
      )
    }
    return c.json({ ok: true, device_code: deviceCode, enabled })
  })

  // 客户端提交「9 位设备码 + 6 位访问密码」换取目标设备路由（LAN / Tailscale / Direct）与在线状态
  app.post('/api/cp/device-code/resolve', async (c) => {
    const b = await c.req.json()
    const deviceCode = String(b.device_code ?? '').replace(/[\s-]+/g, '')
    const password = String(b.password ?? '').replace(/[\s-]+/g, '').toUpperCase()
    if (!DEVICE_CODE_RE.test(deviceCode) || password.length < 4 || password.length > 32) {
      return c.json({ error: 'INVALID_ACCESS_CODE', message: '设备码或访问密码不正确' }, 401)
    }
    const db = c.get('db')
    const now = c.get('now')
    const [row] = await db.rows<{
      device_code: string
      account_id: string
      device_id: string
      name: string
      platform: string
      password_hash: string
      enabled: number
      route_hints_json: string
      failed_attempts: number
      locked_until: number
    }>(
      'SELECT device_code, account_id, device_id, name, platform, password_hash, enabled, route_hints_json, failed_attempts, locked_until FROM device_access_codes WHERE device_code=?',
      deviceCode,
    )
    if (!row || !row.enabled) {
      return c.json({ error: 'INVALID_ACCESS_CODE', message: '设备码或访问密码不正确' }, 401)
    }
    if (row.locked_until > now) {
      return c.json(
        {
          error: 'TOO_MANY_ATTEMPTS',
          message: '密码尝试次数过多，请 5 分钟后再试',
          retry_after: row.locked_until - now,
        },
        429,
      )
    }
    const candidateHash = hex(await digest(utf8(`pca-dc-v1:${deviceCode}:${password}`)))
    if (!timingSafeEqualHex(candidateHash, row.password_hash)) {
      const nextAttempts = (row.failed_attempts || 0) + 1
      const nextLock = nextAttempts >= 5 ? now + 300 : 0
      await db.run(
        'UPDATE device_access_codes SET failed_attempts=?, locked_until=? WHERE device_code=?',
        nextAttempts,
        nextLock,
        deviceCode,
      )
      if (nextLock > 0) {
        return c.json({ error: 'TOO_MANY_ATTEMPTS', message: '密码尝试次数过多，请 5 分钟后再试', retry_after: 300 }, 429)
      }
      return c.json({ error: 'INVALID_ACCESS_CODE', message: '设备码或访问密码不正确' }, 401)
    }

    if (row.failed_attempts > 0 || row.locked_until > 0) {
      await db.run('UPDATE device_access_codes SET failed_attempts=0, locked_until=0 WHERE device_code=?', deviceCode)
    }

    let callerAccountId: string | null = null
    try {
      const caller = await session(c)
      callerAccountId = caller.account_id
    } catch {
      callerAccountId = null
    }

    let mergedHints = sanitizeRouteHints(JSON.parse(row.route_hints_json || '[]'))
    const [dev] = await db.rows<{ endpoint_fp: string; route_hints_json: string; name: string }>(
      'SELECT endpoint_fp, route_hints_json, name FROM devices WHERE account_id=? AND device_id=?',
      row.account_id,
      row.device_id,
    )
    if (dev?.route_hints_json) {
      try {
        const liveHints = sanitizeRouteHints(JSON.parse(dev.route_hints_json))
        const seen = new Set(liveHints.map((h) => `${h.kind}:${h.url}`))
        mergedHints = [...liveHints, ...mergedHints.filter((h) => !seen.has(`${h.kind}:${h.url}`))]
      } catch {}
    }

    let online = false
    if (dev?.endpoint_fp) {
      try {
        const onlineSet = await c.get('deps').onlineEndpoints?.(row.account_id, c.env)
        if (onlineSet) online = onlineSet.has(dev.endpoint_fp)
      } catch {
        online = false
      }
    }

    return c.json({
      device_id: row.device_id,
      name: cleanDisplay(dev?.name) || row.name,
      platform: row.platform,
      route_hints: mergedHints,
      online,
      same_account: callerAccountId !== null && callerAccountId === row.account_id,
    })
  })
}
