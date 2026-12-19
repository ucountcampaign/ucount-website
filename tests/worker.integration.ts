import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

type CmsResult = { elapsed: number; settings: { siteName: string }; section: { title: string } };
type CardResult = { slug: string; name: string; price: string; inStock: boolean };
type CatalogResult = {
  home: { products: CardResult[]; collections: { name: string }[] };
  shop: { products: CardResult[] };
  calls: Record<string, number>;
};
type ProductResult = { id: string; name: string; price: string; images: { url: string }[]; variants: { id: string; quantity: number | null }[] };
type TimedResult = { elapsed: number; value: string };

test("Cloudflare retains late Wix refreshes and rejects malformed form posts before Wix calls", { timeout: 45000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ucount-cache-test-"));
  const config = join(directory, "wrangler.json");
  await writeFile(config, JSON.stringify({
    name: "ucount-cache-local-verification",
    main: fileURLToPath(new URL("./fixtures/cache-worker.ts", import.meta.url)),
    compatibility_date: "2026-04-15",
    define: { "import.meta.env": "{}" },
    alias: { "astro:middleware": fileURLToPath(new URL("../node_modules/astro/dist/core/middleware/index.js", import.meta.url)) },
    vars: { WIX_DATA_API_KEY: "local-fixture-key", SQUARE_ACCESS_TOKEN: "local-fixture-key", SQUARE_LOCATION_ID: "fixture-location", WIX_EVENTS_API_KEY: "local-fixture-key", WIX_FORMS_API_KEY: "local-fixture-key", STORE_MODE: "open" },
  }));
  const child = spawn(process.execPath, [
    fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url)),
    "dev", "--config", config, "--local", "--ip", "127.0.0.1", "--port", "0",
  ], { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const capture = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-12000); };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  t.after(async () => {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), sleep(2000)]);
    await rm(directory, { recursive: true, force: true });
  });
  let origin: string | undefined;
  for (let attempt = 0; attempt < 150; attempt++) {
    origin = output.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (origin) break;
    if (child.exitCode !== null) assert.fail(output);
    await sleep(100);
  }
  assert.ok(origin, output);
  const get = async <T>(path: string): Promise<T> => {
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };

  await get("/configure?productDelay=5000");
  const canonicalPaths = ["/llms-full.txt", "/sitemap.xml", "/product"];
  const unavailable = await Promise.all(canonicalPaths.map(path => fetch(origin + path)));
  for (const response of unavailable) {
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  await sleep(1300);
  for (const path of canonicalPaths) {
    const response: Response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /fixture-product/);
  }
  await get("/configure?productDelay=0");
  const primary = await get<CmsResult>("/cms");
  assert.equal(primary.settings.siteName, "Primary Wix fixture");
  assert.equal(primary.section.title, "Verified CMS title");
  const catalog = await get<CatalogResult>("/catalog");
  assert.equal(catalog.home.products[0].slug, "fixture-product");
  assert.equal(catalog.shop.products[0].slug, "fixture-product");
  assert.equal(catalog.calls["/v2/catalog/search"], 2);
  const calls = await get<Record<string, number>>("/stats");
  for (const path of ["/api/contact", "/api/checkout"]) {
    const invalid: Response = await fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(invalid.status, 400);
  }
  assert.deepEqual(await get("/stats"), calls);
  const submit = (path: string, values: Record<string, string>) => fetch(origin + path, {
    method: "POST", body: new URLSearchParams(values), redirect: "manual",
  });
  const sent = await submit("/api/contact", { firstName: "Fixture", email: "fixture@example.test", message: "Local test" });
  assert.equal(sent.status, 303);
  assert.equal(sent.headers.get("location"), "/contact?status=sent");
  const cart = await submit("/api/checkout", { productId: "fixture-product", productSlug: "fixture-product", variantId: "fixture-variation", quantity: "1" });
  assert.equal(cart.status, 303);
  assert.equal(cart.headers.get("location"), "https://square.link/u/fixture");

  // Square catalog rules: customer-facing name, in-stock price, and options
  // that a Payment Link cannot sell.
  const scarf = catalog.shop.products.find((product) => product.slug === "fixture-scarf");
  assert.deepEqual(scarf && { name: scarf.name, price: scarf.price, inStock: scarf.inStock }, { name: "Fixture Scarf", price: "$20.00", inStock: true });
  const scarfPage = await get<ProductResult>("/product?slug=fixture-scarf");
  assert.deepEqual(scarfPage.variants.map((variant) => [variant.id, variant.quantity]), [["scarf-cheap", 0], ["scarf-dear", 4], ["scarf-hidden", 3], ["scarf-untracked", null]]);
  assert.ok(scarfPage.images.every((image) => !image.url.endsWith("/hidden.jpg")), "hidden option image stays out of the gallery");
  // The name-plus-ID alias keeps a product reachable if its plain slug moves.
  assert.equal((await get<ProductResult>("/product?slug=fixture-product-roduct")).id, "fixture-product");

  // Checkout checks the total per variation, requires a variation, and counts
  // only this location's stock.
  const paymentLinks = () => get<Record<string, number>>("/stats").then((stats) => stats["/v2/online-checkout/payment-links"] ?? 0);
  const linksBefore = await paymentLinks();
  const line = (variantId: string | undefined, quantity: number, productSlug = "fixture-product") =>
    ({ productId: productSlug, productSlug, ...(variantId ? { variantId } : {}), quantity });
  for (const lines of [
    [line("fixture-variation", 3), line("fixture-variation", 3)],
    [line("scarf-untracked", 100, "fixture-scarf"), line("scarf-untracked", 1, "fixture-scarf")],
    [line("scarf-untracked", 101, "fixture-scarf")],
    [line(undefined, 1)],
    [line("scarf-dear", 5, "fixture-scarf")],
    [line("scarf-variable", 1, "fixture-scarf")],
  ]) {
    const rejected = await submit("/api/checkout", { cart: JSON.stringify(lines) });
    assert.equal(rejected.headers.get("location"), "/shop?checkout=error", JSON.stringify(lines));
  }
  assert.equal(await paymentLinks(), linksBefore);
  // The cart refreshes saved lines with current prices and stock. Hidden and
  // unknown variations are left out.
  const cartResponse = await fetch(origin + "/api/cart?variants=scarf-dear,scarf-hidden,unknown-id");
  assert.equal(cartResponse.headers.get("cache-control"), "no-store");
  const cartRefresh = await cartResponse.json();
  assert.deepEqual(cartRefresh, {
    open: true,
    variants: { "scarf-dear": { productId: "fixture-scarf", price: "$20.00", priceValue: 20, inStock: true, quantity: 4 } },
  });

  // Invalid IDs never reach Square, and one request covers at most 100 IDs.
  const statsBeforeInvalid = await get<Record<string, number>>("/stats");
  assert.deepEqual(await get("/api/cart?variants=bad!id,%20"), { open: true, variants: {} });
  assert.deepEqual(await get("/stats"), statsBeforeInvalid);
  const overLimit = Array.from({ length: 100 }, (_, index) => `filler-${index}`).concat("scarf-dear").join(",");
  assert.deepEqual(await get(`/api/cart?variants=${overLimit}`), { open: true, variants: {} });

  // Checkout finds the item by ID, so a saved line with a stale slug still works.
  const scarfOrder = await submit("/api/checkout", { cart: JSON.stringify([{ ...line("scarf-dear", 4, "fixture-scarf"), productSlug: "stale-slug" }]) });
  assert.equal(scarfOrder.headers.get("location"), "https://square.link/u/fixture");

  await get("/configure?delay=5000&title=Updated%20CMS%20title&advance=61000");
  const stale = await get<CmsResult>("/cms");
  assert.ok(stale.elapsed >= 3900 && stale.elapsed < 4800, JSON.stringify(stale));
  assert.equal(stale.section.title, "Verified CMS title");
  assert.equal((await get<CmsResult>("/cms")).section.title, "Verified CMS title");
  await sleep(1300);
  assert.equal((await get<CmsResult>("/cms")).section.title, "Updated CMS title");

  const cold = await get<TimedResult>("/slow?key=cold");
  assert.equal(cold.value, "page fallback");
  assert.ok(cold.elapsed >= 3900 && cold.elapsed < 4800, JSON.stringify(cold));
  await sleep(1300);
  assert.equal((await get<TimedResult>("/slow?key=cold")).value, "late primary source");
  await get("/configure?eventDelay=4500");
  assert.equal((await fetch(origin + "/event?slug=slow-event")).status, 503);
  await sleep(700);
  assert.equal((await get<{ id: string }>("/event?slug=slow-event")).id, "fixture-event");
  await get("/configure");
  assert.equal((await get<{ id: string }>("/event")).id, "fixture-event");
  await get("/configure?malformedEvents&advance=61000");
  assert.equal((await get<{ id: string }>("/event")).id, "fixture-event");
  await get("/configure?eventDeleted=true&advance=31000");
  assert.equal(await get("/event"), null);
  for (const failure of ["failedCatalog", "failedInventory", "erroredCatalog", "malformedCatalog", "emptyCatalog", "arrayCatalog", "malformedInventory"]) {
    await get(`/configure?${failure}&advance=61000`);
    const retained = await get<CatalogResult>("/catalog");
    assert.equal(retained.home.products[0].slug, "fixture-product");
    assert.equal(retained.home.collections[0].name, "Fixture category");
  }
  // Cart prices never come from data older than a minute. With Square still
  // failing, the cart endpoint answers 503 and the cart keeps its saved values.
  const unavailableCart = await fetch(origin + "/api/cart?variants=scarf-dear");
  assert.equal(unavailableCart.status, 503);
  assert.equal(unavailableCart.headers.get("cache-control"), "no-store");
  assert.equal(unavailableCart.headers.get("retry-after"), "5");
});

test("Closed store mode blocks checkout and omits products without calling Square", { timeout: 45000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ucount-closed-store-test-"));
  const config = join(directory, "wrangler.json");
  await writeFile(config, JSON.stringify({
    name: "ucount-closed-store-verification",
    main: fileURLToPath(new URL("./fixtures/cache-worker.ts", import.meta.url)),
    compatibility_date: "2026-04-15",
    define: { "import.meta.env": "{}" },
    alias: { "astro:middleware": fileURLToPath(new URL("../node_modules/astro/dist/core/middleware/index.js", import.meta.url)) },
    vars: {
      WIX_DATA_API_KEY: "local-fixture-key",
      SQUARE_ACCESS_TOKEN: "local-fixture-key",
      SQUARE_LOCATION_ID: "fixture-location",
      WIX_EVENTS_API_KEY: "local-fixture-key",
      WIX_FORMS_API_KEY: "local-fixture-key",
      STORE_MODE: "closed",
    },
  }));
  const child = spawn(process.execPath, [
    fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url)),
    "dev", "--config", config, "--local", "--ip", "127.0.0.1", "--port", "0",
  ], { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const capture = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-12000); };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  t.after(async () => {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), sleep(2000)]);
    await rm(directory, { recursive: true, force: true });
  });
  let origin: string | undefined;
  for (let attempt = 0; attempt < 150; attempt++) {
    origin = output.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (origin) break;
    if (child.exitCode !== null) assert.fail(output);
    await sleep(100);
  }
  assert.ok(origin, output);

  const checkoutValid = await fetch(origin + "/api/checkout", {
    method: "POST",
    body: new URLSearchParams({ productId: "fixture-product", productSlug: "fixture-product", quantity: "1" }),
    redirect: "manual",
  });
  assert.equal(checkoutValid.status, 303);
  assert.equal(checkoutValid.headers.get("location"), "/shop");
  assert.equal(checkoutValid.headers.get("cache-control"), "no-store");

  const checkoutMalformed = await fetch(origin + "/api/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    redirect: "manual",
  });
  assert.equal(checkoutMalformed.status, 303);
  assert.equal(checkoutMalformed.headers.get("location"), "/shop");

  const sitemapResponse = await fetch(origin + "/sitemap.xml");
  assert.equal(sitemapResponse.status, 200);
  assert.equal(sitemapResponse.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  const sitemapXml = await sitemapResponse.text();
  assert.match(sitemapXml, /\/shop<\/loc>/);
  assert.doesNotMatch(sitemapXml, /fixture-product/);

  const llmsFullResponse = await fetch(origin + "/llms-full.txt");
  assert.equal(llmsFullResponse.status, 200);
  assert.equal(llmsFullResponse.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  const llmsFullText = await llmsFullResponse.text();
  assert.match(llmsFullText, /\/shop/);
  assert.match(llmsFullText, /reopening in the New Year/i);
  assert.doesNotMatch(llmsFullText, /fixture-product/);

  const llmsIndexResponse = await fetch(origin + "/llms.txt");
  assert.equal(llmsIndexResponse.status, 200);
  assert.match(await llmsIndexResponse.text(), /reopening in the New Year/i);

  const closedCart = await fetch(origin + "/api/cart?variants=fixture-variation");
  assert.deepEqual(await closedCart.json(), { open: false });

  const statsResponse = await fetch(origin + "/stats");
  assert.equal(statsResponse.status, 200);
  const calls = await statsResponse.json() as Record<string, number>;
  for (const pathname of Object.keys(calls)) {
    assert.doesNotMatch(pathname, /^\/v2\//, `Unexpected Square call: ${pathname}`);
  }
});
