import { digest, decode, hex, hash, issuer, random, proof } from '../jwt'
import { binary, kind, required, fail, type App } from '../auth/context'
import { session } from '../auth/sessions'
export const fingerprint = async (pub: string) =>
  hex((await digest(decode(binary(pub, 32)))).slice(0, 16))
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
    const { account_id } = await session(c),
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
    const { account_id } = await session(c),
      b = await c.req.json(),
      now = c.get('now'),
      ticket = random()
    if (typeof b.endpoint_fp !== 'string' || !/^[0-9a-f]{32}$/.test(b.endpoint_fp)) fail('INVALID_FP')
    await c
      .get('db')
      .run(
        'INSERT INTO room_tickets(ticket_hash,account_id,endpoint_fp,kind,device_id,expires_at,created_at) VALUES(?,?,?,?,?,?,?)',
        await hash(ticket),
        account_id,
        b.endpoint_fp,
        kind(b.kind),
        b.device_id ?? null,
        now + 30,
        now,
      )
    return c.json({
      ticket,
      expires_at: now + 30,
      room_url: issuer.replace('https:', 'wss:') + '/api/cp/room',
    })
  })
}
