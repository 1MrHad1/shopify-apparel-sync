/** Shared setup for the operational scripts: validated config + an authenticated Admin client. */
import { loadConfig } from '../src/config.js';
import { adminClient } from '../src/shopify/admin.js';
import { tokenProvider } from '../src/shopify/auth.js';

export function scriptAdmin() {
  const config = loadConfig();
  if (!config.SHOPIFY_SHOP) throw new Error('Set SHOPIFY_SHOP and the app credentials in .env first (see .env.example)');
  const admin = adminClient({
    shop: config.SHOPIFY_SHOP,
    apiVersion: config.SHOPIFY_API_VERSION,
    tokens: tokenProvider({ shop: config.SHOPIFY_SHOP, clientId: config.SHOPIFY_CLIENT_ID, clientSecret: config.SHOPIFY_CLIENT_SECRET, staticToken: config.SHOPIFY_ADMIN_TOKEN }),
    log: (msg, extra) => console.log(msg, extra ?? ''),
  });
  return { config, admin };
}
