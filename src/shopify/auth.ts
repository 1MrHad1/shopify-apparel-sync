/**
 * Admin API access tokens.
 *
 * New apps are created in the Shopify Dev Dashboard. For a server-side integration on stores
 * in your own organisation, Shopify's client credentials grant exchanges the app's client id
 * and secret for a token that lasts 24 hours. This provider caches it, refreshes it five
 * minutes before expiry, and shares one in-flight request between concurrent callers.
 *
 * Legacy admin-created custom apps (which can no longer be created) have a static token;
 * pass it as `staticToken` to use that instead.
 */

export interface TokenProvider {
  getToken(): Promise<string>;
  /** Drop the cached token (e.g. after a 401) so the next call fetches a fresh one. */
  invalidate(): void;
}

interface Options {
  shop: string;
  clientId?: string;
  clientSecret?: string;
  staticToken?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

const REFRESH_MARGIN_MS = 5 * 60_000;

export function tokenProvider({ shop, clientId, clientSecret, staticToken, fetch: f = fetch, now = Date.now }: Options): TokenProvider {
  if (staticToken) return { getToken: async () => staticToken, invalidate: () => {} };
  if (!clientId || !clientSecret) throw new Error('Client credentials grant needs SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET');

  let token: string | null = null;
  let expiresAt = 0;
  let inflight: Promise<string> | null = null;

  async function request(): Promise<string> {
    const res = await f(`https://${shop}.myshopify.com/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId!, client_secret: clientSecret! }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      // shop_not_permitted means the store isn't in the same Dev Dashboard organisation as the app
      throw new Error(`Shopify token request failed (${res.status}): ${detail.slice(0, 200)}`);
    }
    const body = (await res.json()) as { access_token: string; expires_in: number };
    token = body.access_token;
    expiresAt = now() + body.expires_in * 1000;
    return token;
  }

  return {
    async getToken() {
      if (token && now() < expiresAt - REFRESH_MARGIN_MS) return token;
      inflight ??= request().finally(() => (inflight = null));
      return inflight;
    },
    invalidate() {
      token = null;
      expiresAt = 0;
    },
  };
}
