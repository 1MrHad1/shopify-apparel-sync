/**
 * Webhook verification, per shopify.dev/docs/apps/build/webhooks/verify-deliveries:
 *   1. HMAC-SHA256 of the *raw* body with the app's client secret, base64-encoded, must match
 *      X-Shopify-Hmac-SHA256 (compared in constant time).
 *   2. X-Shopify-Webhook-Id identifies a delivery; the same id may arrive more than once.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export function signBody(rawBody: Buffer | string, secret: string) {
  return createHmac('sha256', secret).update(rawBody).digest('base64');
}

export function verifyHmac(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const expected = Buffer.from(signBody(rawBody, secret), 'base64');
  let received: Buffer;
  try {
    received = Buffer.from(header, 'base64');
  } catch {
    return false;
  }
  return received.length === expected.length && timingSafeEqual(received, expected);
}

type Headers = Record<string, string | string[] | undefined>;
const header = (h: Headers, ...names: string[]) => {
  for (const n of names) {
    const v = h[n.toLowerCase()];
    if (v) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
};

/** Read the delivery headers. Shopify's newer Events deliveries drop the X- prefix, so accept both. */
export function deliveryHeaders(h: Headers) {
  return {
    hmac: header(h, 'x-shopify-hmac-sha256', 'shopify-hmac-sha256'),
    topic: header(h, 'x-shopify-topic', 'shopify-topic'),
    webhookId: header(h, 'x-shopify-webhook-id', 'shopify-webhook-id'),
    shop: header(h, 'x-shopify-shop-domain', 'shopify-shop-domain'),
  };
}

// ---------- payloads (REST representation, which webhooks use) ----------
export interface OrderWebhook {
  id: number;
  name: string;
  created_at: string;
  financial_status: string | null;
  currency: string;
  total_price: string;
  line_items: { id: number; variant_id: number | null; sku: string | null; quantity: number; price: string }[];
}

export interface InventoryLevelWebhook {
  inventory_item_id: number;
  location_id: number;
  available: number | null;
  updated_at: string;
}

export interface ProductWebhook {
  id: number;
  title: string;
  handle: string;
  status: string;
  product_type: string | null;
  updated_at: string;
  options: { name: string; position: number }[];
  variants: { id: number; sku: string | null; title: string; price: string; inventory_item_id: number; option1: string | null; option2: string | null; option3: string | null }[];
}
