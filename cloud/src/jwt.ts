export const utf8 = (s: string) => new TextEncoder().encode(s)
export const base64 = (v: Uint8Array) => btoa(String.fromCharCode(...v))
export const b64url = (v: Uint8Array) =>
  base64(v).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
export const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const unurl = (s: string) => decode(s.replaceAll('-', '+').replaceAll('_', '/'))
export const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)))
export const digest = async (data: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', data))
export const hex = (v: Uint8Array) => Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('')
export const hash = async (s: string) => hex(await digest(utf8(s)))
export async function proof(pub: string, sig: string, msg: string) {
  return proofBytes(pub, sig, utf8(msg))
}
export async function proofBytes(pub: string, sig: string, msg: Uint8Array) {
  try {
    const key = await crypto.subtle.importKey('raw', decode(pub), 'Ed25519', false, ['verify'])
    return await crypto.subtle.verify('Ed25519', key, decode(sig), msg)
  } catch {
    return false
  }
}
export const issuer = 'https://serviceagent.bbfss.net'
const audience = 'pca-control-plane'
export function publicJwk(jwk: JsonWebKey) {
  return { kty: 'OKP', crv: 'Ed25519', x: jwk.x, alg: 'EdDSA', use: 'sig', kid: jwk.x }
}
export async function sign(jwk: JsonWebKey, sub: string, sid: string, now: number) {
  const encode = (obj: unknown) => b64url(utf8(JSON.stringify(obj)))
  const body =
    encode({ alg: 'EdDSA', kid: jwk.x, typ: 'JWT' }) +
    '.' +
    encode({ sub, sid, iss: issuer, aud: audience, iat: now, exp: now + 900 })
  const key = await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['sign'])
  return body + '.' + b64url(new Uint8Array(await crypto.subtle.sign('Ed25519', key, utf8(body))))
}
export async function verify(jwk: JsonWebKey, jwt: string, now: number) {
  try {
    const parts = jwt.split('.')
    if (parts.length !== 3) return null
    const [h, b, s] = parts
    const parse = (v: string) => JSON.parse(new TextDecoder().decode(unurl(v)))
    const header = parse(h)
    const key = await crypto.subtle.importKey('jwk', publicJwk(jwk), 'Ed25519', false, ['verify'])
    if (
      header.alg !== 'EdDSA' ||
      header.kid !== jwk.x ||
      !(await crypto.subtle.verify('Ed25519', key, unurl(s), utf8(h + '.' + b)))
    )
      return null
    const c = parse(b)
    return c.iss === issuer &&
      c.aud === audience &&
      Number.isSafeInteger(c.exp) &&
      c.exp > now &&
      typeof c.sid === 'string' &&
      typeof c.sub === 'string'
      ? c
      : null
  } catch {
    return null
  }
}
