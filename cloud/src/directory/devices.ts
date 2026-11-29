import { digest, decode, hex, hash, issuer, random, proof, utf8 } from '../jwt'
import { binary, kind, required, fail, type App } from '../auth/context'
import { session } from '../auth/sessions'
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
      endpoint_fp: string
      capabilities_json: string
      route_hints_json: string
    }>('SELECT device_id,public_key,endpoint_fp,kind,name,platform,capabilities_json,route_hints_json,key_changed_at,last_seen_at,hidden_at FROM devices WHERE account_id=? AND hidden_at IS NULL ORDER BY device_id', account_id)
    return c.json({
      devices: rows.map(({ capabilities_json, route_hints_json, ...d }) => ({
        ...d,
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
      args = [
        kind(b.kind),
        required(b.name),
        required(b.platform),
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
