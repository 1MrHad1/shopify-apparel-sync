/**
 * Warehouse (3PL / ERP) stock feed. The rest of the app only sees `WarehouseClient`;
 * the protocol is a config switch.
 *
 *   REST  GET  {base}/v1/stock?skus=A,B      → { items: [{ sku, onHand, allocated }] }
 *   SOAP  POST {base}/soap/InventoryService  → GetStockLevels (document/literal, SOAP 1.1)
 *
 * "Sellable" stock = on hand − allocated to open warehouse orders, never below zero.
 */
import { XMLBuilder, XMLParser } from 'fast-xml-parser';

export interface StockLine {
  sku: string;
  sellable: number;
}

export interface WarehouseClient {
  protocol: 'rest' | 'soap';
  getStock(skus: string[]): Promise<StockLine[]>;
}

export class WarehouseError extends Error {
  constructor(message: string, readonly detail?: unknown) {
    super(message);
    this.name = 'WarehouseError';
  }
}

interface Options {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  batchSize?: number;
}

const sellable = (onHand: number, allocated: number) => Math.max(0, Math.trunc(onHand) - Math.trunc(allocated));

async function inBatches(skus: string[], size: number, fn: (batch: string[]) => Promise<StockLine[]>) {
  const out: StockLine[] = [];
  for (let i = 0; i < skus.length; i += size) out.push(...(await fn(skus.slice(i, i + size))));
  return out;
}

// ---------- REST ----------
export function restWarehouse({ baseUrl, apiKey, fetch: f = fetch, timeoutMs = 10_000, batchSize = 100 }: Options): WarehouseClient {
  return {
    protocol: 'rest',
    getStock: (skus) =>
      inBatches(skus, batchSize, async (batch) => {
        const url = new URL('/v1/stock', baseUrl);
        url.searchParams.set('skus', batch.join(','));
        const res = await f(url, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw new WarehouseError(`Warehouse REST ${res.status}`, await res.text().catch(() => ''));
        const body = (await res.json()) as { items: { sku: string; onHand: number; allocated: number }[] };
        return body.items.map((i) => ({ sku: i.sku, sellable: sellable(i.onHand, i.allocated) }));
      }),
  };
}

// ---------- SOAP ----------
const NS = 'urn:threadline:warehouse:v1';
const builder = new XMLBuilder({ ignoreAttributes: false, suppressEmptyNode: true });
const parser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  // Always arrays, even when the warehouse returns a single <Item>
  isArray: (name) => name === 'Item',
  // SKUs like "0042" must stay strings
  parseTagValue: true,
  numberParseOptions: { leadingZeros: false, hex: false },
});

export function stockRequestEnvelope(skus: string[], apiKey: string) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    builder.build({
      'soap:Envelope': {
        '@_xmlns:soap': 'http://schemas.xmlsoap.org/soap/envelope/',
        '@_xmlns:wh': NS,
        'soap:Header': { 'wh:Auth': { 'wh:ApiKey': apiKey } },
        'soap:Body': { 'wh:GetStockLevels': { 'wh:Skus': { 'wh:Sku': skus } } },
      },
    })
  );
}

export function parseStockResponse(xml: string): StockLine[] {
  const doc = parser.parse(xml);
  const body = doc?.Envelope?.Body;
  if (!body) throw new WarehouseError('SOAP response has no Body');
  if (body.Fault) throw new WarehouseError(`SOAP fault: ${body.Fault.faultstring ?? 'unknown'}`, body.Fault);
  const items: { Sku: string | number; OnHand: number; Allocated: number }[] = body.GetStockLevelsResponse?.Items?.Item ?? [];
  return items.map((i) => ({ sku: String(i.Sku), sellable: sellable(Number(i.OnHand), Number(i.Allocated)) }));
}

export function soapWarehouse({ baseUrl, apiKey, fetch: f = fetch, timeoutMs = 10_000, batchSize = 100 }: Options): WarehouseClient {
  return {
    protocol: 'soap',
    getStock: (skus) =>
      inBatches(skus, batchSize, async (batch) => {
        const res = await f(new URL('/soap/InventoryService', baseUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${NS}#GetStockLevels"` },
          body: stockRequestEnvelope(batch, apiKey),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        // SOAP 1.1 returns faults with HTTP 500, so parse before judging the status
        if (!res.ok && !text.includes('Fault')) throw new WarehouseError(`Warehouse SOAP ${res.status}`, text.slice(0, 300));
        return parseStockResponse(text);
      }),
  };
}

export function warehouseClient(protocol: 'rest' | 'soap', opts: Options) {
  return protocol === 'soap' ? soapWarehouse(opts) : restWarehouse(opts);
}
