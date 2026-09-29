/** Full pull of products, variants and stock from Shopify into Postgres. Safe to re-run. */
import type { AdminClient } from '../shopify/admin.js';
import { LOCATION_INVENTORY, PRODUCTS_PAGE, type InventoryLevelNode, type PageInfo, type ProductNode } from '../shopify/queries.js';
import type { Db } from '../db/index.js';
import { colourOf, repo, sizeOf } from '../repo.js';

export async function pullCatalogue(admin: AdminClient, db: Db) {
  let products = 0;
  let variants = 0;
  const pages = admin.paginate<{ products: { pageInfo: PageInfo; nodes: ProductNode[] } }, ProductNode>(PRODUCTS_PAGE, { first: 50 }, (d) => d.products);
  for await (const p of pages) {
    // One transaction per product: its variants are always consistent with it
    await db.tx(async (q) => {
      const r = repo(q);
      await r.upsertProduct({ id: p.id, handle: p.handle, title: p.title, productType: p.productType || null, status: p.status, updatedAt: p.updatedAt });
      for (const v of p.variants.nodes) {
        await r.upsertVariant({
          id: v.id,
          productId: p.id,
          sku: v.sku,
          title: v.title,
          size: sizeOf(v.selectedOptions),
          colour: colourOf(v.selectedOptions),
          price: v.price,
          inventoryItemId: v.inventoryItem.tracked ? v.inventoryItem.id : null,
        });
      }
      await r.pruneVariants(p.id, p.variants.nodes.map((v) => v.id));
    });
    products++;
    variants += p.variants.nodes.length;
  }
  return { products, variants };
}

export async function pullInventory(admin: AdminClient, db: Db, locationId: string) {
  let levels = 0;
  const r = repo(db);
  const pages = admin.paginate<{ location: { inventoryLevels: { pageInfo: PageInfo; nodes: InventoryLevelNode[] } } | null }, InventoryLevelNode>(
    LOCATION_INVENTORY,
    { locationId, first: 100 },
    (d) => {
      if (!d.location) throw new Error(`Location ${locationId} not found`);
      return d.location.inventoryLevels;
    },
  );
  for await (const l of pages) {
    const q = (name: string) => l.quantities.find((x) => x.name === name)?.quantity ?? null;
    await r.upsertLevel({ inventoryItemId: l.item.id, locationId, available: q('available') ?? 0, onHand: q('on_hand'), updatedAt: l.updatedAt });
    levels++;
  }
  return { levels };
}
