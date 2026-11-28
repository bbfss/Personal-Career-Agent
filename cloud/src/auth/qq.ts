import { issuer } from '../jwt'
import { required, type Ctx } from './context'
export const qqAuthorize = 'https://graph.qq.com/oauth2.0/authorize'
export function qqFields(input: string) {
  const text = input.trim()
  const m = /^callback\s*\(\s*(\{[\s\S]*\})\s*\)\s*;?$/.exec(text)
  return (
    m || text.startsWith('{')
      ? JSON.parse(m?.[1] ?? text)
      : Object.fromEntries(new URLSearchParams(text))
  ) as Record<string, unknown>
}
export async function qqIdentity(c: Ctx, code: string) {
  async function call(path: string, params: Record<string, string>) {
    const res = await (c.get('deps').fetch ?? fetch)(
      'https://graph.qq.com/oauth2.0/' + path + '?' + new URLSearchParams(params),
    )
    const data = qqFields(await res.text())
    if (!res.ok || data.error) throw new Error('QQ authorization failed')
    return data
  }
  const token = await call('token', {
    grant_type: 'authorization_code',
    client_id: c.env.QQ_APP_ID,
    client_secret: c.env.QQ_APP_SECRET,
    code,
    redirect_uri: issuer + '/api/auth/oauth/qq/callback',
  })
  const me = await call('me', { unionid: '1', access_token: required(token.access_token) })
  if (me.client_id !== c.env.QQ_APP_ID) throw new Error('QQ client mismatch')
  return {
    provider: 'qq',
    namespace: c.env.QQ_APP_ID,
    subject: required(me.openid),
    union_id: typeof me.unionid === 'string' ? me.unionid : undefined,
  }
}
