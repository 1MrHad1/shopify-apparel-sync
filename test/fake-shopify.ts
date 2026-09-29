/**
 * In-memory stand-in for the Shopify Admin API (token endpoint + GraphQL), implementing just
 * the operations this service uses, with the behaviours that matter:
 * compare-and-swap on inventorySetQuantities, @idempotent keys, cost extensions, and
 * scriptable THROTTLED / 5xx / 401 responses.
 */
import { CATALOGUE, skuFor } from '../src/catalogue.js';

export const LOCATION = 'gid://shopify/Location/1';

interface Variant {
  id: string;
  sku: string;
  title: string;
  price: string;
  size: string;
  colour: string;
  inventoryItemId: string;
}

export function fakeShopify(opts: { initialStock?: (sku: string, i: number) => number } = {}) {
  const products = CATALOGUE.map((p, pi) => ({
    id: `gid://shopify/Product/${100 + pi}`,
    handle: p.handle,
    title: p.title,
    status: 'ACTIVE',
    productType: p.productType,
    updatedAt: '2026-09-01T10:00:00Z',
    variants: [] as Variant[],
  }));
  let n = 0;
  CATALOGUE.forEach((p, pi) => {
    for (const c of p.colours)
      for (const s of p.sizes) {
        n++;
        products[pi]!.variants.push({
          id: `gid://shopify/ProductVariant/${1000 + n}`,
          sku: skuFor(p.code, c, s),
          title: `${c.name} / ${s}`,
          price: p.price,
          size: s,
          colour: c.name,
          inventoryItemId: `gid://shopify/InventoryItem/${5000 + n}`,
        });
      }
  });

  const stock = new Map<string, number>(); // inventoryItemId → available
  products.flatMap((p) => p.variants).forEach((v, i) => stock.set(v.inventoryItemId, opts.initialStock?.(v.sku, i) ?? 10));

  const state = {
    products,
    stock,
    idempotency: new Map<string, unknown>(),
    mutations: [] as { key: string; itemId: string; from: number; to: number }[],
    tokenRequests: 0,
    /** Queue of forced responses for upcoming GraphQL calls */
    script: [] as ('throttle' | '503' | '401')[],
    /** Called before each SetAvailable is applied (e.g. to simulate a sale landing mid-sync) */
    beforeSet: undefined as undefined | ((itemId: string) => void),
    graphqlCalls: 0,
  };

  const cost = (requested: number, available = 1000) => ({
    cost: { requestedQueryCost: requested, actualQueryCost: requested, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: available, restoreRate: 100 } },
  });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const page = <T>(items: T[], first: number, after: string | null) => {
    const start = after ? Number(after) : 0;
    const nodes = items.slice(start, start + first);
    const end = start + nodes.length;
    return { nodes, pageInfo: { hasNextPage: end < items.length, endCursor: end < items.length ? String(end) : null } };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/admin/oauth/access_token')) {
      state.tokenRequests++;
      return json({ access_token: `tok_${state.tokenRequests}`, scope: 'read_products,write_inventory', expires_in: 86399 });
    }
    state.graphqlCalls++;
    const forced = state.script.shift();
    if (forced === '503') return new Response('unavailable', { status: 503 });
    if (forced === '401') return json({ errors: 'Invalid API key or access token' }, 401);
    if (forced === 'throttle') return json({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions: cost(50, 10) });

    const { query, variables: v } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, any> };
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1];

    switch (op) {
      case 'ProductsPage': {
        const p = page(products, v.first, v.after);
        return json({
          data: {
            products: {
              pageInfo: p.pageInfo,
              nodes: p.nodes.map((pr) => ({
                ...pr,
                variants: {
                  nodes: pr.variants.map((vr) => ({
                    id: vr.id,
                    sku: vr.sku,
                    title: vr.title,
                    price: vr.price,
                    selectedOptions: [{ name: 'Color', value: vr.colour }, { name: 'Size', value: vr.size }],
                    inventoryItem: { id: vr.inventoryItemId, tracked: true },
                  })),
                },
              })),
            },
          },
          extensions: cost(52),
        });
      }
      case 'LocationInventory': {
        if (v.locationId !== LOCATION) return json({ data: { location: null }, extensions: cost(2) });
        const all = products.flatMap((p) => p.variants);
        const p = page(all, v.first, v.after);
        return json({
          data: {
            location: {
              id: LOCATION,
              name: 'Warehouse',
              inventoryLevels: {
                pageInfo: p.pageInfo,
                nodes: p.nodes.map((vr) => ({
                  id: `gid://shopify/InventoryLevel/${vr.inventoryItemId.split('/').pop()}`,
                  updatedAt: '2026-09-01T10:00:00Z',
                  item: { id: vr.inventoryItemId, sku: vr.sku },
                  quantities: [{ name: 'available', quantity: stock.get(vr.inventoryItemId) }, { name: 'on_hand', quantity: stock.get(vr.inventoryItemId) }],
                })),
              },
            },
          },
          extensions: cost(102),
        });
      }
      case 'ItemAvailable':
        return json({ data: { inventoryItem: { id: v.inventoryItemId, inventoryLevel: { quantities: [{ name: 'available', quantity: stock.get(v.inventoryItemId) }] } } }, extensions: cost(2) });
      case 'SetAvailable': {
        const key = v.idempotencyKey as string;
        const cached = state.idempotency.get(key);
        if (cached) return json(cached);
        const q = v.input.quantities[0];
        state.beforeSet?.(q.inventoryItemId);
        const current = stock.get(q.inventoryItemId);
        let body: unknown;
        if (current === undefined) {
          body = { data: { inventorySetQuantities: { inventoryAdjustmentGroup: null, userErrors: [{ code: 'ITEM_NOT_STOCKED_AT_LOCATION', field: ['input'], message: 'not stocked' }] } }, extensions: cost(10) };
        } else if (q.changeFromQuantity !== current) {
          body = { data: { inventorySetQuantities: { inventoryAdjustmentGroup: null, userErrors: [{ code: 'CHANGE_FROM_QUANTITY_STALE', field: ['input'], message: 'The changeFromQuantity value does not match persisted value.' }] } }, extensions: cost(10) };
        } else {
          stock.set(q.inventoryItemId, q.quantity);
          state.mutations.push({ key, itemId: q.inventoryItemId, from: current, to: q.quantity });
          body = { data: { inventorySetQuantities: { inventoryAdjustmentGroup: { reason: 'Inventory correction', referenceDocumentUri: v.input.referenceDocumentUri, changes: [{ name: 'available', delta: q.quantity - current, quantityAfterChange: null }] }, userErrors: [] } }, extensions: cost(10) };
        }
        state.idempotency.set(key, body);
        return json(body);
      }
      default:
        return json({ errors: [{ message: `fake-shopify: unsupported operation ${op}` }] });
    }
  };

  return { fetch: fetchImpl, state, skuToItem: (sku: string) => products.flatMap((p) => p.variants).find((v) => v.sku === sku)!.inventoryItemId };
}
