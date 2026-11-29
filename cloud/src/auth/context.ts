import type { Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { Db } from '../db'
import type { RoomHub } from '../hub'
import type { Mailer } from '../mailer'
import type { FleetNotice } from '../room/protocol'
import type { RoomNamespace } from '../room/types'
export interface Bindings {
  ASSETS?: Fetcher
  DESKTOP_DOWNLOAD_URL?: string
  DEMO_LOGIN_ALIAS?: string
  DEMO_LOGIN_EMAIL?: string
  DB: D1Database
  ACCOUNT_ROOM?: RoomNamespace
  JWT_PRIVATE_JWK: string
  OTP_SECRET: string
  RESEND_API_KEY: string
  EMAIL_FROM: string
  GOOGLE_CLIENT_ID: string
  GOOGLE_CLIENT_SECRET: string
  WECHAT_APP_ID: string
  WECHAT_APP_SECRET: string
  QQ_APP_ID: string
  QQ_APP_SECRET: string
  EMAIL_IP_LIMIT: { limit(input: { key: string }): Promise<{ success: boolean }> }
}
export interface Deps {
  geo?: (request: Request) => Record<string, unknown> | undefined
  db?: Db
  now?: () => number
  mailer?: Mailer
  fetch?: typeof fetch
  roomHub?: RoomHub
  onlineEndpoints?: (accountId: string, env: Bindings) => Promise<ReadonlySet<string>>
  roomHandler?: (request: Request, env: Bindings) => Promise<Response>
  roomNotifier?: (
    accountId: string,
    event: Record<string, unknown>,
    env: Bindings,
    toFp?: string,
  ) => Promise<void>
}
export type AppEnv = { Bindings: Bindings; Variables: { db: Db; now: number; deps: Deps } }
export type Ctx = Context<AppEnv>
export type App = Hono<AppEnv>
export function fail(code: string, status: 400 | 401 | 403 | 404 | 409 | 429 | 503 = 400): never {
  throw new HTTPException(status, { res: Response.json({ error: code, detail: code }, { status }) })
}
export function required(s: unknown): string {
  if (typeof s !== 'string' || !s.length) fail('INVALID_FIELD')
  return s
}
export function binary(s: unknown, len: number): string {
  const v = required(s)
  try {
    if (atob(v).length === len && btoa(atob(v)) === v) return v
  } catch {}
  return fail('INVALID_ENCODING')
}
export function kind(s: unknown): 'device' | 'client' {
  if (s !== 'device' && s !== 'client') fail('INVALID_KIND')
  return s
}
export const jwtKey = (c: Ctx): JsonWebKey => JSON.parse(c.env.JWT_PRIVATE_JWK)
export async function notify(
  c: Ctx,
  id: string,
  event: Record<string, unknown>,
  toFp?: string,
) {
  const deps = c.get('deps')
  if (deps.roomNotifier)
    return toFp !== undefined
      ? deps.roomNotifier(id, event, c.env, toFp)
      : deps.roomNotifier(id, event, c.env)
  if (deps.roomHub) return deps.roomHub.notify(id, event as FleetNotice, toFp)
}
export async function evict(c: Ctx, accountId: string, fp: string, deviceId?: string | null) {
  const deps = c.get('deps')
  if (deps.roomHub?.evict) return deps.roomHub.evict(accountId, fp, deviceId)
}
