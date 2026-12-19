import { it, expect, vi } from 'vitest'
import vectors from '../../protocol/phase3/vectors.json'
import mig01 from '../migrations/0001_init.sql?raw'
import mig02 from '../migrations/0002_audit_columns.sql?raw'
import mig03 from '../migrations/0003_enroll_location.sql?raw'
import mig04 from '../migrations/0004_endpoint_profiles.sql?raw'
import mig05 from '../migrations/0005_stage3_kick_and_lan_guests.sql?raw'
import mig06 from '../migrations/0006_account_avatar.sql?raw'
import mig07 from '../migrations/0007_push_login_enabled.sql?raw'
const migration = mig01 + '\n' + mig02 + '\n' + mig03 + '\n' + mig04 + '\n' + mig05 + '\n' + mig06 + '\n' + mig07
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
  await db.run('INSERT INTO accounts(id,display_name,contact_email,created_at,updated_at) VALUES(?,?,?,?,?)', account, 'test', null, now, now)
  await db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,reauth_at,expires_at,created_at,last_used_at) VALUES(?,?,?,'desktop','test',?,?,?,?)",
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
    endpoint = 'fleet/requests',
    approverKey = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  await f.call('fleet/log', v.genesis_entry)
  const { id } = await (await f.call(endpoint, f.request)).json<{ id: string }>()
  const nonce = base64(new Uint8Array(16))
  const approver_sig = base64(
    new Uint8Array(
      await crypto.subtle.sign('Ed25519', approverKey, utf8('pca-challenge-v1:' + id + ':qr:' + nonce)),
    ),
  )
  const challenge = {
    challenge_nonce: nonce,
    approver_public_key: v.genesis_entry.signer,
    approver_sig,
    mode: 'qr',
  }
  expect((await f.call(endpoint + '/' + id + '/challenge', challenge)).status).toBe(200)
  expect((await f.call(endpoint + '/' + id + '/challenge', challenge)).status).toBe(409)
  const resolve = (entry: unknown) =>
    f.call(endpoint + '/' + id + '/resolve', { status: 'approved', fleet_entry: entry })
  expect((await resolve({ ...v.add_entry, prev_hash: '1'.repeat(64) })).status).toBe(403)
  expect(await (await f.call(endpoint)).json()).toMatchObject({
    requests: [
      {
        id,
        status: 'pending',
        challenge_nonce: nonce,
        approver_public_key: v.genesis_entry.signer,
        challenge_mode: 'qr',
      },
    ],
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
  await f.db.run(
    "INSERT INTO identities(id,account_id,provider,namespace,subject,email,email_verified_at,created_at) VALUES('id-owner',?,'email','email','owner@example.org','owner@example.org',?,?)",
    account,
    f.now,
    f.now,
  )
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
    subject: 'ServiceAgent 新设备已自动登录',
  })
  for (const value of [
    f.request.name,
    f.request.platform,
    'CN / Guangdong / Shenzhen',
    new Date(f.now * 1000).toISOString(),
  ])
    expect(mailer.alerts[0].text).toContain(value)
})

it('auto-approves auto_eligible logins even when legacy fleet_entries had require_approval=true', async () => {
  const f = await fixture()
  await f.call('fleet/log', v.genesis_entry)
  const key = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  const signed = async (body: object) => ({
    ...body,
    sig: base64(
      new Uint8Array(await crypto.subtle.sign('Ed25519', key, utf8('pca-fleet-v1:' + jcsDumps(body)))),
    ),
  })
  const legacyPolicy = await signed({
    v: 1,
    account_id: account,
    op: 'set-policy',
    seq: 1,
    prev_hash: v.genesis_hash,
    signer: v.genesis_entry.signer,
    policy: { require_approval: true },
    ts: f.now,
  })
  const head = await (await f.call('fleet/log', legacyPolicy)).json<{ head_hash: string }>()
  const { id } = await (
    await f.call('fleet/requests', { ...f.request, head_seq: 1, head_hash: head.head_hash })
  ).json<{ id: string }>()
  const { sig: _sig, ...entry } = v.add_entry
  const add = await signed({ ...entry, seq: 2, prev_hash: head.head_hash })
  expect((await f.call('fleet/requests/' + id + '/resolve', { status: 'approved', fleet_entry: add })).status).toBe(200)
})

it('checks candidate signatures and atomically denies the third rejected proof', async () => {
  const f = await fixture()
  await f.call('fleet/log', v.genesis_entry)
  // Mark session stale so auto_eligible=0: manual challenge is strictly required before resolving
  await f.db.run("UPDATE sessions SET reauth_at=0 WHERE id='sid'")
  const { id } = await (await f.call('fleet/requests', { ...f.request, supports_pin6: true })).json<{ id: string }>()
  const path = 'fleet/requests/' + id
  expect((await f.call(path + '/resolve', { status: 'approved', fleet_entry: v.add_entry })).status).toBe(409)
  const approverKey = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  const signApprover = async (msg: string) =>
    base64(new Uint8Array(await crypto.subtle.sign('Ed25519', approverKey, utf8(msg))))
  const nonce = base64(new Uint8Array(16))
  const approver = { approver_public_key: v.genesis_entry.signer }
  expect(
    (
      await f.call(path + '/challenge', {
        ...approver,
        challenge_nonce: nonce,
        mode: 'pin6',
        approver_sig: await signApprover('pca-challenge-v1:' + id + ':pin6:' + nonce),
      })
    ).status,
  ).toBe(200)
  const key = await vectorSigningKey(vectors.identities.initiator.ed25519_seed_hex)
  const tag = crypto.getRandomValues(new Uint8Array(32))
  const signPin = async (attempt: number) =>
    base64(
      new Uint8Array(
        await crypto.subtle.sign(
          'Ed25519',
          key,
          Uint8Array.from([
            ...utf8('pca-enroll-pin6-sig-v1:'),
            ...utf8(id),
            58,
            ...decode(nonce),
            58,
            ...utf8(String(attempt)),
            58,
            ...tag,
          ]),
        ),
      ),
    )
  const sig1 = await signPin(1)
  expect((await f.call(path + '/respond', { pin_tag: 'xx', attempt: 1, sig: sig1 })).status).toBe(400)
  expect((await f.call(path + '/respond', { pin_tag: base64(tag), attempt: 1, sig: base64(new Uint8Array(64)) })).status).toBe(403)
  for (let attempt = 1; attempt <= 3; attempt++) {
    const sig = await signPin(attempt)
    const response = { pin_tag: base64(tag), attempt, sig }
    if (attempt === 2) {
      // Replaying attempt 1's payload or reusing attempt 1's signature on attempt 2 MUST fail
      expect((await f.call(path + '/respond', { pin_tag: base64(tag), attempt: 1, sig: sig1 })).status).toBe(409)
      expect((await f.call(path + '/respond', { pin_tag: base64(tag), attempt: 2, sig: sig1 })).status).toBe(403)
    }
    expect(await (await f.call(path + '/respond', response)).json()).toEqual({ ok: true, attempt })
    expect(await (await f.call('fleet/requests')).json()).toMatchObject({
      requests: [{ response_proof: { pin_tag: base64(tag), sig, attempt }, verify_attempts: attempt, supports_pin6: true, challenge_mode: 'pin6' }],
    })
    // Concurrent / second submission before rejection must be rejected (409 while pending, 429 on 3rd)
    expect((await f.call(path + '/respond', response)).status).toBe(attempt === 3 ? 429 : 409)
    if (attempt > 1) {
      expect(
        (
          await f.call(path + '/reject-pin', {
            ...approver,
            attempt: attempt - 1,
            approver_sig: await signApprover('pca-reject-pin-v1:' + id + ':' + (attempt - 1)),
          })
        ).status,
      ).toBe(409)
    }
    expect(
      await (
        await f.call(path + '/reject-pin', {
          ...approver,
          attempt,
          approver_sig: await signApprover('pca-reject-pin-v1:' + id + ':' + attempt),
        })
      ).json(),
    ).toEqual({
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
  await f.call('fleet/log', v.genesis_entry)
  const approverKey = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  const { id } = await (
    await f.call('fleet/requests', { ...f.request, kind: 'client', device_id: null, tab_id: 'tab-a', supports_pin6: true })
  ).json<{ id: string }>()
  const fp = await tabFingerprint(f.request.public_key, 'tab-a')
  const nonce = base64(new Uint8Array(16))
  const challenge = {
    approver_public_key: v.genesis_entry.signer,
    challenge_nonce: nonce,
    mode: 'pin6',
    approver_sig: base64(
      new Uint8Array(
        await crypto.subtle.sign('Ed25519', approverKey, utf8('pca-challenge-v1:' + id + ':pin6:' + nonce)),
      ),
    ),
  }
  expect((await f.call('fleet/requests/' + id + '/challenge', challenge)).status).toBe(200)
  expect(f.roomNotifier).toHaveBeenCalledWith(
    account,
    expect.objectContaining({ type: 'fleet.enroll_challenge', challenge_mode: 'pin6' }),
    expect.anything(),
    fp,
  )
})

it('blocks read-only VPS device session escalation and revokes cloud session on member removal', async () => {
  const f = await fixture()
  await f.call('fleet/log', v.genesis_entry)
  const approverKey = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  const initKey = await vectorSigningKey(vectors.identities.initiator.ed25519_seed_hex)
  const signKey = async (k: CryptoKey, msg: string) =>
    base64(new Uint8Array(await crypto.subtle.sign('Ed25519', k, utf8(msg))))
  const signEntry = async (body: object) => ({
    ...body,
    sig: await signKey(approverKey, 'pca-fleet-v1:' + jcsDumps(body)),
  })

  // 1. Fresh VPS joins with read-only grant and claims a delegated device session
  const { enroll_token } = await (
    await f.call('enroll-tokens', { approver_public_key: v.genesis_entry.signer, scopes: ['read'] })
  ).json<{ enroll_token: string }>()
  const joinRes = await (
    await f.call(
      'fleet/requests',
      { ...f.request, enroll_token, join_mac: base64(crypto.getRandomValues(new Uint8Array(32))) },
      'POST',
      '',
    )
  ).json<{ request_id: string; poll_token: string }>()
  // Wait: call without Authorization header for freshVpsJoin!
  expect(joinRes.request_id).toBeFalsy() // empty Bearer '' is still a header -> 401; test clean unauthenticated below

  const appRes = await (async () => {
    const db = f.db
    const key2 = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
    const jwk2 = await crypto.subtle.exportKey('jwk', key2.privateKey)
    const env2 = { JWT_PRIVATE_JWK: JSON.stringify(jwk2) } as Bindings
    const app2 = createControlPlaneApp({ db, now: () => f.now })
    const ownerTok = await sign(jwk2, account, 'sid', f.now)
    const post = (p: string, b: unknown, tok?: string) =>
      app2.request(
        issuer + p,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(tok ? { Authorization: 'Bearer ' + tok } : {}),
          },
          body: JSON.stringify(b),
        },
        env2,
      )
    const fresh = await (
      await post('/api/cp/fleet/requests', {
        ...f.request,
        enroll_token,
        join_mac: base64(crypto.getRandomValues(new Uint8Array(32))),
      })
    ).json<{ request_id: string; poll_token: string }>()
    const nonce = base64(new Uint8Array(16))
    expect(
      (
        await post(
          `/api/cp/fleet/requests/${fresh.request_id}/challenge`,
          {
            challenge_nonce: nonce,
            approver_public_key: v.genesis_entry.signer,
            mode: 'qr',
            approver_sig: await signKey(approverKey, `pca-challenge-v1:${fresh.request_id}:qr:${nonce}`),
          },
          ownerTok,
        )
      ).status,
    ).toBe(200)
    const roAdd = await signEntry({
      v: 1,
      account_id: account,
      seq: 1,
      prev_hash: v.genesis_hash,
      op: 'add',
      subject: v.add_entry.subject,
      scopes: ['read'],
      targets: '*',
      ts: f.now,
      signer: v.genesis_entry.signer,
    })
    const addRes = await (
      await post(`/api/cp/fleet/requests/${fresh.request_id}/resolve`, { status: 'approved', fleet_entry: roAdd }, ownerTok)
    ).json<{ head_hash: string }>()
    const claimSig = await signKey(initKey, 'pca-join-claim-v1:' + fresh.request_id)
    const claimed = await (
      await post(`/api/cp/fleet/requests/${fresh.request_id}/claim`, {
        poll_token: fresh.poll_token,
        sig: claimSig,
      })
    ).json<{ access_token: string }>()
    const vpsTok = claimed.access_token

    // 2. Owner disables require_approval
    const setPol = await signEntry({
      v: 1,
      account_id: account,
      seq: 2,
      prev_hash: addRes.head_hash,
      op: 'set-policy',
      policy: { require_approval: false },
      ts: f.now,
      signer: v.genesis_entry.signer,
    })
    const polHead = await (await post('/api/cp/fleet/log', setPol, ownerTok)).json<{ head_hash: string }>()

    // 3. Read-only VPS tries to enroll a forged second keypair -> MUST be blocked (403)
    const rogue = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
    const roguePub = base64(new Uint8Array(await crypto.subtle.exportKey('raw', rogue.publicKey)))
    expect(
      (
        await post(
          '/api/cp/fleet/requests',
          {
            public_key: roguePub,
            kind: 'device',
            device_id: 'rogue-dev',
            name: 'rogue',
            platform: 'linux',
            head_seq: 2,
            head_hash: polHead.head_hash,
          },
          vpsTok,
        )
      ).status,
    ).toBe(403)

    // 4. Read-only VPS cannot approve device codes either -> MUST be 403
    expect(
      (await post('/api/auth/device/approve', { user_code: 'ABCD1234', decision: 'approve' }, vpsTok)).status,
    ).toBe(403)

    // 5. Even if a device session creates a request for its own key, auto_eligible MUST be false
    const selfReq = await (
      await post(
        '/api/cp/fleet/requests',
        { ...f.request, head_seq: 2, head_hash: polHead.head_hash },
        vpsTok,
      )
    ).json<{ id: string }>()
    const listJson = await (
      await app2.request(
        issuer + '/api/cp/fleet/requests',
        { headers: { Authorization: 'Bearer ' + ownerTok } },
        env2,
      )
    ).json<{ requests: { id: string; auto_eligible: boolean }[] }>()
    expect(listJson.requests.find((r) => r.id === selfReq.id)?.auto_eligible).toBe(false)

    // 6. Removing the VPS from Fleet Log immediately revokes its cloud session -> 401
    const removeEntry = await signEntry({
      v: 1,
      account_id: account,
      seq: 3,
      prev_hash: polHead.head_hash,
      op: 'remove',
      subject: v.add_entry.subject,
      ts: f.now,
      signer: v.genesis_entry.signer,
    })
    expect((await post('/api/cp/fleet/log', removeEntry, ownerTok)).status).toBe(200)
    const afterRevoke = await app2.request(
      issuer + '/api/cp/fleet/log',
      { headers: { Authorization: 'Bearer ' + vpsTok } },
      env2,
    )
    expect(afterRevoke.status).toBe(401)
    return true
  })()
  expect(appRes).toBe(true)
})

it('requires operate-member Ed25519 signature on challenge, reject-pin, and deny', async () => {
  const f = await fixture()
  await f.call('fleet/log', v.genesis_entry)
  const approverKey = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  const roKey = await vectorSigningKey(vectors.identities.initiator.ed25519_seed_hex)
  const outsider = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const outsiderPub = base64(new Uint8Array(await crypto.subtle.exportKey('raw', outsider.publicKey)))
  const signWith = async (k: CryptoKey, msg: string) =>
    base64(new Uint8Array(await crypto.subtle.sign('Ed25519', k, utf8(msg))))

  // Add read-only member (initiator) at seq=1
  const roUnsigned = {
    v: 1,
    account_id: account,
    seq: 1,
    prev_hash: v.genesis_hash,
    op: 'add',
    subject: v.add_entry.subject,
    scopes: ['read'],
    targets: '*',
    ts: f.now,
    signer: v.genesis_entry.signer,
  }
  const head1 = await (
    await f.call('fleet/log', {
      ...roUnsigned,
      sig: await signWith(approverKey, 'pca-fleet-v1:' + jcsDumps(roUnsigned)),
    })
  ).json<{ head_hash: string }>()

  const { id } = await (
    await f.call('fleet/requests', {
      public_key: outsiderPub,
      kind: 'client',
      name: 'outsider',
      platform: 'web',
      head_seq: 1,
      head_hash: head1.head_hash,
      supports_pin6: true,
    })
  ).json<{ id: string }>()
  const path = 'fleet/requests/' + id
  const nonce = base64(new Uint8Array(16))

  // Forged challenge using approver's public key but outsider's signature -> 403
  expect(
    (
      await f.call(path + '/challenge', {
        challenge_nonce: nonce,
        approver_public_key: v.genesis_entry.signer,
        mode: 'pin6',
        approver_sig: await signWith(outsider.privateKey, `pca-challenge-v1:${id}:pin6:${nonce}`),
      })
    ).status,
  ).toBe(403)
  // Read-only member signing its own challenge -> 403
  expect(
    (
      await f.call(path + '/challenge', {
        challenge_nonce: nonce,
        approver_public_key: v.add_entry.subject.public_key,
        mode: 'pin6',
        approver_sig: await signWith(roKey, `pca-challenge-v1:${id}:pin6:${nonce}`),
      })
    ).status,
  ).toBe(403)
  // Unenrolled / read-only caller attempting direct deny -> 403
  expect(
    (
      await f.call(path + '/resolve', {
        status: 'denied',
        approver_public_key: v.add_entry.subject.public_key,
        approver_sig: await signWith(roKey, 'pca-deny-v1:' + id),
      })
    ).status,
  ).toBe(403)
  expect((await f.call(path + '/resolve', { status: 'denied' })).status).toBe(400)

  // Legitimate operate approver creates pin6 challenge
  expect(
    (
      await f.call(path + '/challenge', {
        challenge_nonce: nonce,
        approver_public_key: v.genesis_entry.signer,
        mode: 'pin6',
        approver_sig: await signWith(approverKey, `pca-challenge-v1:${id}:pin6:${nonce}`),
      })
    ).status,
  ).toBe(200)
  // Outsider submits valid PIN response
  const tag = crypto.getRandomValues(new Uint8Array(32))
  const respSig = base64(
    new Uint8Array(
      await crypto.subtle.sign(
        'Ed25519',
        outsider.privateKey,
        Uint8Array.from([
          ...utf8('pca-enroll-pin6-sig-v1:'),
          ...utf8(id),
          58,
          ...decode(nonce),
          58,
          ...utf8('1'),
          58,
          ...tag,
        ]),
      ),
    ),
  )
  expect((await f.call(path + '/respond', { pin_tag: base64(tag), attempt: 1, sig: respSig })).status).toBe(200)
  // Spoofed reject-pin with approver's public key but outsider/ro signature -> 403
  expect(
    (
      await f.call(path + '/reject-pin', {
        approver_public_key: v.genesis_entry.signer,
        attempt: 1,
        approver_sig: await signWith(roKey, `pca-reject-pin-v1:${id}:1`),
      })
    ).status,
  ).toBe(403)
  // Legitimate operate approver denies the request -> 200
  expect(
    (
      await f.call(path + '/resolve', {
        status: 'denied',
        approver_public_key: v.genesis_entry.signer,
        approver_sig: await signWith(approverKey, 'pca-deny-v1:' + id),
      })
    ).status,
  ).toBe(200)
})

it('sends auto-enroll alerts only to currently linked verified emails across link/unlink changes', async () => {
  const mailer = new CapturingMailer()
  const f = await fixture({ mailer })
  const key = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  const signEntry = async (body: object) => ({
    ...body,
    sig: base64(
      new Uint8Array(await crypto.subtle.sign('Ed25519', key, utf8('pca-fleet-v1:' + jcsDumps(body)))),
    ),
  })
  // Seed Email A + Email B on account, then unlink Email A via identity deletion
  await f.db.run('UPDATE accounts SET contact_email=? WHERE id=?', 'old@example.org', account)
  await f.db.run(
    "INSERT INTO identities(id,account_id,provider,namespace,subject,email,email_verified_at,created_at) VALUES('id-a',?,'email','email','old@example.org','old@example.org',?,?)",
    account,
    f.now,
    f.now,
  )
  await f.db.run(
    "INSERT INTO identities(id,account_id,provider,namespace,subject,email,email_verified_at,created_at) VALUES('id-b',?,'email','email','new@example.org','new@example.org',?,?)",
    account,
    f.now + 1,
    f.now + 1,
  )
  await f.db.run("DELETE FROM identities WHERE id='id-a'")
  // Even if accounts.contact_email were stale, sendAutoAlert MUST query active verified identities -> new@example.org
  const genesisAuto = await signEntry({
    v: 1,
    account_id: account,
    seq: 0,
    prev_hash: '',
    op: 'genesis',
    subject: v.genesis_entry.subject,
    scopes: ['read', 'operate'],
    targets: '*',
    policy: { require_approval: false },
    ts: f.now,
    signer: v.genesis_entry.signer,
  })
  const h0 = await (await f.call('fleet/log', genesisAuto)).json<{ head_hash: string }>()
  const { id } = await (
    await f.call('fleet/requests', { ...f.request, head_seq: 0, head_hash: h0.head_hash })
  ).json<{ id: string }>()
  const addEntry = await signEntry({
    v: 1,
    account_id: account,
    seq: 1,
    prev_hash: h0.head_hash,
    op: 'add',
    subject: v.add_entry.subject,
    scopes: ['read', 'operate'],
    targets: '*',
    ts: f.now,
    signer: v.genesis_entry.signer,
  })
  expect((await f.call(`fleet/requests/${id}/resolve`, { status: 'approved', fleet_entry: addEntry })).status).toBe(200)
  await vi.waitFor(() => expect(mailer.alerts).toHaveLength(1))
  expect(mailer.alerts[0].email).toBe('new@example.org')
})

it('does not revoke on 409 remove conflict, ignores forged remove device_id, blocks post-remove claim, and blocks pre-upgrade unbound auto-rejoin', async () => {
  const f = await fixture()
  await f.call('fleet/log', v.genesis_entry)
  const approverKey = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  const initKey = await vectorSigningKey(vectors.identities.initiator.ed25519_seed_hex)
  const signKey = async (k: CryptoKey, msg: string) =>
    base64(new Uint8Array(await crypto.subtle.sign('Ed25519', k, utf8(msg))))
  const signEntry = async (body: object) => ({
    ...body,
    sig: await signKey(approverKey, 'pca-fleet-v1:' + jcsDumps(body)),
  })

  // Create a dedicated app with unauthenticated fresh VPS join + second innocent device session
  const key2 = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk2 = await crypto.subtle.exportKey('jwk', key2.privateKey)
  const env2 = { JWT_PRIVATE_JWK: JSON.stringify(jwk2) } as Bindings
  const app2 = createControlPlaneApp({ db: f.db, now: () => f.now })
  const ownerTok = await sign(jwk2, account, 'sid', f.now)
  await f.db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,device_id,endpoint_fp,reauth_at,expires_at,created_at,last_used_at) VALUES('sid-innocent',?,'h-inn','desktop','Innocent','innocent-dev','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',?,?,?,?)",
    account,
    f.now,
    f.now + 3600,
    f.now,
    f.now,
  )
  const innocentTok = await sign(jwk2, account, 'sid-innocent', f.now)
  const req2 = (p: string, b?: unknown, tok?: string) =>
    app2.request(
      issuer + p,
      {
        method: b === undefined ? 'GET' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(tok ? { Authorization: 'Bearer ' + tok } : {}),
        },
        body: b === undefined ? undefined : JSON.stringify(b),
      },
      env2,
    )

  // 1. Fresh VPS is approved via enroll_token, but NOT claimed yet
  const { enroll_token } = await (
    await req2('/api/cp/enroll-tokens', { approver_public_key: v.genesis_entry.signer }, ownerTok)
  ).json<{ enroll_token: string }>()
  const fresh = await (
    await req2('/api/cp/fleet/requests', {
      ...f.request,
      enroll_token,
      join_mac: base64(crypto.getRandomValues(new Uint8Array(32))),
    })
  ).json<{ request_id: string; poll_token: string }>()
  const nonce = base64(new Uint8Array(16))
  expect(
    (
      await req2(
        `/api/cp/fleet/requests/${fresh.request_id}/challenge`,
        {
          challenge_nonce: nonce,
          approver_public_key: v.genesis_entry.signer,
          mode: 'qr',
          approver_sig: await signKey(approverKey, `pca-challenge-v1:${fresh.request_id}:qr:${nonce}`),
        },
        ownerTok,
      )
    ).status,
  ).toBe(200)
  const addHead = await (
    await req2(`/api/cp/fleet/requests/${fresh.request_id}/resolve`, { status: 'approved', fleet_entry: v.add_entry }, ownerTok)
  ).json<{ head_hash: string }>()

  // 2. Advance head to seq=2 (set-policy) so a stale remove at seq=2 gets 409 HEAD_CONFLICT
  const pol = await signEntry({
    v: 1,
    account_id: account,
    seq: 2,
    prev_hash: addHead.head_hash,
    op: 'set-policy',
    policy: { require_approval: false },
    ts: f.now,
    signer: v.genesis_entry.signer,
  })
  const polHead = await (await req2('/api/cp/fleet/log', pol, ownerTok)).json<{ head_hash: string }>()

  // Also seed a pre-upgrade browser session (endpoint_fp IS NULL, reauth_at = f.now)
  await f.db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,device_id,endpoint_fp,reauth_at,expires_at,created_at,last_used_at) VALUES('sid-preupgrade',?,'h-pre','web','OldBrowser',NULL,NULL,?,?,?,?)",
    account,
    f.now,
    f.now + 3600,
    f.now,
    f.now,
  )
  const preUpgradeTok = await sign(jwk2, account, 'sid-preupgrade', f.now)

  // Give target VPS a session too, then send a STALE remove at seq=2 -> MUST 409 and NOT revoke VPS or innocent!
  await f.db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,device_id,endpoint_fp,reauth_at,expires_at,created_at,last_used_at) VALUES('sid-vps-pre',?,'h-vp','device','VPS',?,?,0,?,?,?)",
    account,
    v.add_entry.subject.device_id,
    vectors.identities.initiator.fp_hex,
    f.now + 3600,
    f.now,
    f.now,
  )
  const vpsPreTok = await sign(jwk2, account, 'sid-vps-pre', f.now)
  const staleRemove = await signEntry({
    v: 1,
    account_id: account,
    seq: 2,
    prev_hash: addHead.head_hash,
    op: 'remove',
    subject: { ...v.add_entry.subject, device_id: 'innocent-dev' },
    ts: f.now,
    signer: v.genesis_entry.signer,
  })
  expect((await req2('/api/cp/fleet/log', staleRemove, ownerTok)).status).toBe(409)
  expect((await req2('/api/cp/fleet/log', undefined, vpsPreTok)).status).toBe(200)
  expect((await req2('/api/cp/fleet/log', undefined, innocentTok)).status).toBe(200)

  // 3. Valid remove at seq=3 with a forged subject.device_id ('innocent-dev') MUST revoke real VPS, NOT innocent!
  const realRemove = await signEntry({
    v: 1,
    account_id: account,
    seq: 3,
    prev_hash: polHead.head_hash,
    op: 'remove',
    subject: { ...v.add_entry.subject, device_id: 'innocent-dev' },
    ts: f.now,
    signer: v.genesis_entry.signer,
  })
  const remHead = await (await req2('/api/cp/fleet/log', realRemove, ownerTok)).json<{ head_hash: string }>()
  expect((await req2('/api/cp/fleet/log', undefined, vpsPreTok)).status).toBe(401)
  expect((await req2('/api/cp/fleet/log', undefined, innocentTok)).status).toBe(200)

  // 4. Unclaimed VPS tries to /claim AFTER being removed -> MUST fail 403 access_denied!
  const claimSig = await signKey(initKey, 'pca-join-claim-v1:' + fresh.request_id)
  const postRemoveClaim = await req2(`/api/cp/fleet/requests/${fresh.request_id}/claim`, {
    poll_token: fresh.poll_token,
    sig: claimSig,
  })
  expect(postRemoveClaim.status).toBe(403)

  // 5. Pre-upgrade browser session (endpoint_fp IS NULL, reauth_at <= remove created_at) gets auto_eligible: false!
  const freshKey = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const freshPub = base64(new Uint8Array(await crypto.subtle.exportKey('raw', freshKey.publicKey)))
  const preReq = await (
    await req2(
      '/api/cp/fleet/requests',
      {
        public_key: freshPub,
        kind: 'client',
        name: 'PreUpgradeTab',
        platform: 'web',
        head_seq: 3,
        head_hash: remHead.head_hash,
      },
      preUpgradeTok,
    )
  ).json<{ id: string }>()
  const listAfter = await (await req2('/api/cp/fleet/requests', undefined, ownerTok)).json<{
    requests: { id: string; auto_eligible: boolean }[]
  }>()
  expect(listAfter.requests.find((r) => r.id === preReq.id)?.auto_eligible).toBe(false)
})

it('serves unified /api/cp/endpoints with live room online state, protects custom_name on reconnect, and enforces signed CAS rename', async () => {
  const { MemoryRoomHub } = await import('../src/hub')
  const { DOMAIN_ENDPOINT_RENAME, DOMAIN_ENDPOINT_REPORT } = await import('../../web/src/core/cp-types')
  const hub = new MemoryRoomHub()
  const f = await fixture({ roomHub: hub })
  const importSeed = (seedHex: string) =>
    crypto.subtle.importKey(
      'pkcs8',
      Uint8Array.from([
        0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
        ...seedHex.match(/../g)!.map((h) => parseInt(h, 16)),
      ]),
      'Ed25519',
      false,
      ['sign'],
    )
  const approverPriv = await importSeed(vectors.identities.approver.ed25519_seed_hex)
  const initPriv = await importSeed(vectors.identities.initiator.ed25519_seed_hex)
  const signMsg = async (priv: CryptoKey, msg: string) =>
    base64(new Uint8Array(await crypto.subtle.sign('Ed25519', priv, utf8(msg))))

  // Seed genesis (device) + add (client)
  expect((await f.call('fleet/log', v.genesis_entry)).status).toBe(200)
  const addClientBody = {
    v: 1,
    account_id: account,
    seq: 1,
    prev_hash: v.genesis_hash,
    op: 'add',
    subject: {
      public_key: vectors.identities.initiator.ed25519_pub_b64,
      kind: 'client',
      label: 'iPhone · Safari',
      platform: 'web',
    },
    scopes: ['read', 'operate'],
    targets: '*',
    ts: f.now,
    signer: vectors.identities.approver.ed25519_pub_b64,
  }
  const addClientEntry = {
    ...addClientBody,
    sig: await signMsg(approverPriv, 'pca-fleet-v1:' + jcsDumps(addClientBody)),
  }
  expect((await f.call('fleet/log', addClientEntry)).status).toBe(200)

  const approverFp = vectors.identities.approver.fp_hex
  const initFp = vectors.identities.initiator.fp_hex

  // Connect 2 client tabs sharing initFp to MemoryRoomHub
  const dummySock = () => ({ send() {}, close() {} })
  const tab1 = hub.connect(
    { account_id: account, fp: '1'.repeat(32), key_fp: initFp, kind: 'client', device_id: null, route_hints: [] },
    dummySock(),
  )
  const tab2 = hub.connect(
    { account_id: account, fp: '2'.repeat(32), key_fp: initFp, kind: 'client', device_id: null, route_hints: [] },
    dummySock(),
  )

  // List unified endpoints -> client shows online with 2 connections, server shows offline
  const initial = await (await f.call('endpoints')).json<{ endpoints: { key_fp: string; name: string; role: string; online: boolean; connections: number; name_rev: number }[] }>()
  const clientEp = initial.endpoints.find((e) => e.key_fp === initFp)
  const serverEp = initial.endpoints.find((e) => e.key_fp === approverFp)
  expect(clientEp).toMatchObject({ role: 'remote', online: true, connections: 2 })
  expect(serverEp).toMatchObject({ role: 'server', online: false, connections: 0 })

  // Approver (full member) renames client via signed PATCH /api/cp/endpoints/:fp/name
  const renamePayload = { account_id: account, base_rev: 0, custom_name: '老板的手机', fp: initFp, ts: f.now }
  const renameSig = await signMsg(approverPriv, DOMAIN_ENDPOINT_RENAME + jcsDumps(renamePayload))
  const renamed = await f.call(
    `endpoints/${initFp}/name`,
    { custom_name: '老板的手机', base_rev: 0, signer: vectors.identities.approver.ed25519_pub_b64, ts: f.now, sig: renameSig },
    'PATCH',
  )
  expect(renamed.status).toBe(200)
  expect(await renamed.json()).toMatchObject({ name: '老板的手机', name_rev: 1 })

  // Stale base_rev returns 409 NAME_CONFLICT
  const conflictPayload = { account_id: account, base_rev: 0, custom_name: '冲突名', fp: initFp, ts: f.now }
  const conflictSig = await signMsg(approverPriv, DOMAIN_ENDPOINT_RENAME + jcsDumps(conflictPayload))
  const conflictRes = await f.call(
    `endpoints/${initFp}/name`,
    { custom_name: '冲突名', base_rev: 0, signer: vectors.identities.approver.ed25519_pub_b64, ts: f.now, sig: conflictSig },
    'PATCH',
  )
  expect(conflictRes.status).toBe(409)

  // Client reports its auto OS name -> MUST NOT overwrite custom_name!
  const reportPayload = { account_id: account, fp: initFp, platform: 'web', reported_name: 'iPhone · Safari', ts: f.now }
  const reportSig = await signMsg(initPriv, DOMAIN_ENDPOINT_REPORT + jcsDumps(reportPayload))
  const reportRes = await f.call(
    `endpoints/${initFp}/report`,
    { public_key: vectors.identities.initiator.ed25519_pub_b64, reported_name: 'iPhone · Safari', platform: 'web', ts: f.now, sig: reportSig },
    'PUT',
  )
  expect(reportRes.status).toBe(200)
  const afterReport = await (await f.call('endpoints')).json<{ endpoints: { key_fp: string; name: string; reported_name: string; custom_name: string }[] }>()
  expect(afterReport.endpoints.find((e) => e.key_fp === initFp)).toMatchObject({
    name: '老板的手机',
    custom_name: '老板的手机',
    reported_name: 'iPhone · Safari',
  })

  // Clearing custom_name (empty string) restores automatic reported_name
  const clearPayload = { account_id: account, base_rev: 1, custom_name: '', fp: initFp, ts: f.now }
  const clearSig = await signMsg(initPriv, DOMAIN_ENDPOINT_RENAME + jcsDumps(clearPayload))
  const cleared = await f.call(
    `endpoints/${initFp}/name`,
    { custom_name: '', base_rev: 1, signer: vectors.identities.initiator.ed25519_pub_b64, ts: f.now, sig: clearSig },
    'PATCH',
  )
  expect(cleared.status).toBe(200)
  expect(await cleared.json()).toMatchObject({ name: 'iPhone · Safari', custom_name: null, name_rev: 2 })

  // Concurrent first rename on an unprofiled endpoint -> one 200 and one 409 (never 500)
  const raceA = { account_id: account, base_rev: 0, custom_name: '主机A', fp: approverFp, ts: f.now }
  const raceB = { account_id: account, base_rev: 0, custom_name: '主机B', fp: approverFp, ts: f.now }
  const [sigA, sigB] = await Promise.all([
    signMsg(approverPriv, DOMAIN_ENDPOINT_RENAME + jcsDumps(raceA)),
    signMsg(approverPriv, DOMAIN_ENDPOINT_RENAME + jcsDumps(raceB)),
  ])
  const raceStatuses = (
    await Promise.all([
      f.call(
        `endpoints/${approverFp}/name`,
        { custom_name: '主机A', base_rev: 0, signer: vectors.identities.approver.ed25519_pub_b64, ts: f.now, sig: sigA },
        'PATCH',
      ),
      f.call(
        `endpoints/${approverFp}/name`,
        { custom_name: '主机B', base_rev: 0, signer: vectors.identities.approver.ed25519_pub_b64, ts: f.now, sig: sigB },
        'PATCH',
      ),
    ])
  )
    .map((r) => r.status)
    .sort()
  expect(raceStatuses).toEqual([200, 409])

  // Renaming an offline endpoint must NOT advance last_seen_at; expired session shows signed_out
  await f.db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,device_id,endpoint_fp,reauth_at,expires_at,created_at,last_used_at) VALUES('sid-exp',?,'h-exp','device','old',?,?,0,?,?,?)",
    account,
    v.genesis_entry.subject.device_id,
    approverFp,
    f.now - 10,
    f.now - 100,
    f.now - 50,
  )
  const afterOfflineRename = await (await f.call('endpoints')).json<{
    endpoints: { key_fp: string; status: string; last_seen_at: number }[]
  }>()
  const serverRow = afterOfflineRename.endpoints.find((e) => e.key_fp === approverFp)
  expect(serverRow).toMatchObject({ status: 'signed_out', last_seen_at: f.now - 50 })

  tab1.close()
  tab2.close()
})

it('enforces full-member removal guards, atomic device hiding, signed removal-proof, and temporary LAN guest sync/revoke', async () => {
  const { MemoryRoomHub } = await import('../src/hub')
  const {
    DOMAIN_LAN_GUEST_REVOKE,
    DOMAIN_LAN_GUEST_SYNC,
    DOMAIN_REMOVAL_PROOF,
    DOMAIN_SESSION_REVOKE,
  } = await import('../../web/src/core/cp-types')
  const hub = new MemoryRoomHub()
  const f = await fixture({ roomHub: hub })
  const importSeed = (seedHex: string) =>
    crypto.subtle.importKey(
      'pkcs8',
      Uint8Array.from([
        0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
        ...seedHex.match(/../g)!.map((h) => parseInt(h, 16)),
      ]),
      'Ed25519',
      false,
      ['sign'],
    )
  const approverPriv = await importSeed(vectors.identities.approver.ed25519_seed_hex)
  const initPriv = await importSeed(vectors.identities.initiator.ed25519_seed_hex)
  const signMsg = async (priv: CryptoKey, msg: string) =>
    base64(new Uint8Array(await crypto.subtle.sign('Ed25519', priv, utf8(msg))))
  const signFleet = async (priv: CryptoKey, body: Record<string, unknown>) => ({
    ...body,
    sig: await signMsg(priv, 'pca-fleet-v1:' + jcsDumps(body)),
  })

  // 1. Genesis only -> cannot remove the last full member (409 LAST_FULL_MEMBER)
  expect((await f.call('fleet/log', v.genesis_entry)).status).toBe(200)
  const removeLast = await signFleet(approverPriv, {
    v: 1,
    account_id: account,
    seq: 1,
    prev_hash: v.genesis_hash,
    op: 'remove',
    subject: v.genesis_entry.subject,
    ts: f.now,
    signer: vectors.identities.approver.ed25519_pub_b64,
  })
  expect((await f.call('fleet/log', removeLast)).status).toBe(409)

  // 2. Register initiator device (using its own session) & add as restricted member (targets != '*')
  await f.db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,reauth_at,expires_at,created_at,last_used_at) VALUES('sid-init',?,'h-init','desktop','branch',?,?,?,?)",
    account,
    f.now,
    f.now + 900,
    f.now,
    f.now,
  )
  const jwkOwner = await crypto.subtle.exportKey('jwk', f.key.privateKey)
  const initTok = await sign(jwkOwner, account, 'sid-init', f.now)
  const devId = v.add_entry.subject.device_id!
  const regMsg = `pca-register-v1:${account}:${devId}:${f.now}`
  expect(
    (
      await f.call(
        `devices/${devId}`,
        {
          kind: 'device',
          name: '分支客服机',
          platform: 'linux',
          ts: f.now,
          public_key: vectors.identities.initiator.ed25519_pub_b64,
          sig: await signMsg(initPriv, regMsg),
        },
        'PUT',
        initTok,
      )
    ).status,
  ).toBe(200)
  const addRestricted = await signFleet(approverPriv, {
    v: 1,
    account_id: account,
    seq: 1,
    prev_hash: v.genesis_hash,
    op: 'add',
    subject: v.add_entry.subject,
    scopes: ['read', 'operate'],
    targets: [devId],
    ts: f.now,
    signer: vectors.identities.approver.ed25519_pub_b64,
  })
  const h1 = await (await f.call('fleet/log', addRestricted)).json<{ head_hash: string }>()

  // Restricted member CANNOT remove approver (403 UNAUTHORIZED_SIGNER)
  const restrictedRemove = await signFleet(initPriv, {
    v: 1,
    account_id: account,
    seq: 2,
    prev_hash: h1.head_hash,
    op: 'remove',
    subject: v.genesis_entry.subject,
    ts: f.now,
    signer: vectors.identities.initiator.ed25519_pub_b64,
  })
  expect((await f.call('fleet/log', restrictedRemove)).status).toBe(403)

  // 3. Host syncs a temporary LAN guest (including >40 UTF-16 code units of emoji) -> visible in /api/cp/endpoints -> full member kicks it
  const hostDevId = v.genesis_entry.subject.device_id!
  const emojiLabel = '🚀'.repeat(35)
  const guests = [
    { session_id: 'lan-sid-1', label: '财务室平板', scopes: ['read'], expires_at: f.now + 3600, last_seen_at: f.now },
    { session_id: 'lan-sid-emoji', label: emojiLabel, scopes: ['read'], expires_at: f.now + 3600, last_seen_at: f.now },
  ]
  const guestsHash = await hash(jcsDumps(guests))
  const syncSig = await signMsg(
    approverPriv,
    DOMAIN_LAN_GUEST_SYNC + jcsDumps({ account_id: account, device_id: hostDevId, guests_hash: guestsHash, ts: f.now }),
  )
  const syncRes = await f.call(
    'lan-guests',
    {
      device_id: hostDevId,
      public_key: vectors.identities.approver.ed25519_pub_b64,
      guests,
      ts: f.now,
      sig: syncSig,
    },
    'PUT',
  )
  expect(syncRes.status).toBe(200)
  expect(await syncRes.json()).toEqual({ ok: true, revoked_session_ids: [] })

  const epsBefore = await (await f.call('endpoints')).json<{ endpoints: { role: string; temporary?: boolean; session_id?: string; name: string }[] }>()
  expect(epsBefore.endpoints.find((e) => e.session_id === 'lan-sid-1')).toMatchObject({
    role: 'lan_guest',
    temporary: true,
    name: '财务室平板',
  })

  // Full member revokes the LAN guest (host offline -> delivery: 'queued')
  const revokeGuestSig = await signMsg(
    approverPriv,
    DOMAIN_LAN_GUEST_REVOKE +
      jcsDumps({ account_id: account, host_device_id: hostDevId, session_id: 'lan-sid-1', ts: f.now }),
  )
  const revokeGuestRes = await f.call(
    `lan-guests/${hostDevId}/lan-sid-1/revoke`,
    { signer: vectors.identities.approver.ed25519_pub_b64, ts: f.now, sig: revokeGuestSig },
    'POST',
  )
  expect(revokeGuestRes.status).toBe(200)
  expect(await revokeGuestRes.json()).toEqual({ ok: true, delivery: 'queued' })
  const epsAfter = await (await f.call('endpoints')).json<{ endpoints: { session_id?: string }[] }>()
  expect(epsAfter.endpoints.find((e) => e.session_id === 'lan-sid-1')).toBeUndefined()

  // Next host sync receives revoked_session_ids so host deletes the local session even if WS push missed
  const syncRes2 = await f.call(
    'lan-guests',
    {
      device_id: hostDevId,
      public_key: vectors.identities.approver.ed25519_pub_b64,
      guests,
      ts: f.now,
      sig: syncSig,
    },
    'PUT',
  )
  expect(await syncRes2.json()).toEqual({ ok: true, revoked_session_ids: ['lan-sid-1'] })

  // 4. Full member removes initiator -> devices row atomically hidden AND unauthenticated removal-proof works!
  const removeInit = await signFleet(approverPriv, {
    v: 1,
    account_id: account,
    seq: 2,
    prev_hash: h1.head_hash,
    op: 'remove',
    subject: v.add_entry.subject,
    ts: f.now,
    signer: vectors.identities.approver.ed25519_pub_b64,
  })
  expect((await f.call('fleet/log', removeInit)).status).toBe(200)
  const devsAfterRemove = await (await f.call('devices')).json<{ devices: { device_id: string }[] }>()
  expect(devsAfterRemove.devices.find((d) => d.device_id === devId)).toBeUndefined()

  // Unauthenticated POST /api/cp/fleet/removal-proof with initiator's Ed25519 signature returns verified remove entry
  const rpPayload = {
    account_id: account,
    public_key: vectors.identities.initiator.ed25519_pub_b64,
    since_seq: 1,
    ts: f.now,
  }
  const rpSig = await signMsg(initPriv, DOMAIN_REMOVAL_PROOF + jcsDumps(rpPayload))
  const rpRes = await f.call('fleet/removal-proof', { ...rpPayload, sig: rpSig }, 'POST', '')
  expect(rpRes.status).toBe(200)
  const rpBody = await rpRes.json<{ removed: boolean; head_seq: number; entries: { seq: number; entry: { op: string } }[] }>()
  expect(rpBody.removed).toBe(true)
  expect(rpBody.head_seq).toBe(2)
  expect(rpBody.entries).toHaveLength(1)
  expect(rpBody.entries[0].entry.op).toBe('remove')

  // Active member gets { removed: false }
  const activePayload = {
    account_id: account,
    public_key: vectors.identities.approver.ed25519_pub_b64,
    since_seq: 0,
    ts: f.now,
  }
  const activeSig = await signMsg(approverPriv, DOMAIN_REMOVAL_PROOF + jcsDumps(activePayload))
  const activeRp = await f.call('fleet/removal-proof', { ...activePayload, sig: activeSig }, 'POST', '')
  expect(await activeRp.json()).toEqual({ removed: false })

  // 5. Signed DELETE /api/cp/sessions/:id revokes unjoined session
  await f.db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,reauth_at,expires_at,created_at,last_used_at) VALUES('sid-unjoined',?,'h-u','web','Stranger',?,?,?,?)",
    account,
    f.now,
    f.now + 900,
    f.now,
    f.now,
  )
  const delSig = await signMsg(
    approverPriv,
    DOMAIN_SESSION_REVOKE + jcsDumps({ account_id: account, session_id: 'sid-unjoined', ts: f.now }),
  )
  const delRes = await f.call(
    'sessions/sid-unjoined',
    { signer: vectors.identities.approver.ed25519_pub_b64, ts: f.now, sig: delSig },
    'DELETE',
  )
  expect(delRes.status).toBe(200)
})

it('sanitizes device route_hints for lan, tailscale, and direct endpoints', async () => {
  const { sanitizeRouteHints } = await import('../src/directory/devices')
  expect(
    sanitizeRouteHints([
      { kind: 'lan', url: 'http://192.168.1.10:8787/' },
      { kind: 'tailscale', url: 'https://mac.tail.ts.net/' },
      { kind: 'direct', url: 'https://agent.example.com/' },
      { kind: 'direct', url: 'https://agent.example.com' }, // duplicate after normalization
      { kind: 'unknown', url: 'https://bad.example.com' },
      { kind: 'direct', url: 'javascript:alert(1)' },
      { kind: 'direct', url: 'https://user:pass@secret.example.com' },
    ]),
  ).toEqual([
    { kind: 'lan', url: 'http://192.168.1.10:8787' },
    { kind: 'tailscale', url: 'https://mac.tail.ts.net' },
    { kind: 'direct', url: 'https://agent.example.com' },
  ])
})

it('expires previous pending enroll requests for the same public_key when a new request is submitted', async () => {
  const f = await fixture()
  await f.call('fleet/log', v.genesis_entry)
  const first = await (
    await f.call('fleet/requests', { ...f.request, kind: 'client', device_id: null, supports_pin6: true })
  ).json<{ id: string }>()
  const second = await (
    await f.call('fleet/requests', { ...f.request, kind: 'client', device_id: null, supports_pin6: true })
  ).json<{ id: string }>()
  expect(second.id).not.toBe(first.id)
  const list = await (await f.call('fleet/requests')).json<{ requests: { id: string }[] }>()
  expect(list.requests.map((r) => r.id)).toEqual([second.id])
})
