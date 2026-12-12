import { createHash, randomBytes } from 'node:crypto';
import { OAuthTokensSchema } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  DiscoveredSignInRequired,
  type DiscoveredOAuth,
  type DiscoveredOAuthState,
} from '../../ports/discovered.ts';
import { safeRemoteFetch } from './remote.ts';

const endpoint = 'https://api.canva.com/connect/v1/mcp';
const issuer = 'https://www.canva.com';

export function withCanvaOAuth(
  fallback: DiscoveredOAuth,
  clientId?: string,
  secret?: string,
  request: typeof safeRemoteFetch = safeRemoteFetch,
): DiscoveredOAuth {
  function registration() {
    if (!clientId || !secret)
      throw new Error('Canva MCP needs server registration. Managed Canva remains separate.');
    return { id: clientId, secret };
  }
  async function exchange(
    saved: DiscoveredOAuthState,
    fields: Record<string, string>,
    signal: AbortSignal,
  ) {
    const client = registration();
    if (
      saved.clientInformation?.client_id !== client.id ||
      saved.clientInformation.issuer !== issuer
    )
      throw new DiscoveredSignInRequired();
    signal.throwIfAborted();
    const response = await request('https://api.canva.com/auth/v1/oauth/token', {
      signal,
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([400, 401, 403].includes(response.status)) throw new DiscoveredSignInRequired();
      throw new Error('Canva token exchange failed (HTTP ' + response.status + ').');
    }
    const parsed = OAuthTokensSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success || !parsed.data.access_token)
      throw new Error('Invalid Canva token response.');
    const tokens = parsed.data;
    return {
      redirectUri: saved.redirectUri,
      clientInformation: saved.clientInformation,
      scope: saved.scope,
      tokens: {
        ...tokens,
        issuer,
        refresh_token: tokens.refresh_token ?? saved.tokens?.refresh_token,
      },
      expiresAt: Date.now() + 1000 * (tokens.expires_in ?? 3600),
    };
  }
  return {
    async begin(address, redirectUri, state, scope, id, metadata) {
      if (address !== endpoint)
        return fallback.begin(address, redirectUri, state, scope, id, metadata);
      const client = registration();
      if (id || metadata || !state || new URL(redirectUri).pathname !== '/api/apps/callback')
        throw new Error('Use the configured Canva MCP sign-in.');
      const verifier = randomBytes(48).toString('base64url');
      const url = new URL('/api/oauth/authorize', issuer);
      url.search = new URLSearchParams({
        client_id: client.id,
        redirect_uri: redirectUri,
        response_type: 'code',
        state,
        scope: scope ?? '',
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      }).toString();
      return {
        url: url.href,
        saved: {
          clientInformation: { client_id: client.id, issuer },
          redirectUri,
          scope,
          verifier,
        },
      };
    },
    async finish(address, saved, code) {
      if (address !== endpoint) return fallback.finish(address, saved, code);
      if (!saved.verifier || !code) throw new DiscoveredSignInRequired();
      return exchange(
        saved,
        {
          grant_type: 'authorization_code',
          code,
          code_verifier: saved.verifier,
          redirect_uri: saved.redirectUri,
        },
        AbortSignal.timeout(30000),
      );
    },
    async refresh(address, saved, signal) {
      if (address !== endpoint) return fallback.refresh(address, saved, signal);
      if (!saved.tokens?.refresh_token) throw new DiscoveredSignInRequired();
      const timeout = AbortSignal.timeout(30000);
      return exchange(
        saved,
        { grant_type: 'refresh_token', refresh_token: saved.tokens.refresh_token },
        signal ? AbortSignal.any([timeout, signal]) : timeout,
      );
    },
  };
}
