import * as oauth from 'oauth4webapi'
import { issuer } from '../jwt'
import type { Ctx } from './context'
export const googleAuthorize = 'https://accounts.google.com/o/oauth2/v2/auth'
export async function googleIdentity(
  c: Ctx,
  params: URLSearchParams,
  state: string,
  verifier: string,
  nonce: string,
) {
  const as = {
    issuer: 'https://accounts.google.com',
    token_endpoint: 'https://oauth2.googleapis.com/token',
    jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
  }
  const client = {
    client_id: c.env.GOOGLE_CLIENT_ID,
    id_token_signed_response_alg: 'RS256',
    [oauth.clockTolerance]: 0,
  }
  const options = { [oauth.customFetch]: c.get('deps').fetch ?? fetch }
  const callback = oauth.validateAuthResponse(as, client, params, state)
  const res = await oauth.authorizationCodeGrantRequest(
    as,
    client,
    oauth.ClientSecretPost(c.env.GOOGLE_CLIENT_SECRET),
    callback,
    issuer + '/api/auth/oauth/google/callback',
    verifier,
    options,
  )
  const tokens = await oauth.processAuthorizationCodeResponse(as, client, res, {
    expectedNonce: nonce,
    requireIdToken: true,
  })
  await oauth.validateApplicationLevelSignature(as, res, options)
  const claims = oauth.getValidatedIdTokenClaims(tokens)!
  return {
    provider: 'google',
    namespace: as.issuer,
    subject: claims.sub,
    email: claims.email_verified === true && typeof claims.email === 'string' ? claims.email : undefined,
  }
}
