import { it, expect, vi } from 'vitest'
import vectors from '../../protocol/phase3/vectors.json'
import mig01 from '../migrations/0001_init.sql?raw'
import mig02 from '../migrations/0002_audit_columns.sql?raw'
import mig03 from '../migrations/0003_enroll_location.sql?raw'
const migration = mig01 + '\n' + mig02 + '\n' + mig03
import { CapturingMailer } from '../src/mailer'
import { jcsDumps } from '../../web/src/core/cp-types'
import { createControlPlaneApp, type Deps, type Bindings } from '../src'
import { sqliteDb } from '../src/db'
import { base64, decode, issuer, utf8, hash, sign } from '../src/jwt'
const nodeSqlite = 'node:sqlite'
const { DatabaseSync } = await import(nodeSqlite)
const account = vectors.identities.account_id
const v = vectors.fleet
async function fixture(deps: Deps = {}) {
  const now = v.genesis_entry.ts,
    db = sqliteDb(new DatabaseSync(':memory:'), migration)
  const key = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', key.privateKey)
  const env = { JWT_PRIVATE_JWK: JSON.stringify(jwk) } as Bindings
  const roomNotifier = vi.fn(async () => {}),
    roomHandler = vi.fn(async () => new Response('room'))
  const app = createControlPlaneApp({ db, now: () => now, roomNotifier, roomHandler, ...deps })
  await db.run('INSERT INTO accounts VALUES(?,?,?,?,?)', account, 'test', null, now, now)
  await db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,reauth_at,expires_at,created_at,last_used_at) VALUES(?,?,?,'device','test',?,?,?,?)",
    'sid',
    account,
    'hash',
    now,
    now + 900,
    now,
    now,
  )
  const token = await sign(jwk, account, 'sid', now)
  function call(
    path: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
    auth = token,
  ) {
    return app.request(
      issuer + '/api/cp/' + path,
      {
        method,
        headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    )
  }
  const req = v.add_entry.subject
  const request = {
    public_key: req.public_key,
    kind: req.kind,
    device_id: req.device_id,
    name: req.label,
    platform: req.platform,
    head_hash: v.genesis_hash,
    head_seq: 0,
  }
  return { db, call, roomNotifier, roomHandler, now, key, request }
}
it('validates registration proof on first registration and rotation, keeps key-change time, and hides devices', async () => {
  const f = await fixture(),
    path = 'devices/device-a',
    msg = utf8('pca-register-v1:' + account + ':device-a:' + f.now)
  async function body(key: CryptoKeyPair) {
    return {
      kind: 'device',
      name: 'A',
      platform: 'linux',
      ts: f.now,
      public_key: base64(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey))),
      sig: base64(new Uint8Array(await crypto.subtle.sign('Ed25519', key.privateKey, msg))),
    }
  }
  const first = await body(f.key),
    second = await body(
      (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair,
    )
  const put = (b: unknown) => f.call(path, b, 'PUT')
  expect((await put({ ...first, sig: '' })).status).toBe(403)
  expect((await put(first)).status).toBe(200)
  expect((await put({ ...first, name: 'renamed', sig: null })).status).toBe(200)
  expect((await put({ ...second, sig: first.sig })).status).toBe(403)
  expect((await put(second)).status).toBe(200)
  const list = async () =>
    (
      await (
        await f.call('devices')
      ).json<{ devices: { public_key: string; key_changed_at: number }[] }>()
    ).devices
  expect(await list()).toMatchObject([{ public_key: second.public_key, key_changed_at: f.now }])
  expect((await f.call(path, undefined, 'DELETE')).status).toBe(200)
  expect(await list()).toHaveLength(0)
})
it('performs atomic head CAS with frozen genesis and add hashes', async () => {
  const f = await fixture(),
    post = (e: unknown) => f.call('fleet/log', e)
  expect((await f.call('fleet/log', undefined, 'GET', 'bad')).status).toBe(401)
  expect(
    (await Promise.all([post(v.genesis_entry), post(v.genesis_entry)])).map((r) => r.status).sort(),
  ).toEqual([200, 409])
  const badSig = await post({ ...v.add_entry, sig: base64(new Uint8Array(64)) })
  expect(badSig.status).toBe(403)
  const fork = await post({ ...v.add_entry, prev_hash: '0'.repeat(64) })
  expect(fork.status).toBe(403)
  expect(await (await post(v.add_entry)).json()).toMatchObject({ head_seq: 1, head_hash: v.add_hash })
  const staleAdd = await post(v.add_entry)
  expect(staleAdd.status).toBe(409)
  expect(await staleAdd.json()).toMatchObject({ head_seq: 1, head_hash: v.add_hash })
  expect(await (await f.call('fleet/log?since=0')).json()).toEqual({
    head_seq: 1,
    head_hash: v.add_hash,
    entries: [{ seq: 1, prev_hash: v.genesis_hash, hash: v.add_hash, entry: v.add_entry }],
  })
})
it('commits approval and matching fleet entry together and broadcasts challenge and resolution', async () => {
  const f = await fixture(),
    endpoint = 'fleet/requests'
  await f.call('fleet/log', v.genesis_entry)
  const { id } = await (await f.call(endpoint, f.request)).json<{ id: string }>()
  const challenge = {
    challenge_nonce: base64(new Uint8Array(16)),
    approver_public_key: v.genesis_entry.signer,
  }
  expect((await f.call(endpoint + '/' + id + '/challenge', challenge)).status).toBe(200)
  expect((await f.call(endpoint + '/' + id + '/challenge', challenge)).status).toBe(409)
  const resolve = (entry: unknown) =>
    f.call(endpoint + '/' + id + '/resolve', { status: 'approved', fleet_entry: entry })
  expect((await resolve({ ...v.add_entry, prev_hash: '1'.repeat(64) })).status).toBe(403)
  expect(await (await f.call(endpoint)).json()).toMatchObject({
    requests: [{ id, status: 'pending', ...challenge }],
  })
  expect((await resolve(v.add_entry)).status).toBe(200)
  expect((await resolve(v.add_entry)).status).toBe(409)
  expect(await (await f.call(endpoint)).json()).toEqual({ requests: [] })
  for (const t of [
    'fleet.enroll_request',
    'fleet.enroll_challenge',
    'fleet.enroll_resolved',
    'fleet.updated',
  ])
    expect(f.roomNotifier).toHaveBeenCalledWith(
      account,
      expect.objectContaining({ t, type: t }),
      expect.anything(),
      ...(t === 'fleet.enroll_challenge' ? [vectors.identities.initiator.fp_hex] : []),
    )
})
it('issues expiring, single-use enroll tokens and account-bound room tickets', async () => {
  const f = await fixture()
  const { enroll_token, expires_at } = await (
    await f.call('enroll-tokens', { approver_public_key: v.genesis_entry.signer })
  ).json<{ enroll_token: string; expires_at: number }>()
  expect(expires_at).toBe(f.now + 900)
  const key = await crypto.subtle.importKey(
    'raw',
    decode(enroll_token),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const msg = Uint8Array.from([
    ...utf8('pca-vps-join-v1'),
    ...decode(f.request.public_key),
    ...v.genesis_hash.match(/../g)!.map((h) => parseInt(h, 16)),
  ])
  const join_proof = base64(new Uint8Array(await crypto.subtle.sign('HMAC', key, msg)))
  expect(
    (
      await f.call('fleet/requests', {
        ...f.request,
        enroll_token,
        join_proof: base64(new Uint8Array(32)),
      })
    ).status,
  ).toBe(400)
  const redeem = () => f.call('fleet/requests', { ...f.request, enroll_token, join_proof })
  expect((await Promise.all([redeem(), redeem()])).map((r) => r.status).sort()).toEqual([200, 400])
  const initPriv = await crypto.subtle.importKey(
    'pkcs8',
    Uint8Array.from([
      0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
      ...vectors.identities.initiator.ed25519_seed_hex.match(/../g)!.map((h) => parseInt(h, 16)),
    ]),
    'Ed25519',
    false,
    ['sign'],
  )
  const roomMsg = utf8(`pca-room-ticket-v1:${account}:device:${f.request.device_id}::${f.now}`)
  const roomSig = base64(new Uint8Array(await crypto.subtle.sign('Ed25519', initPriv, roomMsg)))
  // Unregistered device MUST be rejected even with a valid signature
  expect(
    (
      await f.call('room-ticket', {
        public_key: vectors.identities.initiator.ed25519_pub_b64,
        endpoint_fp: vectors.identities.initiator.fp_hex,
        kind: 'device',
        device_id: f.request.device_id,
        ts: f.now,
        sig: roomSig,
      })
    ).status,
  ).toBe(403)
  // Register the device first, then verify invalid sig fails and valid sig succeeds
  const regMsg = utf8(`pca-register-v1:${account}:${f.request.device_id}:${f.now}`)
  const regSig = base64(new Uint8Array(await crypto.subtle.sign('Ed25519', initPriv, regMsg)))
  expect(
    (
      await f.call(
        `devices/${f.request.device_id}`,
        {
          public_key: vectors.identities.initiator.ed25519_pub_b64,
          kind: 'device',
          name: f.request.name,
          platform: f.request.platform,
          ts: f.now,
          sig: regSig,
        },
        'PUT',
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await f.call('room-ticket', {
        public_key: vectors.identities.initiator.ed25519_pub_b64,
        endpoint_fp: vectors.identities.initiator.fp_hex,
        kind: 'device',
        device_id: f.request.device_id,
        ts: f.now,
        sig: base64(new Uint8Array(64)),
      })
    ).status,
  ).toBe(403)
  const { ticket } = await (
    await f.call('room-ticket', {
      public_key: vectors.identities.initiator.ed25519_pub_b64,
      endpoint_fp: vectors.identities.initiator.fp_hex,
      kind: 'device',
      device_id: f.request.device_id,
      ts: f.now,
      sig: roomSig,
    })
  ).json<{ ticket: string }>()
  expect(await f.db.rows('SELECT * FROM room_tickets')).toMatchObject([
    {
      ticket_hash: await hash(ticket),
      account_id: account,
      endpoint_fp: vectors.identities.initiator.fp_hex,
      device_id: f.request.device_id,
      expires_at: f.now + 30,
      consumed_at: null,
    },
  ])
  expect(await (await f.call('room?ticket=' + ticket)).text()).toBe('room')
  expect(f.roomHandler).toHaveBeenCalledOnce()
})

async function vectorSigningKey(seed: string) {
  const pkcs8 = '302e020100300506032b657004220420' + seed
  return crypto.subtle.importKey(
    'pkcs8',
    Uint8Array.from(pkcs8.match(/../g)!, (h) => parseInt(h, 16)),
    'Ed25519',
    false,
    ['sign'],
  )
}

it('records only rounded location and alerts once on an automatic policy-approved login', async () => {
  const mailer = new CapturingMailer()
  const geo = {
    country: 'CN',
    region: 'Guangdong',
    city: 'Shenzhen',
    latitude: '22.54321',
    longitude: '114.05786',
    ip: '198.51.100.1',
  }
  const f = await fixture({ geo: () => geo, mailer })
  await f.db.run('UPDATE accounts SET contact_email=? WHERE id=?', 'owner@example.org', account)
  await f.call('fleet/log', v.genesis_entry)
  const key = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  async function signed(body: object) {
    return {
      ...body,
      sig: base64(
        new Uint8Array(await crypto.subtle.sign('Ed25519', key, utf8('pca-fleet-v1:' + jcsDumps(body)))),
      ),
    }
  }
  const policy = await signed({
    v: 1,
    account_id: account,
    op: 'set-policy',
    seq: 1,
    prev_hash: v.genesis_hash,
    signer: v.genesis_entry.signer,
    policy: { require_approval: false },
    ts: f.now,
  })
  const head = await (await f.call('fleet/log', policy)).json<{ head_hash: string }>()
  const { id } = await (
    await f.call('fleet/requests', { ...f.request, head_seq: 1, head_hash: head.head_hash })
  ).json<{ id: string }>()
  const location = { country: 'CN', region: 'Guangdong', city: 'Shenzhen', lat: 22.54, lon: 114.06 }
  expect(await (await f.call('fleet/requests')).json()).toMatchObject({
    requests: [{ location, response_proof: null, verify_attempts: 0 }],
  })
  const [saved] = await f.db.rows<{ location_json: string }>(
    'SELECT location_json FROM enroll_requests WHERE id=?',
    id,
  )
  expect(JSON.parse(saved.location_json)).toEqual(location)
  expect(f.roomNotifier).toHaveBeenCalledWith(
    account,
    expect.objectContaining({ type: 'fleet.enroll_request', location }),
    expect.anything(),
  )
  const { sig, ...entry } = v.add_entry
  const body = {
    status: 'approved',
    fleet_entry: await signed({ ...entry, seq: 2, prev_hash: head.head_hash }),
  }
  const resolve = () => f.call('fleet/requests/' + id + '/resolve', body)
  expect((await resolve()).status).toBe(200)
  expect((await resolve()).status).toBe(409)
  await vi.waitFor(() => expect(mailer.alerts).toHaveLength(1))
  expect(mailer.alerts[0]).toMatchObject({
    email: 'owner@example.org',
    subject: 'Career Agent 新设备已自动登录',
  })
  for (const value of [
    f.request.name,
    f.request.platform,
    'CN / Guangdong / Shenzhen',
    new Date(f.now * 1000).toISOString(),
  ])
    expect(mailer.alerts[0].text).toContain(value)
})

it('checks candidate signatures and atomically denies the third rejected proof', async () => {
  const f = await fixture()
  await f.call('fleet/log', v.genesis_entry)
  const { id } = await (await f.call('fleet/requests', f.request)).json<{ id: string }>()
  const path = 'fleet/requests/' + id
  expect((await f.call(path + '/resolve', { status: 'approved', fleet_entry: v.add_entry })).status).toBe(409)
  const approver = { approver_public_key: v.genesis_entry.signer }
  await f.call(path + '/challenge', { ...approver, challenge_nonce: base64(new Uint8Array(16)) })
  const key = await vectorSigningKey(vectors.identities.initiator.ed25519_seed_hex)
  const tag = crypto.getRandomValues(new Uint8Array(32))
  const sig = base64(
    new Uint8Array(
      await crypto.subtle.sign('Ed25519', key, Uint8Array.from([...utf8('pca-enroll-pin6-sig-v1:'), ...tag])),
    ),
  )
  const response = { pin_tag: base64(tag), sig }
  expect((await f.call(path + '/respond', { ...response, pin_tag: 'xx' })).status).toBe(400)
  expect((await f.call(path + '/respond', { ...response, sig: base64(new Uint8Array(64)) })).status).toBe(403)
  for (let attempt = 1; attempt <= 3; attempt++) {
    expect(await (await f.call(path + '/respond', response)).json()).toEqual({ ok: true, attempt })
    expect(await (await f.call('fleet/requests')).json()).toMatchObject({
      requests: [{ response_proof: { ...response, attempt }, verify_attempts: attempt }],
    })
    if (attempt === 3) expect((await f.call(path + '/respond', response)).status).toBe(429)
    expect((await f.call(path + '/reject-pin', { ...approver, attempt: attempt - 1 })).status).toBe(409)
    expect(await (await f.call(path + '/reject-pin', approver)).json()).toEqual({
      ok: true,
      denied: attempt === 3,
      attempts_left: 3 - attempt,
    })
  }
  expect(f.roomNotifier).toHaveBeenCalledWith(
    account,
    expect.objectContaining({ type: 'fleet.enroll_pin_rejected', attempts_left: 2 }),
    expect.anything(),
    vectors.identities.initiator.fp_hex,
  )
  expect(f.roomNotifier).toHaveBeenCalledWith(
    account,
    expect.objectContaining({ type: 'fleet.enroll_resolved', reason: 'TOO_MANY_ATTEMPTS' }),
    expect.anything(),
  )
  expect((await f.call(path + '/resolve', { status: 'approved', fleet_entry: v.add_entry })).status).toBe(409)
})

it('targets browser PIN challenges at the requesting tab', async () => {
  const { tabFingerprint } = await import('../src/directory/devices')
  const f = await fixture()
  const { id } = await (
    await f.call('fleet/requests', { ...f.request, kind: 'client', device_id: null, tab_id: 'tab-a' })
  ).json<{ id: string }>()
  const fp = await tabFingerprint(f.request.public_key, 'tab-a')
  const challenge = {
    approver_public_key: v.genesis_entry.signer,
    challenge_nonce: base64(new Uint8Array(16)),
  }
  expect((await f.call('fleet/requests/' + id + '/challenge', challenge)).status).toBe(200)
  expect(f.roomNotifier).toHaveBeenCalledWith(
    account,
    expect.objectContaining({ type: 'fleet.enroll_challenge' }),
    expect.anything(),
    fp,
  )
})
