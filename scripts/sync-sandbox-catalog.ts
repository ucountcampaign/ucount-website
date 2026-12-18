/**
 * Copies the production Square test items into the Square sandbox, so the shop
 * can be tested locally against realistic data without touching production.
 *
 * - Production is read only. The production client refuses every endpoint
 *   that is not in PRODUCTION_READS.
 * - The sandbox catalog is replaced. The script reads production, downloads
 *   and uploads every image, then deletes the old sandbox items, categories
 *   and images, then copies the test items in. It stops on any Square error.
 * - "Test items" are the items in any category whose name starts with
 *   CATEGORY_PREFIX (default "BEE'S TEST"). The copy keeps their other
 *   categories, images, variations, prices, archive state, website visibility
 *   and IN_STOCK counts. Sales channels are not copied: the sandbox has none.
 *   Square ignores writes to "sold out", so a variation sold out in
 *   production gets inventory tracking and a sandbox stock of zero instead.
 *
 * Usage (tokens are in the 1Password item "Square API | UCOUNT"):
 *   SQUARE_PRODUCTION_TOKEN=... SQUARE_SANDBOX_TOKEN=... \
 *     node scripts/sync-sandbox-catalog.ts
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { openAsBlob, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

const API_VERSION = "2026-07-15";
const CATEGORY_PREFIX = process.env.CATEGORY_PREFIX ?? "BEE'S TEST";
const PRODUCTION_READS = new Set([
  "/v2/locations",
  "/v2/catalog/search",
  "/v2/inventory/counts/batch-retrieve",
]);

type Money = { amount: number; currency: string };
type LocationOverride = {
  location_id: string;
  pricing_type?: string;
  price_money?: Money;
  track_inventory?: boolean | null;
  sold_out?: boolean | null;
};
type Presence = {
  present_at_all_locations?: boolean;
  present_at_location_ids?: string[];
  absent_at_location_ids?: string[];
};
type VariationData = {
  name?: string;
  sku?: string;
  ordinal?: number;
  pricing_type?: string;
  price_money?: Money;
  track_inventory?: boolean;
  sellable?: boolean;
  stockable?: boolean;
  image_ids?: string[];
  location_overrides?: LocationOverride[];
};
type ItemData = {
  name?: string;
  description?: string;
  description_html?: string;
  abbreviation?: string;
  buyer_facing_name?: string;
  product_type?: string;
  is_taxable?: boolean;
  is_archived?: boolean;
  ecom_visibility?: string;
  skip_modifier_screen?: boolean;
  categories?: { id: string }[];
  reporting_category?: { id: string };
  image_ids?: string[];
  variations?: CatalogObject[];
};
type CatalogObject = Presence & {
  type: string;
  id: string;
  item_data?: ItemData;
  item_variation_data?: VariationData;
  category_data?: { name?: string; parent_category?: { id: string } };
  image_data?: { name?: string; url?: string; caption?: string };
};
type SearchResponse = { objects?: CatalogObject[]; related_objects?: CatalogObject[]; cursor?: string };
type InventoryCount = { catalog_object_id: string; location_id: string; quantity: string; state: string };

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

/** A Square API client. `allowed` limits which paths the client may call. */
function squareClient(host: string, token: string, allowed?: Set<string>) {
  const headers = { Authorization: `Bearer ${token}`, "Square-Version": API_VERSION };

  async function call<T>(path: string, body?: unknown): Promise<T> {
    if (allowed && !allowed.has(path)) throw new Error(`Refusing ${path} on ${host}: not a read endpoint.`);
    const response = await fetch(`https://${host}${path}`, {
      method: body ? "POST" : "GET",
      headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await response.json()) as T & { errors?: { code: string; detail?: string }[] };
    const isObject = typeof data === "object" && data !== null && !Array.isArray(data);
    // Square can report errors in a success response, for example in a batch.
    if (!response.ok || !isObject || data.errors?.length) {
      throw new Error(`${path}: ${JSON.stringify(data?.errors ?? response.status)}`);
    }
    return data;
  }

  async function search(objectTypes: string[], includeRelated = false) {
    const objects: CatalogObject[] = [];
    const related: CatalogObject[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    do {
      const page: SearchResponse = await call("/v2/catalog/search", {
        object_types: objectTypes,
        include_related_objects: includeRelated,
        limit: 1000,
        ...(cursor ? { cursor } : {}),
      });
      objects.push(...(page.objects ?? []));
      related.push(...(page.related_objects ?? []));
      cursor = page.cursor;
      if (cursor && seenCursors.has(cursor)) throw new Error(`Square repeated a catalog page cursor on ${host}.`);
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return { objects, related };
  }

  async function onlyLocationId(): Promise<string> {
    const { locations = [] } = await call<{ locations?: { id: string; status: string }[] }>("/v2/locations");
    const active = locations.filter((location) => location.status === "ACTIVE");
    if (active.length !== 1) throw new Error(`Expected one active location on ${host}, found ${active.length}.`);
    return active[0].id;
  }

  return { host, headers, call, search, onlyLocationId };
}

function chunks<T>(rows: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(rows.length / size) }, (_, index) => rows.slice(index * size, (index + 1) * size));
}

const production = squareClient("connect.squareup.com", requireEnv("SQUARE_PRODUCTION_TOKEN"), PRODUCTION_READS);
const sandbox = squareClient("connect.squareupsandbox.com", requireEnv("SQUARE_SANDBOX_TOKEN"));
const [productionLocation, sandboxLocation] = await Promise.all([production.onlyLocationId(), sandbox.onlyLocationId()]);

// 1. Read the production test items and every category they use.
const categories = new Map((await production.search(["CATEGORY"])).objects.map((category) => [category.id, category]));
const testCategoryIds = new Set(
  [...categories.values()].filter((category) => category.category_data?.name?.startsWith(CATEGORY_PREFIX)).map((category) => category.id),
);
if (!testCategoryIds.size) throw new Error(`No production category name starts with "${CATEGORY_PREFIX}".`);

const catalog = await production.search(["ITEM"], true);
const items = catalog.objects.filter((item) => item.item_data?.categories?.some((category) => testCategoryIds.has(category.id)));
const imagesById = new Map(catalog.related.filter((object) => object.type === "IMAGE").map((image) => [image.id, image]));

const usedCategoryIds = new Set<string>();
const addCategory = (id: string | undefined) => {
  while (id && categories.has(id) && !usedCategoryIds.has(id)) {
    usedCategoryIds.add(id);
    id = categories.get(id)?.category_data?.parent_category?.id;
  }
};
for (const item of items) {
  item.item_data?.categories?.forEach((category) => addCategory(category.id));
  addCategory(item.item_data?.reporting_category?.id);
}

if (!items.length) throw new Error(`No production items are in a "${CATEGORY_PREFIX}" category. The sandbox is unchanged.`);

const variations = items.flatMap((item) => item.item_data?.variations ?? []);
const productionOverride = (variation: CatalogObject) =>
  variation.item_variation_data?.location_overrides?.find((override) => override.location_id === productionLocation);
// The location override wins over the variation's own tracking flag, as in the storefront.
const trackedVariationIds = variations
  .filter((variation) => productionOverride(variation)?.track_inventory ?? variation.item_variation_data?.track_inventory)
  .map((variation) => variation.id);
const soldOutVariationIds = new Set(
  variations.filter((variation) => productionOverride(variation)?.sold_out).map((variation) => variation.id),
);
const counts: InventoryCount[] = [];
for (const ids of chunks(trackedVariationIds, 500)) {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const page: { counts?: InventoryCount[]; cursor?: string } = await production.call(
      "/v2/inventory/counts/batch-retrieve",
      { catalog_object_ids: ids, location_ids: [productionLocation], states: ["IN_STOCK"], ...(cursor ? { cursor } : {}) },
    );
    // Keep only this location's IN_STOCK counts, as the storefront does.
    counts.push(
      ...(page.counts ?? []).filter((count) => count.location_id === productionLocation && count.state === "IN_STOCK"),
    );
    cursor = page.cursor;
    if (cursor && seenCursors.has(cursor)) throw new Error("Square repeated an inventory page cursor. The sandbox is unchanged.");
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
}

// Download every image to disk before the sandbox changes, so a failed
// download leaves the sandbox as it was. Files on disk keep memory use flat.
const imageIds = new Set(
  items.flatMap((item) => [
    ...(item.item_data?.image_ids ?? []),
    ...(item.item_data?.variations ?? []).flatMap((variation) => variation.item_variation_data?.image_ids ?? []),
  ]),
);
const downloadDir = await mkdtemp(join(tmpdir(), "square-sandbox-images-"));
process.on("exit", () => rmSync(downloadDir, { recursive: true, force: true }));
const downloads: { imageId: string; image: CatalogObject; filePath: string; contentType: string; fileName: string }[] = [];
for (const imageId of imageIds) {
  const image = imagesById.get(imageId);
  const url = image?.image_data?.url;
  if (!image || !url) throw new Error(`Image ${imageId} has no URL in production. The sandbox is unchanged.`);
  const download = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!download.ok) throw new Error(`Image download failed for ${imageId}: ${download.status}. The sandbox is unchanged.`);
  const bytes = new Uint8Array(await download.arrayBuffer());
  const contentType = download.headers.get("content-type")?.split(";")[0].trim() ?? "";
  if (!bytes.length || !contentType.startsWith("image/")) {
    throw new Error(`Image ${imageId} downloaded empty or not as an image. The sandbox is unchanged.`);
  }
  const filePath = join(downloadDir, `${downloads.length}`);
  await writeFile(filePath, bytes);
  downloads.push({ imageId, image, filePath, contentType, fileName: new URL(url).pathname.split("/").pop() || "image.jpg" });
}

// Check every stock count before the sandbox changes.
// Square allows negative stock, but a physical count cannot be negative.
const quantityByVariation = new Map(
  counts.map((count) => {
    const quantity = Number(count.quantity);
    if (count.quantity?.trim() === "" || !Number.isFinite(quantity)) {
      throw new Error(`Square returned an invalid stock count for ${count.catalog_object_id}. The sandbox is unchanged.`);
    }
    return [count.catalog_object_id, String(Math.max(0, quantity))];
  }),
);
for (const variationId of soldOutVariationIds) quantityByVariation.set(variationId, "0");

// The old sandbox catalog, listed before this run adds anything.
const existing = (await sandbox.search(["ITEM", "CATEGORY", "IMAGE"])).objects.map((object) => object.id);

// 2. Upload each image once, unattached, so items and variations can share it.
// Uploads run before the old catalog is deleted: if Square rejects an image,
// the sandbox keeps its items. A later run removes any leftover images.
const sandboxImageIds = new Map<string, string>();
for (const { imageId, image, filePath, contentType, fileName } of downloads) {
  const form = new FormData();
  const request = {
    idempotency_key: crypto.randomUUID(),
    image: { type: "IMAGE", id: "#image", image_data: { name: image.image_data?.name, caption: image.image_data?.caption } },
  };
  form.append("request", new Blob([JSON.stringify(request)], { type: "application/json" }));
  form.append("image_file", await openAsBlob(filePath, { type: contentType }), fileName);
  const response = await fetch(`https://${sandbox.host}/v2/catalog/images`, {
    method: "POST",
    headers: sandbox.headers,
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  const data = (await response.json()) as { image?: { id?: string }; errors?: unknown[] } | null;
  const uploadedId = data?.image?.id;
  if (!response.ok || typeof uploadedId !== "string" || !uploadedId || data?.errors?.length) {
    throw new Error(`Image upload failed for ${imageId}: ${JSON.stringify(data?.errors ?? response.status)}`);
  }
  sandboxImageIds.set(imageId, uploadedId);
}

// 3. Delete the old sandbox catalog, but not the images uploaded above. Square
// can answer an upload with an existing image's ID, so filter by the IDs it
// returned, not only by what was listed before the uploads.
const keptImageIds = new Set(sandboxImageIds.values());
const toDelete = existing.filter((id) => !keptImageIds.has(id));
for (const ids of chunks(toDelete, 200)) {
  await sandbox.call("/v2/catalog/batch-delete", { object_ids: ids });
}

// 4. Copy categories and items in one batch. "#<production id>" is a
// temporary sandbox ID, so references resolve inside the batch.
const ref = (id: string) => `#${id}`;
const mapImages = (ids?: string[]) => ids?.flatMap((id) => sandboxImageIds.get(id) ?? []);
const mapPresence = (object: Presence): Presence => ({
  present_at_all_locations: object.present_at_all_locations ?? true,
  present_at_location_ids: object.present_at_location_ids?.includes(productionLocation) ? [sandboxLocation] : undefined,
  absent_at_location_ids: object.absent_at_location_ids?.includes(productionLocation) ? [sandboxLocation] : undefined,
});

const categoryObjects = [...usedCategoryIds].map((id) => {
  const data = categories.get(id)?.category_data;
  const parentId = data?.parent_category?.id;
  return {
    type: "CATEGORY",
    id: ref(id),
    category_data: { name: data?.name, ...(parentId && usedCategoryIds.has(parentId) ? { parent_category: { id: ref(parentId) } } : {}) },
  };
});

const itemObjects = items.map((item) => {
  const data = item.item_data ?? {};
  return {
    type: "ITEM",
    id: ref(item.id),
    ...mapPresence(item),
    item_data: {
      name: data.name,
      ...(data.description_html ? { description_html: data.description_html } : { description: data.description }),
      abbreviation: data.abbreviation,
      buyer_facing_name: data.buyer_facing_name,
      product_type: data.product_type,
      is_taxable: data.is_taxable,
      is_archived: data.is_archived,
      ecom_visibility: data.ecom_visibility,
      skip_modifier_screen: data.skip_modifier_screen,
      categories: data.categories?.filter((category) => usedCategoryIds.has(category.id)).map((category) => ({ id: ref(category.id) })),
      reporting_category: data.reporting_category && usedCategoryIds.has(data.reporting_category.id)
        ? { id: ref(data.reporting_category.id) }
        : undefined,
      image_ids: mapImages(data.image_ids),
      variations: (data.variations ?? []).map((variation) => {
        const v = variation.item_variation_data ?? {};
        return {
          type: "ITEM_VARIATION",
          id: ref(variation.id),
          ...mapPresence(variation),
          item_variation_data: {
            item_id: ref(item.id),
            name: v.name,
            sku: v.sku,
            ordinal: v.ordinal,
            pricing_type: v.pricing_type,
            price_money: v.price_money,
            track_inventory: v.track_inventory,
            sellable: v.sellable,
            stockable: v.stockable,
            image_ids: mapImages(v.image_ids),
            // "sold_out" is read only in Square, so it is mirrored as zero stock below.
            location_overrides: v.location_overrides
              ?.filter((override) => override.location_id === productionLocation)
              .map((override) => ({
                location_id: sandboxLocation,
                ...(override.pricing_type ? { pricing_type: override.pricing_type } : {}),
                ...(override.price_money ? { price_money: override.price_money } : {}),
                // A sold-out variation needs tracking so its zero stock shows as sold out.
                ...(override.sold_out
                  ? { track_inventory: true }
                  : override.track_inventory != null
                    ? { track_inventory: override.track_inventory }
                    : {}),
              })),
          },
        };
      }),
    },
  };
});

const upsert = await sandbox.call<{ id_mappings?: { client_object_id: string; object_id: string }[] }>(
  "/v2/catalog/batch-upsert",
  { idempotency_key: crypto.randomUUID(), batches: [{ objects: [...categoryObjects, ...itemObjects] }] },
);
const sandboxIds = new Map(upsert.id_mappings?.map((mapping) => [mapping.client_object_id, mapping.object_id]));
const expectedRefs = [...categoryObjects, ...itemObjects, ...variations.map((variation) => ({ id: ref(variation.id) }))];
const unmapped = expectedRefs.filter((object) => !sandboxIds.has(object.id)).map((object) => object.id);
if (unmapped.length) throw new Error(`Square did not create ${unmapped.length} objects: ${unmapped.join(", ")}`);

// 5. Set sandbox stock to the production IN_STOCK counts.
const occurredAt = new Date().toISOString();
const changes = [...quantityByVariation].map(([variationId, quantity]) => ({
  type: "PHYSICAL_COUNT",
  physical_count: {
    catalog_object_id: sandboxIds.get(ref(variationId)),
    state: "IN_STOCK",
    location_id: sandboxLocation,
    quantity,
    occurred_at: occurredAt,
  },
}));
for (const batch of chunks(changes, 100)) {
  await sandbox.call("/v2/inventory/changes/batch-create", { idempotency_key: crypto.randomUUID(), changes: batch });
}

console.log(
  [
    `Removed ${toDelete.length} sandbox objects.`,
    `Copied ${items.length} items, ${variations.length} variations, ${categoryObjects.length} categories, ${sandboxImageIds.size} images and ${changes.length} stock counts.`,
    ...(soldOutVariationIds.size ? [`Set ${soldOutVariationIds.size} sold-out variations to zero stock.`] : []),
    ...items.map((item) => `  - ${item.item_data?.name}${item.item_data?.is_archived ? " (archived)" : ""}`),
  ].join("\n"),
);
