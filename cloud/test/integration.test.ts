import { it, expect } from 'vitest'
import vectors from '../../protocol/phase3/vectors.json'
import mig01 from '../migrations/0001_init.sql?raw'
import mig02 from '../migrations/0002_audit_columns.sql?raw'
import mig03 from '../migrations/0003_enroll_location.sql?raw'
import mig04 from '../migrations/0004_endpoint_profiles.sql?raw'
import mig05 from '../migrations/0005_stage3_kick_and_lan_guests.sql?raw'
import mig06 from '../migrations/0006_account_avatar.sql?raw'
import mig07 from '../migrations/0007_push_login_enabled.sql?raw'
const migration = mig01 + '\n' + mig02 + '\n' + mig03 + '\n' + mig04 + '\n' + mig05 + '\n' + mig06 + '\n' + mig07
import { createControlPlaneApp, type Bindings } from '../src'
import { sqliteDb } from '../src/db'
import { MemoryRoomHub } from '../src/hub'
import type { RoomSocket } from '../src/room/types'
import { base64, b64url, digest, issuer, sign, utf8 } from '../src/jwt'

const nodeSqlite = 'node:sqlite'
const { DatabaseSync } = await import(nodeSqlite)
const account = vectors.identities.account_id
const v = vectors.fleet

function importSeed(seedHex: string) {
  return crypto.subtle.importKey(
    'pkcs8',
    Uint8Array.from([
      0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
      ...seedHex.match(/../g)!.map((h) => parseInt(h, 16)),
    ]),
    'Ed25519',
    false,
    ['sign'],
  )
}

async function signRaw(priv: CryptoKey, msg: string) {
  return base64(new Uint8Array(await crypto.subtle.sign('Ed25519', priv, utf8(msg))))
}

class FakeSocket implements RoomSocket {
  sent: (string | Uint8Array)[] = []
  closed = false
  send(data: string | Uint8Array) {
    this.sent.push(data)
  }
  close() {
    this.closed = true
  }
}

it('integrates T1+T2 with signed room tickets, gated fresh-VPS join_mac claim, and multi-tab client fps', async () => {
  const now = v.genesis_entry.ts
  const db = sqliteDb(new DatabaseSync(':memory:'), migration)
  const key = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', key.privateKey)
  const env = { JWT_PRIVATE_JWK: JSON.stringify(jwk) } as Bindings
  const approverPriv = await importSeed(vectors.identities.approver.ed25519_seed_hex)
  const initPriv = await importSeed(vectors.identities.initiator.ed25519_seed_hex)

  const sockets: FakeSocket[] = []
  const hub = new MemoryRoomHub(undefined, async (_req, connect) => {
    const sock = new FakeSocket()
    sockets.push(sock)
    connect(sock)
    return new Response('upgraded', { status: 200 })
  })
  const app = createControlPlaneApp({ db, now: () => now, roomHub: hub })

  await db.run('INSERT INTO accounts(id,display_name,contact_email,created_at,updated_at) VALUES(?,?,?,?,?)', account, 'owner', null, now, now)
  await db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,reauth_at,expires_at,created_at,last_used_at) VALUES(?,?,?,'desktop','Mac',?,?,?,?)",
    'sid-mac',
    account,
    'hash-mac',
    now,
    now + 900,
    now,
    now,
  )
  const macToken = await sign(jwk, account, 'sid-mac', now)
  const macCall = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
    app.request(
      issuer + '/api/cp/' + path,
      {
        method,
        headers: { Authorization: 'Bearer ' + macToken, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    )

  // 1. Seed genesis, register Mac device, and connect Mac with signed room-ticket proof
  expect((await macCall('fleet/log', v.genesis_entry)).status).toBe(200)
  const macRegSig = await signRaw(
    approverPriv,
    `pca-register-v1:${account}:${vectors.identities.approver.device_id}:${now}`,
  )
  expect(
    (
      await macCall(
        `devices/${vectors.identities.approver.device_id}`,
        {
          public_key: vectors.identities.approver.ed25519_pub_b64,
          kind: 'device',
          name: 'Mac-Studio',
          platform: 'mac',
          ts: now,
          sig: macRegSig,
        },
        'PUT',
      )
    ).status,
  ).toBe(200)
  const macTicketSig = await signRaw(
    approverPriv,
    `pca-room-ticket-v1:${account}:device:${vectors.identities.approver.device_id}::${now}`,
  )
  const macTicket = await (
    await macCall('room-ticket', {
      public_key: vectors.identities.approver.ed25519_pub_b64,
      endpoint_fp: vectors.identities.approver.fp_hex,
      kind: 'device',
      device_id: vectors.identities.approver.device_id,
      ts: now,
      sig: macTicketSig,
    })
  ).json<{ ticket: string }>()
  expect(
    (
      await app.request(
        issuer + '/api/cp/room?ticket=' + macTicket.ticket,
        { headers: { Upgrade: 'websocket' } },
        env,
      )
    ).status,
  ).toBe(200)
  // Reusing the same one-time ticket MUST fail with 401
  expect(
    (
      await app.request(
        issuer + '/api/cp/room?ticket=' + macTicket.ticket,
        { headers: { Upgrade: 'websocket' } },
        env,
      )
    ).status,
  ).toBe(401)
  expect(sockets).toHaveLength(1)

  // 2. Fresh VPS redeems enroll_token + join_mac: MUST NOT receive account tokens before approval!
  const { enroll_token } = await (
    await macCall('enroll-tokens', { approver_public_key: v.genesis_entry.signer })
  ).json<{ enroll_token: string }>()

  const joinMac = base64(crypto.getRandomValues(new Uint8Array(32)))
  const freshRes = await app.request(
    issuer + '/api/cp/fleet/requests',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        public_key: v.add_entry.subject.public_key,
        kind: 'device',
        device_id: v.add_entry.subject.device_id,
        name: v.add_entry.subject.label,
        platform: v.add_entry.subject.platform,
        head_seq: 0,
        head_hash: v.genesis_hash,
        enroll_token,
        join_mac: joinMac,
      }),
    },
    env,
  )
  expect(freshRes.status).toBe(200)
  const freshJson = await freshRes.json<{
    request_id: string
    status: string
    poll_token: string
    access_token?: string
    refresh_token?: string
  }>()
  expect(freshJson.status).toBe('pending')
  expect(freshJson.poll_token).toBeTruthy()
  expect(freshJson.access_token).toBeUndefined()
  expect(freshJson.refresh_token).toBeUndefined()

  // Claiming before approver commits MUST return authorization_pending
  const claimSig = await signRaw(initPriv, 'pca-join-claim-v1:' + freshJson.request_id)
  const earlyClaim = await app.request(
    issuer + `/api/cp/fleet/requests/${freshJson.request_id}/claim`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_token: freshJson.poll_token, sig: claimSig }),
    },
    env,
  )
  expect(earlyClaim.status).toBe(400)
  expect((await earlyClaim.json<{ error: string }>()).error).toBe('authorization_pending')

  // Desktop sees join_mac persisted and receives fleet.enroll_request over room
  const pending = await (await macCall('fleet/requests')).json<{
    requests: { id: string; join_mac: string }[]
  }>()
  expect(pending.requests).toMatchObject([{ id: freshJson.request_id, join_mac: joinMac }])
  expect(sockets[0].sent.some((m) => typeof m === 'string' && m.includes('fleet.enroll_request'))).toBe(true)

  // Desktop issues challenge and commits signed add entry
  const chNonce = base64(new Uint8Array(16))
  const chSig = await signRaw(approverPriv, `pca-challenge-v1:${freshJson.request_id}:qr:${chNonce}`)
  expect(
    (
      await macCall(`fleet/requests/${freshJson.request_id}/challenge`, {
        challenge_nonce: chNonce,
        approver_public_key: v.genesis_entry.signer,
        approver_sig: chSig,
        mode: 'qr',
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await macCall(`fleet/requests/${freshJson.request_id}/resolve`, {
        status: 'approved',
        fleet_entry: v.add_entry,
      })
    ).status,
  ).toBe(200)

  // NOW VPS claims credentials once with Ed25519 proof; replay fails!
  const claimed = await app.request(
    issuer + `/api/cp/fleet/requests/${freshJson.request_id}/claim`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_token: freshJson.poll_token, sig: claimSig }),
    },
    env,
  )
  expect(claimed.status).toBe(200)
  const claimedJson = await claimed.json<{ account: { id: string }; access_token: string; refresh_token: string }>()
  expect(claimedJson.account.id).toBe(account)
  expect(claimedJson.access_token).toBeTruthy()
  expect(
    (
      await app.request(
        issuer + `/api/cp/fleet/requests/${freshJson.request_id}/claim`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ poll_token: freshJson.poll_token, sig: claimSig }),
        },
        env,
      )
    ).status,
  ).toBe(400)

  // 3. Two browser tabs sharing the same client key get distinct per-tab room fingerprints
  const tab1Sig = await signRaw(initPriv, `pca-room-ticket-v1:${account}:client::tab-1:${now}`)
  const tab2Sig = await signRaw(initPriv, `pca-room-ticket-v1:${account}:client::tab-2:${now}`)
  const t1 = await (
    await macCall('room-ticket', {
      public_key: vectors.identities.initiator.ed25519_pub_b64,
      kind: 'client',
      tab_id: 'tab-1',
      ts: now,
      sig: tab1Sig,
    })
  ).json<{ endpoint_fp: string }>()
  const t2 = await (
    await macCall('room-ticket', {
      public_key: vectors.identities.initiator.ed25519_pub_b64,
      kind: 'client',
      tab_id: 'tab-2',
      ts: now,
      sig: tab2Sig,
    })
  ).json<{ endpoint_fp: string }>()
  expect(t1.endpoint_fp).toMatch(/^[0-9a-f]{32}$/)
  expect(t2.endpoint_fp).toMatch(/^[0-9a-f]{32}$/)
  expect(t1.endpoint_fp).not.toBe(t2.endpoint_fp)

  // Connect tab-1 to AccountRoom and keep tab-2 ticket unconsumed, then remove initiator:
  // BOTH live tab-1 socket MUST be evicted AND unconsumed tab-2 ticket MUST be invalidated!
  expect(
    (
      await app.request(
        issuer + '/api/cp/room?ticket=' + (t1 as unknown as { ticket: string }).ticket,
        { headers: { Upgrade: 'websocket' } },
        env,
      )
    ).status,
  ).toBe(200)
  expect(sockets).toHaveLength(2)
  expect(sockets[1].closed).toBe(false)
  const { jcsDumps } = await import('../../web/src/core/cp-types')
  const remUnsigned = {
    v: 1,
    account_id: account,
    seq: 2,
    prev_hash: v.add_hash,
    op: 'remove',
    subject: v.add_entry.subject,
    ts: now,
    signer: v.genesis_entry.signer,
  }
  const remSig = await signRaw(approverPriv, 'pca-fleet-v1:' + jcsDumps(remUnsigned))
  expect((await macCall('fleet/log', { ...remUnsigned, sig: remSig })).status).toBe(200)
  expect(sockets[1].closed).toBe(true)
  expect(sockets[0].closed).toBe(false)
  expect(
    (
      await app.request(
        issuer + '/api/cp/room?ticket=' + (t2 as unknown as { ticket: string }).ticket,
        { headers: { Upgrade: 'websocket' } },
        env,
      )
    ).status,
  ).toBe(401)
})

it('binds desktop OAuth linking to Bearer session without relying on browser account cookies', async () => {
  const now = v.genesis_entry.ts
  const db = sqliteDb(new DatabaseSync(':memory:'), migration)
  const key = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', key.privateKey)
  const env = {
    JWT_PRIVATE_JWK: JSON.stringify(jwk),
    WECHAT_APP_ID: 'wx-app',
    WECHAT_APP_SECRET: 'wx-secret',
  } as Bindings
  const app = createControlPlaneApp({
    db,
    now: () => now,
    fetch: async () => Response.json({ openid: 'wx-linked-1', unionid: 'u-linked' }),
  })
  await db.run('INSERT INTO accounts(id,display_name,contact_email,created_at,updated_at) VALUES(?,?,?,?,?)', account, 'desktop-user', 'u@example.com', now, now)
  await db.run(
    "INSERT INTO identities(id,account_id,provider,namespace,subject,email,email_verified_at,created_at) VALUES('id1',?,'email','pca-email','u@example.com','u@example.com',?,?)",
    account,
    now,
    now,
  )
  await db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,reauth_at,expires_at,created_at,last_used_at) VALUES('sid-desk',?,'h-desk','desktop','Mac',?,?,?,?)",
    account,
    now,
    now + 3600,
    now,
    now,
  )
  const deskToken = await sign(jwk, account, 'sid-desk', now)
  const verifier = 'v'.repeat(48)
  const challenge = b64url(await digest(utf8(verifier)))
  const startRes = await app.request(
    issuer + '/api/auth/oauth/wechat/link-start',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + deskToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_redirect_uri: 'http://127.0.0.1:8787/api/account/callback',
        app_code_challenge: challenge,
        app_state: 'st1',
      }),
    },
    env,
  )
  expect(startRes.status).toBe(200)
  const { authorize_url } = await startRes.json<{ authorize_url: string }>()
  // Browser opens authorize_url WITHOUT any existing account cookie!
  const contRes = await app.request(authorize_url, {}, env)
  expect(contRes.status).toBe(302)
  const oauthCookie = contRes.headers.get('set-cookie')!.split(';')[0]
  const state = new URL(contRes.headers.get('location')!).searchParams.get('state')!
  const cbRes = await app.request(
    issuer + `/api/auth/oauth/wechat/callback?code=ok&state=${state}`,
    { headers: { Cookie: oauthCookie } },
    env,
  )
  expect(cbRes.status).toBe(302)
  expect(cbRes.headers.get('location')).toContain('http://127.0.0.1:8787/api/account/callback?code=')
  const ids = await db.rows<{ provider: string; account_id: string }>('SELECT provider,account_id FROM identities')
  expect(ids.map((r) => r.provider).sort()).toEqual(['email', 'wechat'])
  expect(ids.every((r) => r.account_id === account)).toBe(true)
})

it('redirects browser HTML OAuth callbacks back to /#/account on success and /?auth_error= on failure', async () => {
  const now = v.genesis_entry.ts
  const db = sqliteDb(new DatabaseSync(':memory:'), migration)
  const key = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', key.privateKey)
  const env = {
    JWT_PRIVATE_JWK: JSON.stringify(jwk),
    WECHAT_APP_ID: 'wx-app',
    WECHAT_APP_SECRET: 'wx-secret',
  } as Bindings
  let mode: 'ok' | 'err' = 'ok'
  const app = createControlPlaneApp({
    db,
    now: () => now,
    fetch: async () =>
      mode === 'ok'
        ? Response.json({ openid: 'wx-user-1', unionid: 'u1' })
        : Response.json({ errcode: 40029, errmsg: 'invalid code' }),
  })
  const runFlow = async () => {
    const start = await app.request(issuer + '/api/auth/oauth/wechat/start', {}, env)
    expect(start.status).toBe(302)
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!
    const cookie = start.headers.get('set-cookie')!.split(';')[0]
    return app.request(
      issuer + '/api/auth/oauth/wechat/callback?code=abc&state=' + state,
      { headers: { Cookie: cookie, Accept: 'text/html,application/xhtml+xml' } },
      env,
    )
  }
  const okRes = await runFlow()
  expect(okRes.status).toBe(302)
  expect(okRes.headers.get('location')).toBe('/#/account')
  expect(okRes.headers.get('set-cookie')).toMatch(/__Host-pca_session=/)

  mode = 'err'
  const errRes = await runFlow()
  expect(errRes.status).toBe(302)
  expect(errRes.headers.get('location')).toBe('/?auth_error=INVALID_PROVIDER_RESPONSE#/account')
})

it('rejects duplicate active Fleet members, expired approved claims, and applies all forward migrations', async () => {
  const { jcsDumps } = await import('../../web/src/core/cp-types')
  let clock = v.genesis_entry.ts
  const db = sqliteDb(new DatabaseSync(':memory:'), migration)
  const key = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', key.privateKey)
  const env = { JWT_PRIVATE_JWK: JSON.stringify(jwk) } as Bindings
  const approverPriv = await importSeed(vectors.identities.approver.ed25519_seed_hex)
  const initPriv = await importSeed(vectors.identities.initiator.ed25519_seed_hex)
  const app = createControlPlaneApp({ db, now: () => clock })
  await db.run('INSERT INTO accounts(id,display_name,contact_email,created_at,updated_at) VALUES(?,?,?,?,?)', account, 'owner', null, clock, clock)
  await db.run(
    "INSERT INTO sessions(id,account_id,refresh_hash,client_kind,client_label,reauth_at,expires_at,created_at,last_used_at) VALUES('sid',?,'h','desktop','Mac',?,?,?,?)",
    account,
    clock,
    clock + 3600,
    clock,
    clock,
  )
  const tok = await sign(jwk, account, 'sid', clock)
  const call = (p: string, b?: unknown) =>
    app.request(
      issuer + '/api/cp/' + p,
      {
        method: b === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
        body: b === undefined ? undefined : JSON.stringify(b),
      },
      env,
    )

  // Duplicate active member in Fleet Log MUST be rejected with 409
  expect((await call('fleet/log', v.genesis_entry)).status).toBe(200)
  expect((await call('fleet/log', v.add_entry)).status).toBe(200)
  const dupNoSig = {
    ...v.add_entry,
    seq: 2,
    prev_hash: v.add_hash,
    ts: clock + 120,
  }
  const { sig: _drop, ...dupUnsigned } = dupNoSig
  const dupSig = await signRaw(approverPriv, 'pca-fleet-v1:' + jcsDumps(dupUnsigned))
  expect((await call('fleet/log', { ...dupUnsigned, sig: dupSig })).status).toBe(409)

  // Approved claim past expires_at MUST fail with 400 expired_token
  const { enroll_token } = await (
    await call('enroll-tokens', { approver_public_key: v.genesis_entry.signer })
  ).json<{ enroll_token: string }>()
  const joinRes = await (
    await app.request(
      issuer + '/api/cp/fleet/requests',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          public_key: v.add_entry.subject.public_key,
          kind: 'device',
          device_id: v.add_entry.subject.device_id,
          name: 'Late-VPS',
          platform: 'linux',
          head_seq: 1,
          head_hash: v.add_hash,
          enroll_token,
          join_mac: base64(crypto.getRandomValues(new Uint8Array(32))),
        }),
      },
      env,
    )
  ).json<{ request_id: string; poll_token: string }>()
  await db.run("UPDATE enroll_requests SET status='approved' WHERE id=?", joinRes.request_id)
  clock += 301
  const lateSig = await signRaw(initPriv, 'pca-join-claim-v1:' + joinRes.request_id)
  const lateClaim = await app.request(
    issuer + `/api/cp/fleet/requests/${joinRes.request_id}/claim`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_token: joinRes.poll_token, sig: lateSig }),
    },
    env,
  )
  expect(lateClaim.status).toBe(400)
  expect((await lateClaim.json<{ error: string }>()).error).toBe('expired_token')

  // Sequential migrations 0001 -> 0002 -> 0003 apply cleanly on a fresh D1 DB
  const freshDb = new DatabaseSync(':memory:')
  freshDb.exec(mig01)
  freshDb.exec(mig02)
  freshDb.exec(mig03)
  const cols = freshDb
    .prepare('PRAGMA table_info(enroll_requests)')
    .all()
    .map((r: Record<string, unknown>) => r.name)
  expect(cols).toEqual(
    expect.arrayContaining([
      'join_mac',
      'poll_token_hash',
      'claimed_at',
      'location_json',
      'response_proof_json',
      'verify_attempts',
      'auto_eligible',
      'supports_pin6',
      'challenge_mode',
    ]),
  )
  const txCols = freshDb
    .prepare('PRAGMA table_info(login_transactions)')
    .all()
    .map((r: Record<string, unknown>) => r.name)
  expect(txCols).toEqual(expect.arrayContaining(['link_session_id', 'link_token_hash']))
  const rtCols = freshDb
    .prepare('PRAGMA table_info(room_tickets)')
    .all()
    .map((r: Record<string, unknown>) => r.name)
  expect(rtCols).toContain('key_fp')
})
