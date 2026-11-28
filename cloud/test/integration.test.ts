import { it, expect } from 'vitest'
import vectors from '../../protocol/phase3/vectors.json'
import migration from '../migrations/0001_init.sql?raw'
import { createControlPlaneApp, type Bindings } from '../src'
import { sqliteDb } from '../src/db'
import { MemoryRoomHub } from '../src/hub'
import type { RoomSocket } from '../src/room/types'
import { base64, issuer, sign } from '../src/jwt'

const nodeSqlite = 'node:sqlite'
const { DatabaseSync } = await import(nodeSqlite)
const account = vectors.identities.account_id
const v = vectors.fleet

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

it('integrates T1 control plane with T2 MemoryRoomHub and fresh-VPS join_mac redemption', async () => {
  const now = v.genesis_entry.ts
  const db = sqliteDb(new DatabaseSync(':memory:'), migration)
  const key = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', key.privateKey)
  const env = { JWT_PRIVATE_JWK: JSON.stringify(jwk) } as Bindings

  const sockets: FakeSocket[] = []
  const hub = new MemoryRoomHub(undefined, async (_req, connect) => {
    const sock = new FakeSocket()
    sockets.push(sock)
    connect(sock)
    return new Response('upgraded', { status: 200 })
  })
  const app = createControlPlaneApp({ db, now: () => now, roomHub: hub })

  await db.run('INSERT INTO accounts VALUES(?,?,?,?,?)', account, 'owner', null, now, now)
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

  // 1. Seed genesis and connect Mac & VPS sockets through real /api/cp/room-ticket + /api/cp/room
  expect((await macCall('fleet/log', v.genesis_entry)).status).toBe(200)
  const macTicket = await (
    await macCall('room-ticket', {
      endpoint_fp: vectors.identities.approver.fp_hex,
      kind: 'device',
      device_id: vectors.identities.approver.device_id,
    })
  ).json<{ ticket: string }>()
  const upgradeRes = await app.request(
    issuer + '/api/cp/room?ticket=' + macTicket.ticket,
    { headers: { Upgrade: 'websocket' } },
    env,
  )
  expect(upgradeRes.status).toBe(200)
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

  // 2. Desktop mints VPS enroll token; fresh VPS redeems WITHOUT existing session & supplies opaque join_mac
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
    account: { id: string }
    access_token: string
    refresh_token: string
  }>()
  expect(freshJson.account.id).toBe(account)
  expect(freshJson.access_token).toBeTruthy()
  expect(freshJson.refresh_token).toBeTruthy()

  // Desktop sees join_mac persisted in GET /api/cp/fleet/requests AND received fleet.enroll_request over room
  const pending = await (await macCall('fleet/requests')).json<{
    requests: { id: string; join_mac: string }[]
  }>()
  expect(pending.requests).toMatchObject([{ id: freshJson.request_id, join_mac: joinMac }])
  expect(sockets[0].sent.some((m) => typeof m === 'string' && m.includes('fleet.enroll_request'))).toBe(true)

  // 3. Connect VPS to room via its freshly issued token, send challenge, verify targeted delivery to VPS only
  const vpsTicket = await (
    await app.request(
      issuer + '/api/cp/room-ticket',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + freshJson.access_token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint_fp: vectors.identities.initiator.fp_hex,
          kind: 'device',
          device_id: vectors.identities.initiator.device_id,
        }),
      },
      env,
    )
  ).json<{ ticket: string }>()
  expect(
    (
      await app.request(
        issuer + '/api/cp/room?ticket=' + vpsTicket.ticket,
        { headers: { Upgrade: 'websocket' } },
        env,
      )
    ).status,
  ).toBe(200)
  expect(sockets).toHaveLength(2)

  const chalRes = await macCall(`fleet/requests/${freshJson.request_id}/challenge`, {
    challenge_nonce: base64(new Uint8Array(16)),
    approver_public_key: v.genesis_entry.signer,
  })
  expect(chalRes.status).toBe(200)
  expect(
    sockets[1].sent.some((m) => typeof m === 'string' && m.includes('fleet.enroll_challenge')),
  ).toBe(true)
  expect(
    sockets[0].sent.some((m) => typeof m === 'string' && m.includes('fleet.enroll_challenge')),
  ).toBe(false)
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
