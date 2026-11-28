import type { Ctx } from './context'
import { required } from './context'
export const wechatAuthorize = 'https://open.weixin.qq.com/connect/qrconnect'
export async function wechatIdentity(c: Ctx, code: string) {
  const url = new URL('https://api.weixin.qq.com/sns/oauth2/access_token')
  url.search = new URLSearchParams({
    appid: c.env.WECHAT_APP_ID,
    secret: c.env.WECHAT_APP_SECRET,
    code,
    grant_type: 'authorization_code',
  }).toString()
  const response = await (c.get('deps').fetch ?? fetch)(url)
  const data = (await response.json()) as Record<string, unknown>
  if (!response.ok || Number(data.errcode ?? 0) !== 0) throw new Error('WeChat authorization failed')
  return {
    provider: 'wechat',
    namespace: c.env.WECHAT_APP_ID,
    subject: required(data.openid),
    union_id: typeof data.unionid === 'string' ? data.unionid : undefined,
  }
}
