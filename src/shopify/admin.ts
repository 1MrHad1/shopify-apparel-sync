/**
 * GraphQL Admin API client.
 *
 * Shopify rate-limits GraphQL by calculated query cost with a leaky bucket per app + store.
 * Every response reports the bucket (`extensions.cost.throttleStatus`). This client:
 *   - waits before a request when the bucket can't cover the last cost of the same operation
 *   - on a THROTTLED error, waits exactly as long as the bucket needs to refill, then retries
 *   - retries 429 and 5xx responses with exponential backoff and jitter
 *   - refreshes the access token once on a 401
 *   - throws `ShopifyUserErrors` when a mutation returns userErrors
 */
import type { TokenProvider } from './auth.js';

export interface ThrottleStatus {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
}

export interface GraphQLResponse<T> {
  data?: T;
  errors?: { message: string; extensions?: { code?: string } }[];
  extensions?: { cost?: { requestedQueryCost: number; actualQueryCost: number | null; throttleStatus: ThrottleStatus } };
}

export class ShopifyError extends Error {
  constructor(message: string, readonly status?: number, readonly detail?: unknown) {
    super(message);
    this.name = 'ShopifyError';
  }
}

export interface UserError {
  field?: string[] | null;
  message: string;
  code?: string | null;
}

export class ShopifyUserErrors extends Error {
  constructor(readonly operation: string, readonly userErrors: UserError[]) {
    super(`${operation}: ${userErrors.map((e) => `${e.code ?? ''} ${e.message}`.trim()).join('; ')}`);
    this.name = 'ShopifyUserErrors';
  }
}

interface Options {
  shop: string;
  apiVersion: string;
  tokens: TokenProvider;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export type AdminClient = ReturnType<typeof adminClient>;

export function adminClient({ shop, apiVersion, tokens, fetch: f = fetch, sleep = defaultSleep, maxRetries = 5, log = () => {} }: Options) {
  const url = `https://${shop}.myshopify.com/admin/api/${apiVersion}/graphql.json`;
  let bucket: ThrottleStatus | null = null;
  let bucketSeenAt = 0;
  const lastCost = new Map<string, number>();

  /** Seconds until the bucket (as last seen, refilled since) holds `cost` points. */
  function waitFor(cost: number) {
    if (!bucket) return 0;
    const refilled = Math.min(bucket.maximumAvailable, bucket.currentlyAvailable + ((Date.now() - bucketSeenAt) / 1000) * bucket.restoreRate);
    return refilled >= cost ? 0 : (cost - refilled) / bucket.restoreRate;
  }

  async function request<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const operation = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'anonymous';
    let refreshedToken = false;

    for (let attempt = 0; ; attempt++) {
      const pre = waitFor(lastCost.get(operation) ?? 0);
      if (pre > 0) {
        log('shopify.throttle.pre-wait', { operation, seconds: +pre.toFixed(2) });
        await sleep(pre * 1000);
      }

      let res: Response;
      try {
        res = await f(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Shopify-Access-Token': await tokens.getToken() },
          body: JSON.stringify({ query, variables }),
        });
      } catch (err) {
        if (attempt >= maxRetries) throw new ShopifyError(`Network error calling Shopify: ${(err as Error).message}`);
        await sleep(backoff(attempt));
        continue;
      }

      if (res.status === 401 && !refreshedToken) {
        tokens.invalidate();
        refreshedToken = true;
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= maxRetries) throw new ShopifyError(`Shopify responded ${res.status} after ${attempt + 1} attempts`, res.status);
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
        continue;
      }
      if (!res.ok) throw new ShopifyError(`Shopify responded ${res.status}`, res.status, await res.text().catch(() => ''));

      const body = (await res.json()) as GraphQLResponse<T>;
      const cost = body.extensions?.cost;
      if (cost) {
        bucket = cost.throttleStatus;
        bucketSeenAt = Date.now();
        lastCost.set(operation, cost.requestedQueryCost);
      }

      if (body.errors?.some((e) => e.extensions?.code === 'THROTTLED')) {
        if (attempt >= maxRetries) throw new ShopifyError(`Still throttled after ${attempt + 1} attempts`, 200, body.errors);
        const seconds = Math.max(waitFor(cost?.requestedQueryCost ?? 50), 1);
        log('shopify.throttled', { operation, seconds: +seconds.toFixed(2) });
        await sleep(seconds * 1000);
        continue;
      }
      if (body.errors?.length) throw new ShopifyError(`${operation}: ${body.errors.map((e) => e.message).join('; ')}`, 200, body.errors);
      if (!body.data) throw new ShopifyError(`${operation}: empty response`);
      return body.data;
    }
  }

  return {
    request,
    /** Run a mutation and throw if its payload (at `root`) has userErrors. */
    async mutate<T extends Record<string, { userErrors: UserError[] }>>(query: string, variables: Record<string, unknown>, root: keyof T): Promise<T[keyof T]> {
      const data = await request<T>(query, variables);
      const payload = data[root];
      if (!payload) throw new ShopifyError(`${String(root)}: missing from response`);
      if (payload.userErrors.length) throw new ShopifyUserErrors(String(root), payload.userErrors);
      return payload;
    },
    /** Walk a cursor-paginated connection. `select` returns the connection from the response. */
    async *paginate<T, N>(query: string, variables: Record<string, unknown>, select: (data: T) => { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: N[] }) {
      let after: string | null = null;
      do {
        const connection = select(await request<T>(query, { ...variables, after }));
        yield* connection.nodes;
        after = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
      } while (after);
    },
    get throttleStatus() {
      return bucket;
    },
  };
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const backoff = (attempt: number) => Math.min(30_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5);

/** REST webhook payloads use numeric ids; GraphQL uses global ids. */
export const gid = (type: string, id: number | string) => (String(id).startsWith('gid://') ? String(id) : `gid://shopify/${type}/${id}`);
