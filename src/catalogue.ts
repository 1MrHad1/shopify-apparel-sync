/**
 * Demo catalogue for "Threadline", a fictional apparel brand. Used to seed a Shopify dev store
 * (scripts/seed-dev-store.ts) and the mock warehouse, so SKUs line up on both sides.
 * SKU scheme: TL-{style}-{colour}-{size}, e.g. TL-TEE-BLK-M
 */
export interface CatalogueProduct {
  code: string;
  title: string;
  handle: string;
  productType: string;
  price: string;
  colours: { code: string; name: string }[];
  sizes: string[];
}

export const CATALOGUE: CatalogueProduct[] = [
  {
    code: 'TEE',
    title: 'Classic Organic Tee',
    handle: 'classic-organic-tee',
    productType: 'T-Shirts',
    price: '899.00',
    colours: [{ code: 'BLK', name: 'Black' }, { code: 'WHT', name: 'White' }, { code: 'OLV', name: 'Olive' }],
    sizes: ['S', 'M', 'L', 'XL'],
  },
  {
    code: 'HOOD',
    title: 'Heavyweight Hoodie',
    handle: 'heavyweight-hoodie',
    productType: 'Hoodies',
    price: '2499.00',
    colours: [{ code: 'CHR', name: 'Charcoal' }, { code: 'SND', name: 'Sand' }],
    sizes: ['S', 'M', 'L', 'XL'],
  },
  {
    code: 'CHN',
    title: 'Relaxed Chino',
    handle: 'relaxed-chino',
    productType: 'Trousers',
    price: '1899.00',
    colours: [{ code: 'KHK', name: 'Khaki' }, { code: 'NVY', name: 'Navy' }],
    sizes: ['28', '30', '32', '34', '36'],
  },
];

export const skuFor = (style: string, colour: { code: string }, size: string) => `TL-${style}-${colour.code}-${size}`;
