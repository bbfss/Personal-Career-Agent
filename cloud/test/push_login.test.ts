import { expect, it, vi } from 'vitest'
import vectors from '../../protocol/phase3/vectors.json'
import mig01 from '../migrations/0001_init.sql?raw'
import mig02 from '../migrations/0002_audit_columns.sql?raw'
import mig03 from '../migrations/0003_enroll_location.sql?raw'
import mig04 from '../migrations/0004_endpoint_profiles.sql?raw'
import mig05 from '../migrations/0005_stage3_kick_and_lan_guests.sql?raw'
import mig06 from '../migrations/0006_account_avatar.sql?raw'
import mig07 from '../migrations/0007_push_login_enabled.sql?raw'
import { jcsDumps } from '../../web/src/core/cp-types'
import { computePin6Tag, pin6SigParts } from '../../web/src/core/tunnel/fleet'
import { createControlPlaneApp, type Bindings } from '../src'
import { sqliteDb } from '../src/db'
import { base64, issuer, sign, utf8 } from '../src/jwt'

const migration = [mig01, mig02, mig03, mig04, mig05, mig06, mig07].join('\n')
const nodeSqlite = 'node:sqlite'
const { DatabaseSync } = await import(nodeSqlite)
const account = vectors.identities.account_id
const v = vectors.fleet

async function vectorSigningKey(seedHex: string) {
  const seed = Uint8Array.from(seedHex.match(/../g)!, (b) => parseInt(b, 16))
  const pkcs8 = new Uint8Array(48)
  pkcs8.set([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20], 0)
  pkcs8.set(seed, 16)
  return crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', false, ['sign'])
}

async function signBytes(key: CryptoKey, ...parts: (string | Uint8Array)[]) {
  const bufs = parts.map((p) => (typeof p === 'string' ? utf8(p) : p))
  const out = new Uint8Array(bufs.reduce((n, b) => n + b.length, 0))
  let i = 0
  for (const b of bufs) {
    out.set(b, i)
    i += b.length
  }
  return base64(new Uint8Array(await crypto.subtle.sign('Ed25519', key, out)))
}

async function setup() {
  const now = v.genesis_entry.ts
  const db = sqliteDb(new DatabaseSync(':memory:'), migration)
  const jwtKey = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', jwtKey.privateKey)
  const env = {
    JWT_PRIVATE_JWK: JSON.stringify(jwk),
    EMAIL_IP_LIMIT: { limit: async () => ({ success: true }) },
  } as unknown as Bindings
  const roomNotifier = vi.fn(async () => {})
  const app = createControlPlaneApp({ db, now: () => now, roomNotifier })
  await db.run('INSERT INTO accounts(id,display_name,contact_email,created_at,updated_at) VALUES(?,?,?,?,?)', account, 'Owner', 'owner@example.com', now, now)
  await db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,reauth_at,expires_at,created_at,last_used_at) VALUES(?,?,?,'desktop','Mac',?,?,?,?)",
    'sid-owner',
    account,
    'hash-owner',
    now,
    now + 900,
    now,
    now,
  )
  const ownerToken = await sign(jwk, account, 'sid-owner', now)
  const approverKey = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  const approverPub = v.genesis_entry.signer

  const api = (path: string, body?: unknown, auth?: string) =>
    app.request(
      issuer + path,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(auth ? { Authorization: 'Bearer ' + auth } : {}),
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    )

  expect((await api('/api/cp/fleet/log', v.genesis_entry, ownerToken)).status).toBe(200)
  return { app, api, db, env, now, ownerToken, approverKey, approverPub, roomNotifier }
}

it('completes end-to-end web remote push login via pin6 approval and issues HttpOnly cookie session', async () => {
  const f = await setup()
  const mobilePair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const mobilePub = base64(new Uint8Array(await crypto.subtle.exportKey('raw', mobilePair.publicKey)))

  // 1. Mobile starts unauthenticated push login by email
  const startRes = await f.api('/api/auth/push/start', {
    email: 'owner@example.com',
    public_key: mobilePub,
    kind: 'client',
    name: 'iPhone · Safari',
    platform: 'web',
  })
  expect(startRes.status).toBe(200)
  const start = await startRes.json<{
    request_id: string
    poll_token: string
    expires_at: number
    head_seq: number
    head_hash: string
  }>()
  expect(start.head_seq).toBe(0)
  expect(start.head_hash).toBe(v.genesis_hash)
  expect(f.roomNotifier).toHaveBeenCalledWith(
    account,
    expect.objectContaining({
      type: 'fleet.enroll_request',
      request_id: start.request_id,
      auto_eligible: false,
      supports_pin6: true,
    }),
    expect.anything(),
  )

  // 2. Approver sees pending request with auto_eligible=false and issues pin6 challenge
  const pendingList = await (await f.api('/api/cp/fleet/requests', undefined, f.ownerToken)).json<{
    requests: { id: string; auto_eligible: boolean; supports_pin6: boolean }[]
  }>()
  expect(pendingList.requests).toHaveLength(1)
  expect(pendingList.requests[0]).toMatchObject({
    id: start.request_id,
    auto_eligible: false,
    supports_pin6: true,
  })

  const nonce = base64(crypto.getRandomValues(new Uint8Array(16)))
  const pin = '482916'
  const chSig = await signBytes(f.approverKey, `pca-challenge-v1:${start.request_id}:pin6:${nonce}`)
  expect(
    (
      await f.api(
        `/api/cp/fleet/requests/${start.request_id}/challenge`,
        { challenge_nonce: nonce, approver_public_key: f.approverPub, approver_sig: chSig, mode: 'pin6' },
        f.ownerToken,
      )
    ).status,
  ).toBe(200)

  // 3. Mobile polls status and sees challenge_nonce + mode=pin6
  const st1 = await (
    await f.api('/api/auth/push/status', { request_id: start.request_id, poll_token: start.poll_token })
  ).json<{ status: string; challenge_nonce: string; challenge_mode: string; approver_public_key: string }>()
  expect(st1).toMatchObject({
    status: 'pending',
    challenge_nonce: nonce,
    challenge_mode: 'pin6',
    approver_public_key: f.approverPub,
  })

  // 4. Mobile computes pin6 tag + Ed25519 signature and posts to /api/auth/push/respond
  const tag = await computePin6Tag(
    start.request_id,
    mobilePub,
    f.approverPub,
    { seq: start.head_seq, hash: start.head_hash },
    nonce,
    pin,
  )
  const respSig = await signBytes(mobilePair.privateKey, ...pin6SigParts(start.request_id, nonce, 1, tag))
  const respRes = await f.api('/api/auth/push/respond', {
    request_id: start.request_id,
    poll_token: start.poll_token,
    pin_tag: base64(tag),
    attempt: 1,
    sig: respSig,
  })
  expect(respRes.status).toBe(200)

  // Cannot claim before approver resolves fleet entry
  const claimSig = await signBytes(mobilePair.privateKey, 'pca-push-claim-v1:' + start.request_id)
  expect(
    (
      await f.api('/api/auth/push/claim', {
        request_id: start.request_id,
        poll_token: start.poll_token,
        sig: claimSig,
      })
    ).status,
  ).toBe(400)

  // 5. Approver appends op="add" and resolves request as approved
  const addUnsigned = {
    v: 1,
    account_id: account,
    seq: 1,
    prev_hash: v.genesis_hash,
    op: 'add',
    subject: { public_key: mobilePub, kind: 'client', label: 'iPhone · Safari', platform: 'web' },
    scopes: ['read', 'operate'],
    targets: '*',
    ts: f.now + 5,
    signer: f.approverPub,
  }
  const addEntry = {
    ...addUnsigned,
    sig: await signBytes(f.approverKey, 'pca-fleet-v1:' + jcsDumps(addUnsigned)),
  }
  expect(
    (
      await f.api(
        `/api/cp/fleet/requests/${start.request_id}/resolve`,
        { status: 'approved', fleet_entry: addEntry },
        f.ownerToken,
      )
    ).status,
  ).toBe(200)

  // 6. Mobile claims session -> gets Set-Cookie __Host-pca_session and cannot replay claim
  const claimRes = await f.api('/api/auth/push/claim', {
    request_id: start.request_id,
    poll_token: start.poll_token,
    sig: claimSig,
  })
  expect(claimRes.status).toBe(200)
  const setCookie = claimRes.headers.get('set-cookie') ?? ''
  expect(setCookie).toContain('__Host-pca_session=')
  const claimedBody = await claimRes.json<{ ok: boolean; account: { id: string } }>()
  expect(claimedBody).toMatchObject({ ok: true, account: { id: account } })

  // Replay claim fails
  expect(
    (
      await f.api('/api/auth/push/claim', {
        request_id: start.request_id,
        poll_token: start.poll_token,
        sig: claimSig,
      })
    ).status,
  ).toBe(400)
})

it('rejects unknown accounts and already-enrolled device keys on push start', async () => {
  const f = await setup()
  const freshPair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const freshPub = base64(new Uint8Array(await crypto.subtle.exportKey('raw', freshPair.publicKey)))

  const unknownRes = await f.api('/api/auth/push/start', {
    email: 'nobody@example.com',
    public_key: freshPub,
    kind: 'client',
    name: 'iPhone',
    platform: 'web',
  })
  expect(unknownRes.status).toBe(404)
  expect(await unknownRes.json()).toMatchObject({ error: 'NO_TRUSTED_DEVICE' })

  const dupRes = await f.api('/api/auth/push/start', {
    email: 'owner@example.com',
    public_key: f.approverPub,
    kind: 'device',
    device_id: 'dev-1',
    name: 'Mac',
    platform: 'mac',
  })
  expect(dupRes.status).toBe(409)
  expect(await dupRes.json()).toMatchObject({ error: 'DEVICE_ALREADY_ENROLLED' })
})

it('issues desktop bearer tokens when claiming a device push login', async () => {
  const f = await setup()
  const deskPair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const deskPub = base64(new Uint8Array(await crypto.subtle.exportKey('raw', deskPair.publicKey)))

  const start = await (
    await f.api('/api/auth/push/start', {
      email: 'owner@example.com',
      public_key: deskPub,
      kind: 'device',
      device_id: 'new-mac-id',
      name: 'Office Mac',
      platform: 'mac',
    })
  ).json<{ request_id: string; poll_token: string; head_seq: number; head_hash: string }>()

  const nonce = base64(crypto.getRandomValues(new Uint8Array(16)))
  const chSig = await signBytes(f.approverKey, `pca-challenge-v1:${start.request_id}:pin6:${nonce}`)
  expect(
    (
      await f.api(
        `/api/cp/fleet/requests/${start.request_id}/challenge`,
        { challenge_nonce: nonce, approver_public_key: f.approverPub, approver_sig: chSig, mode: 'pin6' },
        f.ownerToken,
      )
    ).status,
  ).toBe(200)

  const addUnsigned = {
    v: 1,
    account_id: account,
    seq: 1,
    prev_hash: v.genesis_hash,
    op: 'add',
    subject: {
      public_key: deskPub,
      kind: 'device',
      device_id: 'new-mac-id',
      label: 'Office Mac',
      platform: 'mac',
    },
    scopes: ['read', 'operate'],
    targets: '*',
    ts: f.now + 5,
    signer: f.approverPub,
  }
  const addEntry = {
    ...addUnsigned,
    sig: await signBytes(f.approverKey, 'pca-fleet-v1:' + jcsDumps(addUnsigned)),
  }
  expect(
    (
      await f.api(
        `/api/cp/fleet/requests/${start.request_id}/resolve`,
        { status: 'approved', fleet_entry: addEntry },
        f.ownerToken,
      )
    ).status,
  ).toBe(200)

  const claimSig = await signBytes(deskPair.privateKey, 'pca-push-claim-v1:' + start.request_id)
  const claimRes = await f.api('/api/auth/push/claim', {
    request_id: start.request_id,
    poll_token: start.poll_token,
    sig: claimSig,
  })
  expect(claimRes.status).toBe(200)
  const body = await claimRes.json<{ ok: boolean; access_token: string; refresh_token: string; session_token: string }>()
  expect(body.ok).toBe(true)
  expect(body.access_token).toBeTruthy()
  expect(body.refresh_token).toBeTruthy()
  expect(body.session_token).toBe(body.access_token)
})

it('cancels pending push login, reports online approver count, enforces reauth_at=0, and honors claim grace window', async () => {
  let clock = v.genesis_entry.ts
  const db = sqliteDb(new DatabaseSync(':memory:'), migration)
  const jwtKey = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', jwtKey.privateKey)
  const env = {
    JWT_PRIVATE_JWK: JSON.stringify(jwk),
    EMAIL_IP_LIMIT: { limit: async () => ({ success: true }) },
  } as unknown as Bindings
  const roomNotifier = vi.fn(async () => {})
  const onlineSet = new Set<string>()
  const app = createControlPlaneApp({
    db,
    now: () => clock,
    roomNotifier,
    onlineEndpoints: async () => onlineSet,
  })
  await db.run('INSERT INTO accounts(id,display_name,contact_email,created_at,updated_at) VALUES(?,?,?,?,?)', account, 'Owner', 'owner@example.com', clock, clock)
  await db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,reauth_at,expires_at,created_at,last_used_at) VALUES(?,?,?,'desktop','Mac',?,?,?,?)",
    'sid-owner',
    account,
    'hash-owner',
    clock,
    clock + 900,
    clock,
    clock,
  )
  const ownerToken = await sign(jwk, account, 'sid-owner', clock)
  const approverKey = await vectorSigningKey(vectors.identities.approver.ed25519_seed_hex)
  const approverPub = v.genesis_entry.signer
  const api = (path: string, body?: unknown, auth?: string) =>
    app.request(
      issuer + path,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(auth ? { Authorization: 'Bearer ' + auth } : {}),
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    )
  expect((await api('/api/cp/fleet/log', v.genesis_entry, ownerToken)).status).toBe(200)

  // 1. No online approvers -> approvers_online === 0, then cancel removes pending row and notifies room
  const pair1 = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const pub1 = base64(new Uint8Array(await crypto.subtle.exportKey('raw', pair1.publicKey)))
  const s1 = await (
    await api('/api/auth/push/start', {
      email: 'owner@example.com',
      public_key: pub1,
      kind: 'client',
      name: 'iPhone',
      platform: 'web',
    })
  ).json<{ request_id: string; poll_token: string; approvers_online: number | null }>()
  expect(s1.approvers_online).toBe(0)

  const cancelRes = await api('/api/auth/push/cancel', { request_id: s1.request_id, poll_token: s1.poll_token })
  expect(cancelRes.status).toBe(200)
  expect(await cancelRes.json()).toEqual({ ok: true, cancelled: true })
  expect(roomNotifier).toHaveBeenCalledWith(
    account,
    expect.objectContaining({ type: 'fleet.enroll_resolved', request_id: s1.request_id, status: 'cancelled' }),
    expect.anything(),
  )
  const pendingAfterCancel = await (await api('/api/cp/fleet/requests', undefined, ownerToken)).json<{
    requests: unknown[]
  }>()
  expect(pendingAfterCancel.requests).toHaveLength(0)

  // 2. Online approver detected, approved near expiry, still claimable within +120s grace, and session has reauth_at=0
  const { fingerprint } = await import('../src/directory/devices')
  onlineSet.add(await fingerprint(approverPub))
  const pair2 = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const pub2 = base64(new Uint8Array(await crypto.subtle.exportKey('raw', pair2.publicKey)))
  const s2 = await (
    await api('/api/auth/push/start', {
      email: 'owner@example.com',
      public_key: pub2,
      kind: 'client',
      name: 'iPhone 2',
      platform: 'web',
    })
  ).json<{ request_id: string; poll_token: string; expires_at: number; approvers_online: number | null }>()
  expect(s2.approvers_online).toBe(1)

  // Approve 5 seconds before expiry
  clock = s2.expires_at - 5
  const nonce = base64(crypto.getRandomValues(new Uint8Array(16)))
  const chSig = await signBytes(approverKey, `pca-challenge-v1:${s2.request_id}:pin6:${nonce}`)
  expect(
    (
      await api(
        `/api/cp/fleet/requests/${s2.request_id}/challenge`,
        { challenge_nonce: nonce, approver_public_key: approverPub, approver_sig: chSig, mode: 'pin6' },
        ownerToken,
      )
    ).status,
  ).toBe(200)
  const addUnsigned = {
    v: 1,
    account_id: account,
    seq: 1,
    prev_hash: v.genesis_hash,
    op: 'add',
    subject: { public_key: pub2, kind: 'client', label: 'iPhone 2', platform: 'web' },
    scopes: ['read'],
    targets: '*',
    ts: clock,
    signer: approverPub,
  }
  const addEntry = {
    ...addUnsigned,
    sig: await signBytes(approverKey, 'pca-fleet-v1:' + jcsDumps(addUnsigned)),
  }
  expect(
    (
      await api(
        `/api/cp/fleet/requests/${s2.request_id}/resolve`,
        { status: 'approved', fleet_entry: addEntry },
        ownerToken,
      )
    ).status,
  ).toBe(200)

  // 30s AFTER original expires_at (still inside +120s approval grace window) -> claim succeeds!
  clock = s2.expires_at + 30
  const claimSig = await signBytes(pair2.privateKey, 'pca-push-claim-v1:' + s2.request_id)
  const claimRes = await api('/api/auth/push/claim', {
    request_id: s2.request_id,
    poll_token: s2.poll_token,
    sig: claimSig,
  })
  expect(claimRes.status).toBe(200)
  const [sessRow] = await db.rows<{ reauth_at: number }>(
    "SELECT reauth_at FROM sessions WHERE account_id=? AND client_kind='web' ORDER BY created_at DESC LIMIT 1",
    account,
  )
  expect(sessRow.reauth_at).toBe(0)
})

it('defaults push_login_enabled to true and blocks /api/auth/push/start when disabled via PATCH /api/cp/me', async () => {
  const { app, api, env, ownerToken, db } = await setup()
  const me1 = await app.request(issuer + '/api/cp/me', {
    headers: { Authorization: 'Bearer ' + ownerToken },
  }, env)
  expect(me1.status).toBe(200)
  expect((await me1.json<{ account: { push_login_enabled: boolean } }>()).account.push_login_enabled).toBe(true)

  // Disable push login via PATCH /api/cp/me
  const offRes = await app.request(issuer + '/api/cp/me', {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ push_login_enabled: false }),
  }, env)
  expect(offRes.status).toBe(200)
  expect((await offRes.json<{ account: { push_login_enabled: boolean } }>()).account.push_login_enabled).toBe(false)

  // Starting push login now fails with 403 PUSH_LOGIN_DISABLED
  const pair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const pub = base64(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  const blocked = await api('/api/auth/push/start', {
    email: 'owner@example.com',
    public_key: pub,
    kind: 'client',
    name: 'Blocked Phone',
    platform: 'web',
  })
  expect(blocked.status).toBe(403)
  expect((await blocked.json<{ error: string }>()).error).toBe('PUSH_LOGIN_DISABLED')

  // Re-enable push login -> push/start works again
  const onRes = await app.request(issuer + '/api/cp/me', {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ push_login_enabled: true }),
  }, env)
  expect(onRes.status).toBe(200)
  expect((await onRes.json<{ account: { push_login_enabled: boolean } }>()).account.push_login_enabled).toBe(true)

  const okStart = await api('/api/auth/push/start', {
    email: 'owner@example.com',
    public_key: pub,
    kind: 'client',
    name: 'Allowed Phone',
    platform: 'web',
  })
  expect(okStart.status).toBe(200)
  // Toggling off again expires the pending push request
  const offAgain = await app.request(issuer + '/api/cp/me', {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ push_login_enabled: false }),
  }, env)
  expect(offAgain.status).toBe(200)
  const pending = await db.rows<{ status: string }>(
    "SELECT status FROM enroll_requests WHERE account_id=? AND status='pending'",
    account,
  )
  expect(pending).toHaveLength(0)
})
