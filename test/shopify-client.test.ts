import { describe, expect, it, vi } from 'vitest';
import { adminClient, ShopifyError, ShopifyUserErrors } from '../src/shopify/admin.js';
import { tokenProvider } from '../src/shopify/auth.js';
import { LOCATIONS, SET_AVAILABLE } from '../src/shopify/queries.js';
import { fakeShopify, LOCATION } from './fake-shopify.js';

function setup() {
  const shop = fakeShopify();
  const sleep = vi.fn(async () => {});
  const tokens = tokenProvider({ shop: 'threadline-dev', clientId: 'id', clientSecret: 'secret', fetch: shop.fetch });
  const admin = adminClient({ shop: 'threadline-dev', apiVersion: '2026-07', tokens, fetch: shop.fetch, sleep });
  return { shop, sleep, admin, tokens };
}

describe('token provider (client credentials grant)', () => {
  it('caches the 24h token and shares one request between concurrent callers', async () => {
    const { shop, tokens } = setup();
    const [a, b] = await Promise.all([tokens.getToken(), tokens.getToken()]);
    expect(a).toBe('tok_1');
    expect(b).toBe('tok_1');
    expect(await tokens.getToken()).toBe('tok_1');
    expect(shop.state.tokenRequests).toBe(1);
  });

  it('refreshes five minutes before expiry', async () => {
    const shop = fakeShopify();
    let now = 0;
    const tokens = tokenProvider({ shop: 's', clientId: 'id', clientSecret: 'secret', fetch: shop.fetch, now: () => now });
    await tokens.getToken();
    now = (86399 - 301) * 1000;
    expect(await tokens.getToken()).toBe('tok_1');
    now = (86399 - 299) * 1000;
    expect(await tokens.getToken()).toBe('tok_2');
  });
});

describe('admin GraphQL client', () => {
  it('waits for the bucket to refill after THROTTLED, then succeeds', async () => {
    const { shop, sleep, admin } = setup();
    shop.state.script.push('throttle');
    await admin.request(LOCATIONS.replace('Locations', 'ProductsPage'), { first: 1 }).catch(() => {});
    // bucket had 10 points, needed 50, restores 100/s → ~0.4s, floored to 1s
    expect(sleep).toHaveBeenCalledWith(1000);
    expect(shop.state.graphqlCalls).toBe(2);
  });

  it('retries 503s with backoff', async () => {
    const { shop, sleep, admin } = setup();
    shop.state.script.push('503', '503');
    const data = await admin.request<{ products: { nodes: unknown[] } }>(`query ProductsPage($first: Int!, $after: String) { products(first: $first, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } } }`, { first: 2 });
    expect(data.products.nodes).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('gives up after maxRetries', async () => {
    const shop = fakeShopify();
    shop.state.script.push('503', '503', '503');
    const admin = adminClient({ shop: 's', apiVersion: '2026-07', tokens: { getToken: async () => 't', invalidate() {} }, fetch: shop.fetch, sleep: async () => {}, maxRetries: 2 });
    await expect(admin.request('query ProductsPage { products(first: 1) { nodes { id } } }')).rejects.toBeInstanceOf(ShopifyError);
  });

  it('fetches a new token once on 401', async () => {
    const { shop, admin } = setup();
    shop.state.script.push('401');
    await admin.request(`query ProductsPage($first: Int!, $after: String) { products(first: $first, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } } }`, { first: 1 });
    expect(shop.state.tokenRequests).toBe(2);
  });

  it('raises userErrors from mutations as ShopifyUserErrors', async () => {
    const { admin } = setup();
    const err = await admin
      .mutate(SET_AVAILABLE, { idempotencyKey: 'k1', input: { name: 'available', reason: 'correction', quantities: [{ inventoryItemId: 'gid://shopify/InventoryItem/5001', locationId: LOCATION, quantity: 3, changeFromQuantity: 999 }] } }, 'inventorySetQuantities')
      .catch((e) => e);
    expect(err).toBeInstanceOf(ShopifyUserErrors);
    expect(err.userErrors[0].code).toBe('CHANGE_FROM_QUANTITY_STALE');
  });

  it('paginates connections', async () => {
    const { admin } = setup();
    const ids: string[] = [];
    for await (const p of admin.paginate<{ products: any }, { id: string }>(
      `query ProductsPage($first: Int!, $after: String) { products(first: $first, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } } }`,
      { first: 2 },
      (d) => d.products,
    ))
      ids.push(p.id);
    expect(ids).toHaveLength(3);
  });
});
