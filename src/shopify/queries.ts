// Admin GraphQL operations, validated against the 2026-07 schema with Shopify's Dev MCP.
// Scopes: read_products, write_products, read_inventory, write_inventory, read_locations, read_orders.

export const PRODUCTS_PAGE = /* GraphQL */ `
  query ProductsPage($first: Int!, $after: String) {
    products(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        title
        handle
        status
        productType
        updatedAt
        variants(first: 100) {
          nodes {
            id
            sku
            title
            price
            selectedOptions { name value }
            inventoryItem { id tracked }
          }
        }
      }
    }
  }
`;

export const LOCATION_INVENTORY = /* GraphQL */ `
  query LocationInventory($locationId: ID!, $first: Int!, $after: String) {
    location(id: $locationId) {
      id
      name
      inventoryLevels(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          updatedAt
          item { id sku }
          quantities(names: ["available", "on_hand"]) { name quantity }
        }
      }
    }
  }
`;

export const LOCATIONS = /* GraphQL */ `
  query Locations {
    locations(first: 20) {
      nodes { id name isActive }
    }
  }
`;

/** Compare-and-swap (`changeFromQuantity`) + @idempotent: safe to retry, and never overwrites a sale that landed meanwhile. */
export const SET_AVAILABLE = /* GraphQL */ `
  mutation SetAvailable($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup {
        reason
        referenceDocumentUri
        changes { name delta quantityAfterChange }
      }
      userErrors { code field message }
    }
  }
`;

export const SEED_PRODUCT = /* GraphQL */ `
  mutation SeedProduct($input: ProductSetInput!, $synchronous: Boolean!) {
    productSet(input: $input, synchronous: $synchronous) {
      product {
        id
        handle
        variants(first: 50) { nodes { id sku } }
      }
      userErrors { field message code }
    }
  }
`;

export const REGISTER_WEBHOOK = /* GraphQL */ `
  mutation RegisterWebhook($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
      webhookSubscription { id topic uri }
      userErrors { field message }
    }
  }
`;

// ---------- response types ----------
export interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

export interface ProductNode {
  id: string;
  title: string;
  handle: string;
  status: string;
  productType: string;
  updatedAt: string;
  variants: {
    nodes: {
      id: string;
      sku: string | null;
      title: string;
      price: string;
      selectedOptions: { name: string; value: string }[];
      inventoryItem: { id: string; tracked: boolean };
    }[];
  };
}

export interface InventoryLevelNode {
  id: string;
  updatedAt: string;
  item: { id: string; sku: string | null };
  quantities: { name: string; quantity: number }[];
}

/** Fresh stock for one item, used to retry a compare-and-swap that went stale. */
export const ITEM_AVAILABLE = /* GraphQL */ `
  query ItemAvailable($inventoryItemId: ID!, $locationId: ID!) {
    inventoryItem(id: $inventoryItemId) {
      id
      inventoryLevel(locationId: $locationId) {
        quantities(names: ["available"]) { name quantity }
      }
    }
  }
`;
