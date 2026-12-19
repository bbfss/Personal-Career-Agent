import { expect, it } from 'vitest'
import mig01 from '../migrations/0001_init.sql?raw'
import mig02 from '../migrations/0002_audit_columns.sql?raw'
import mig03 from '../migrations/0003_enroll_location.sql?raw'
import mig04 from '../migrations/0004_endpoint_profiles.sql?raw'
import mig05 from '../migrations/0005_stage3_kick_and_lan_guests.sql?raw'
import mig06 from '../migrations/0006_account_avatar.sql?raw'
import mig07 from '../migrations/0007_push_login_enabled.sql?raw'
import mig08 from '../migrations/0008_device_access_codes.sql?raw'
import { createControlPlaneApp, type Bindings } from '../src'
import { sqliteDb } from '../src/db'
import { digest, hex, issuer, sign, utf8 } from '../src/jwt'

const migration = [mig01, mig02, mig03, mig04, mig05, mig06, mig07, mig08].join('\n')
const nodeSqlite = 'node:sqlite'
const { DatabaseSync } = await import(nodeSqlite)

async function setup() {
  let now = 1_760_000_000
  const db = sqliteDb(new DatabaseSync(':memory:'), migration)
  const jwtKey = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', jwtKey.privateKey)
  const env = { JWT_PRIVATE_JWK: JSON.stringify(jwk), DB: {} as never } as unknown as Bindings
  const app = createControlPlaneApp({
    db,
    now: () => now,
    onlineEndpoints: async () => new Set(['fp-host-1']),
  })
  const makeAccount = async (id: string, name: string) => {
    await db.run('INSERT INTO accounts(id, display_name, created_at, updated_at) VALUES (?,?,?,?)', id, name, now, now)
    await db.run(
      'INSERT INTO sessions(id, account_id, refresh_hash, client_kind, client_label, reauth_at, expires_at, created_at, last_used_at) VALUES (?,?,?,?,?,?,?,?,?)',
      `sid-${id}`,
      id,
      `refresh-${id}`,
      'device',
      name,
      now,
      now + 86400,
      now,
      now,
    )
    const token = await sign(jwk, id, `sid-${id}`, now)
    return { id, token }
  }
  const hashOf = async (code: string, pwd: string) =>
    hex(await digest(utf8(`pca-dc-v1:${code.replace(/[\s-]+/g, '')}:${pwd.replace(/[\s-]+/g, '').toUpperCase()}`)))
  return {
    app,
    db,
    env,
    makeAccount,
    hashOf,
    advance: (sec: number) => {
      now += sec
    },
  }
}

it('publishes hashed device code, resolves routes for signed-in and anonymous clients, enforces 5-attempt lockout, and resets on password rotation', async () => {
  const { app, db, env, makeAccount, hashOf, advance } = await setup()
  const hostAcc = await makeAccount('acc-host', 'Host Owner')
  const otherAcc = await makeAccount('acc-other', 'Other User')

  await db.run(
    'INSERT INTO devices(account_id, device_id, public_key, endpoint_fp, kind, name, platform, capabilities_json, route_hints_json, last_seen_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    hostAcc.id,
    'dev-mac-1',
    'pub-mac-1',
    'fp-host-1',
    'device',
    '黄十七的Mac mini',
    'mac',
    '[]',
    JSON.stringify([{ kind: 'tailscale', url: 'https://mac.tail.ts.net' }]),
    1_760_000_000,
    1_760_000_000,
  )

  const pwdHash = await hashOf('482910356', 'K7M49P')
  const putRes = await app.request(
    '/api/cp/device-code',
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${hostAcc.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: 'dev-mac-1',
        device_code: '482 910 356',
        password_hash: pwdHash,
        enabled: true,
        name: '黄十七的Mac mini',
        platform: 'mac',
        route_hints: [{ kind: 'lan', url: 'http://192.168.1.30:8787' }],
      }),
    },
    env,
  )
  expect(putRes.status).toBe(200)

  // Another account cannot hijack an existing 9-digit device code
  const hijackRes = await app.request(
    '/api/cp/device-code',
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${otherAcc.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: 'dev-evil',
        device_code: '482910356',
        password_hash: pwdHash,
        enabled: true,
        name: 'Evil',
        platform: 'linux',
        route_hints: [],
      }),
    },
    env,
  )
  expect(hijackRes.status).toBe(409)

  // Anonymous/other client resolves with formatted code + password and receives merged live + stored routes
  const okAnon = await app.request(
    '/api/cp/device-code/resolve',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: '482 910 356', password: 'k7m 49p' }),
    },
    env,
  )
  expect(okAnon.status).toBe(200)
  const resolved = (await okAnon.json()) as {
    device_id: string
    name: string
    online: boolean
    same_account: boolean
    route_hints: { kind: string; url: string }[]
  }
  expect(resolved.device_id).toBe('dev-mac-1')
  expect(resolved.name).toBe('黄十七的Mac mini')
  expect(resolved.online).toBe(true)
  expect(resolved.same_account).toBe(false)
  expect(resolved.route_hints.map((r) => r.url)).toEqual([
    'https://mac.tail.ts.net',
    'http://192.168.1.30:8787',
  ])

  // Same-account caller is flagged same_account: true
  const okSame = await app.request(
    '/api/cp/device-code/resolve',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostAcc.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: '482910356', password: 'K7M49P' }),
    },
    env,
  )
  expect(okSame.status).toBe(200)
  expect(((await okSame.json()) as { same_account: boolean }).same_account).toBe(true)

  // 5 wrong password attempts trigger 5-minute 429 lockout
  for (let i = 0; i < 4; i++) {
    const wrong = await app.request(
      '/api/cp/device-code/resolve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_code: '482910356', password: 'WRONG1' }),
      },
      env,
    )
    expect(wrong.status).toBe(401)
  }
  const locked = await app.request(
    '/api/cp/device-code/resolve',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: '482910356', password: 'WRONG1' }),
    },
    env,
  )
  expect(locked.status).toBe(429)

  // Even the right password is blocked during lockout
  const blockedRight = await app.request(
    '/api/cp/device-code/resolve',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: '482910356', password: 'K7M49P' }),
    },
    env,
  )
  expect(blockedRight.status).toBe(429)

  // Rotating password clears lockout immediately
  const newHash = await hashOf('482910356', 'N9P2QW')
  const rotRes = await app.request(
    '/api/cp/device-code',
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${hostAcc.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: 'dev-mac-1',
        device_code: '482910356',
        password_hash: newHash,
        enabled: true,
        name: '黄十七的Mac mini',
        platform: 'mac',
        route_hints: [],
      }),
    },
    env,
  )
  expect(rotRes.status).toBe(200)
  advance(10)
  const afterRot = await app.request(
    '/api/cp/device-code/resolve',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: '482910356', password: 'N9P2QW' }),
    },
    env,
  )
  expect(afterRot.status).toBe(200)

  // Disabling the access code immediately blocks resolution
  await app.request(
    '/api/cp/device-code',
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${hostAcc.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: 'dev-mac-1',
        device_code: '482910356',
        password_hash: newHash,
        enabled: false,
        name: '黄十七的Mac mini',
        platform: 'mac',
        route_hints: [],
      }),
    },
    env,
  )
  const disabledRes = await app.request(
    '/api/cp/device-code/resolve',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: '482910356', password: 'N9P2QW' }),
    },
    env,
  )
  expect(disabledRes.status).toBe(401)
})
