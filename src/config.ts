import { z } from 'zod';

/**
 * All configuration comes from the environment and is validated once at startup, so a
 * missing secret fails loudly on boot instead of on the first webhook.
 */
const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().default('0.0.0.0'),

    /** PostgreSQL URL. Leave empty locally to use an embedded PGlite database in ./.pglite */
    DATABASE_URL: z.string().optional(),

    /** Store subdomain, e.g. "threadline-dev" for threadline-dev.myshopify.com */
    SHOPIFY_SHOP: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'use the subdomain only, without .myshopify.com').optional(),
    SHOPIFY_API_VERSION: z.string().regex(/^\d{4}-\d{2}$/).default('2026-07'),
    /** Dev Dashboard app credentials (client credentials grant) */
    SHOPIFY_CLIENT_ID: z.string().optional(),
    SHOPIFY_CLIENT_SECRET: z.string().optional(),
    /** Only for legacy admin-created custom apps that still have a static token */
    SHOPIFY_ADMIN_TOKEN: z.string().optional(),
    SHOPIFY_LOCATION_ID: z.string().regex(/^gid:\/\/shopify\/Location\/\d+$/).optional(),

    /** Bearer key protecting this service's own /api routes */
    API_KEY: z.string().min(24, 'API_KEY must be at least 24 characters'),

    /** PostgreSQL pool size for this process. See ConnectOptions.poolMax for why it matters. */
    DATABASE_POOL_MAX: z.coerce.number().int().positive().max(200).default(10),

    /**
     * Redis URL for the durable webhook queue. Leave empty and the service falls back to an
     * in-process queue with the same retry semantics but no persistence: fine for `npm run
     * dev` and the test suite, not for production, where a restart would drop queued work.
     */
    REDIS_URL: z.string().optional(),
    /** Total attempts including the first. 5 with a 1s base spans roughly 15 seconds. */
    QUEUE_ATTEMPTS: z.coerce.number().int().positive().max(20).default(5),
    QUEUE_BACKOFF_MS: z.coerce.number().int().positive().default(1_000),
    WORKER_CONCURRENCY: z.coerce.number().int().positive().max(200).default(8),
    /** Port the standalone worker serves /metrics on. Not published outside the network. */
    METRICS_PORT: z.coerce.number().int().positive().default(9100),
    /**
     * Run the worker inside the API process. Set false when workers run as their own
     * containers, so the API can be scaled for request volume and the worker for throughput.
     * z.coerce.boolean() is not used on purpose: it turns the string "false" into true.
     */
    RUN_WORKER_IN_API: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),

    WAREHOUSE_PROTOCOL: z.enum(['rest', 'soap']).default('rest'),
    WAREHOUSE_URL: z.string().url().default('http://localhost:4010'),
    WAREHOUSE_API_KEY: z.string().default('dev-warehouse-key'),

    LOW_STOCK_THRESHOLD: z.coerce.number().int().nonnegative().default(5),
    /** Differences larger than this are held for review instead of being pushed to Shopify */
    RECONCILE_MAX_DELTA: z.coerce.number().int().positive().default(50),
    RECONCILE_INTERVAL_MINUTES: z.coerce.number().int().nonnegative().default(15),
  })
  .superRefine((env, ctx) => {
    const hasShop = !!env.SHOPIFY_SHOP;
    const hasAuth = !!env.SHOPIFY_ADMIN_TOKEN || (!!env.SHOPIFY_CLIENT_ID && !!env.SHOPIFY_CLIENT_SECRET);
    if (hasShop && !hasAuth) {
      ctx.addIssue({ code: 'custom', path: ['SHOPIFY_CLIENT_ID'], message: 'set SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET (or SHOPIFY_ADMIN_TOKEN)' });
    }
    if (hasShop && !env.SHOPIFY_CLIENT_SECRET) {
      ctx.addIssue({ code: 'custom', path: ['SHOPIFY_CLIENT_SECRET'], message: 'the client secret is required to verify webhook HMACs' });
    }
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
