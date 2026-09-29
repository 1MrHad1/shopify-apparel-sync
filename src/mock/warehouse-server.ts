/**
 * A stand-in 3PL for local development and tests. It serves the same REST and SOAP contracts
 * as src/warehouse/client.ts, backed by an in-memory stock table.
 *   npm run mock:warehouse   → http://localhost:4010
 */
import Fastify from 'fastify';
import { XMLParser } from 'fast-xml-parser';
import { pathToFileURL } from 'node:url';

export type StockTable = Map<string, { onHand: number; allocated: number }>;

const parser = new XMLParser({ removeNSPrefix: true, isArray: (n) => n === 'Sku', parseTagValue: false });
const esc = (s: string) => s.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);

export function buildMockWarehouse(stock: StockTable, apiKey = 'dev-warehouse-key') {
  const app = Fastify({ logger: false });
  app.addContentTypeParser(['text/xml', 'application/soap+xml'], { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.get('/v1/stock', async (req, reply) => {
    if (req.headers.authorization !== `Bearer ${apiKey}`) return reply.code(401).send({ error: 'unauthorized' });
    const skus = String((req.query as { skus?: string }).skus ?? '').split(',').filter(Boolean);
    return { items: skus.filter((s) => stock.has(s)).map((sku) => ({ sku, ...stock.get(sku)! })) };
  });

  app.post('/soap/InventoryService', async (req, reply) => {
    const env = parser.parse(String(req.body))?.Envelope;
    const fault = (msg: string) =>
      reply.code(500).type('text/xml').send(
        `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault><faultcode>soap:Client</faultcode><faultstring>${esc(msg)}</faultstring></soap:Fault></soap:Body></soap:Envelope>`,
      );
    if (env?.Header?.Auth?.ApiKey !== apiKey) return fault('Invalid API key');
    const skus: string[] = env?.Body?.GetStockLevels?.Skus?.Sku ?? [];
    const items = skus
      .filter((s) => stock.has(s))
      .map((s) => `<wh:Item><wh:Sku>${esc(s)}</wh:Sku><wh:OnHand>${stock.get(s)!.onHand}</wh:OnHand><wh:Allocated>${stock.get(s)!.allocated}</wh:Allocated></wh:Item>`)
      .join('');
    return reply
      .type('text/xml')
      .send(`<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wh="urn:threadline:warehouse:v1"><soap:Body><wh:GetStockLevelsResponse><wh:Items>${items}</wh:Items></wh:GetStockLevelsResponse></soap:Body></soap:Envelope>`);
  });

  return app;
}

/** Sample stock for the seeded Threadline catalogue (see src/catalogue.ts). */
export async function sampleStock(): Promise<StockTable> {
  const { CATALOGUE, skuFor } = await import('../catalogue.js');
  const table: StockTable = new Map();
  let n = 0;
  for (const p of CATALOGUE)
    for (const c of p.colours)
      for (const s of p.sizes) {
        n++;
        table.set(skuFor(p.code, c, s), { onHand: (n * 7) % 40, allocated: n % 3 });
      }
  return table;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const app = buildMockWarehouse(await sampleStock());
  const port = Number(process.env.WAREHOUSE_PORT ?? 4010);
  await app.listen({ port, host: '127.0.0.1' });
  console.log(`Mock warehouse on http://localhost:${port} (REST /v1/stock, SOAP /soap/InventoryService)`);
}
