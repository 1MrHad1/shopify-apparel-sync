import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildMockWarehouse, type StockTable } from '../src/mock/warehouse-server.js';
import { parseStockResponse, restWarehouse, soapWarehouse, stockRequestEnvelope, WarehouseError } from '../src/warehouse/client.js';

const stock: StockTable = new Map([
  ['TL-TEE-BLK-M', { onHand: 12, allocated: 2 }],
  ['TL-HOOD-SND-L', { onHand: 1, allocated: 3 }], // over-allocated → 0 sellable
  ['0042', { onHand: 5, allocated: 0 }], // numeric-looking SKU must stay a string
]);
const server = buildMockWarehouse(stock, 'wh-key');
let base = '';

beforeAll(async () => {
  base = await server.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(() => server.close());

describe.each([
  ['rest', restWarehouse],
  ['soap', soapWarehouse],
] as const)('%s warehouse client', (_name, make) => {
  it('returns sellable stock (on hand − allocated, floor 0) for known SKUs', async () => {
    const lines = await make({ baseUrl: base, apiKey: 'wh-key' }).getStock(['TL-TEE-BLK-M', 'TL-HOOD-SND-L', 'UNKNOWN', '0042']);
    expect(lines).toEqual([
      { sku: 'TL-TEE-BLK-M', sellable: 10 },
      { sku: 'TL-HOOD-SND-L', sellable: 0 },
      { sku: '0042', sellable: 5 },
    ]);
  });

  it('batches large requests', async () => {
    const lines = await make({ baseUrl: base, apiKey: 'wh-key', batchSize: 1 }).getStock(['TL-TEE-BLK-M', '0042']);
    expect(lines.map((l) => l.sku)).toEqual(['TL-TEE-BLK-M', '0042']);
  });

  it('fails clearly on bad credentials', async () => {
    await expect(make({ baseUrl: base, apiKey: 'nope' }).getStock(['TL-TEE-BLK-M'])).rejects.toBeInstanceOf(WarehouseError);
  });
});

describe('SOAP envelope', () => {
  it('escapes SKU text and carries the API key in the header', () => {
    const xml = stockRequestEnvelope(['A&B<1>'], 'k');
    expect(xml).toContain('<wh:ApiKey>k</wh:ApiKey>');
    expect(xml).toContain('A&amp;B&lt;1&gt;');
  });

  it('parses a single-item response as a list and surfaces faults', () => {
    const one = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wh="urn:threadline:warehouse:v1"><soap:Body><wh:GetStockLevelsResponse><wh:Items><wh:Item><wh:Sku>X</wh:Sku><wh:OnHand>4</wh:OnHand><wh:Allocated>1</wh:Allocated></wh:Item></wh:Items></wh:GetStockLevelsResponse></soap:Body></soap:Envelope>`;
    expect(parseStockResponse(one)).toEqual([{ sku: 'X', sellable: 3 }]);
    const fault = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault><faultcode>soap:Server</faultcode><faultstring>Down for maintenance</faultstring></soap:Fault></soap:Body></soap:Envelope>`;
    expect(() => parseStockResponse(fault)).toThrow(/Down for maintenance/);
  });
});
