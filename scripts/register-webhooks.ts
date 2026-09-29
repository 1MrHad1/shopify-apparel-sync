/**
 * Subscribes the store to every topic this service handles.
 *   npm run webhooks:register -- https://your-service.example.com
 * (For a Shopify CLI project you can declare the same topics in shopify.app.toml instead.)
 */
import { REGISTER_WEBHOOK } from '../src/shopify/queries.js';
import { TOPICS } from '../src/sync/webhook-handlers.js';
import { scriptAdmin } from './shopify.js';

const base = process.argv[2];
if (!base || !/^https:\/\//.test(base)) {
  console.error('Usage: npm run webhooks:register -- https://your-public-url   (Shopify requires HTTPS)');
  process.exit(1);
}
const { admin } = scriptAdmin();
const uri = new URL('/webhooks/shopify', base).href;

for (const topic of TOPICS) {
  const enumName = topic.replace('/', '_').toUpperCase(); // orders/create → ORDERS_CREATE
  try {
    const r = await admin.mutate<{ webhookSubscriptionCreate: { webhookSubscription: { id: string }; userErrors: never[] } }>(
      REGISTER_WEBHOOK,
      { topic: enumName, webhookSubscription: { uri, format: 'JSON' } },
      'webhookSubscriptionCreate',
    );
    console.log(`✓ ${topic} → ${uri} (${r.webhookSubscription.id})`);
  } catch (err) {
    console.log(`✗ ${topic}: ${(err as Error).message}`);
  }
}
