/**
 * Creates the Threadline demo catalogue in a Shopify *development* store with productSet
 * (size × colour variants, SKUs, stock at your location). Idempotent: products are matched by
 * handle, so re-running updates them instead of duplicating.
 *   npm run seed:store
 */
import { CATALOGUE, skuFor } from '../src/catalogue.js';
import { LOCATIONS, SEED_PRODUCT } from '../src/shopify/queries.js';
import { scriptAdmin } from './shopify.js';

const { config, admin } = scriptAdmin();

let locationId = config.SHOPIFY_LOCATION_ID;
if (!locationId) {
  const { locations } = await admin.request<{ locations: { nodes: { id: string; name: string; isActive: boolean }[] } }>(LOCATIONS);
  const active = locations.nodes.find((l) => l.isActive);
  if (!active) throw new Error('No active location in this store');
  locationId = active.id;
  console.log(`Using location "${active.name}" (${active.id}). Put SHOPIFY_LOCATION_ID=${active.id} in .env.`);
}

for (const [pi, p] of CATALOGUE.entries()) {
  const variants = p.colours.flatMap((c, ci) =>
    p.sizes.map((s, si) => ({
      optionValues: [{ optionName: 'Color', name: c.name }, { optionName: 'Size', name: s }],
      price: p.price,
      inventoryItem: { sku: skuFor(p.code, c, s), tracked: true },
      inventoryQuantities: [{ locationId, name: 'available', quantity: ((pi + 1) * 7 + ci * 5 + si * 3) % 25 }],
    })),
  );
  const payload = await admin.mutate<{ productSet: { product: { id: string; handle: string; variants: { nodes: unknown[] } }; userErrors: never[] } }>(
    SEED_PRODUCT,
    {
      synchronous: true,
      input: {
        handle: p.handle,
        title: p.title,
        productType: p.productType,
        vendor: 'Threadline',
        status: 'ACTIVE',
        productOptions: [
          { name: 'Color', values: p.colours.map((c) => ({ name: c.name })) },
          { name: 'Size', values: p.sizes.map((s) => ({ name: s })) },
        ],
        variants,
      },
    },
    'productSet',
  );
  console.log(`✓ ${p.title}: ${payload.product.variants.nodes.length} variants (${payload.product.id})`);
}
