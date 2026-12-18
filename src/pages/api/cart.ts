import type { APIRoute } from "astro";
import { getCartVariantDetails } from "../../lib/square-store";
import { isStoreOpen } from "../../lib/store-status";

// The cart sends at most this many IDs per request and batches the rest.
const MAX_VARIANTS = 100;

/**
 * GET /api/cart?variants=ID1,ID2 returns current price and stock for saved
 * cart variations. The cart calls it when it opens, so a saved line never
 * shows an old price. Reads come from the cached catalog, not Square directly.
 */
export const GET: APIRoute = async ({ url }) => {
  const headers = { "Cache-Control": "no-store", "Content-Type": "application/json" };

  // The cart skips its refresh when the shop is closed.
  if (!isStoreOpen()) {
    return new Response(JSON.stringify({ open: false }), { headers });
  }

  const variantIds = [
    ...new Set(
      (url.searchParams.get("variants") ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)),
    ),
  ].slice(0, MAX_VARIANTS);

  if (!variantIds.length) {
    return new Response(JSON.stringify({ open: true, variants: {} }), { headers });
  }

  try {
    const variants = await getCartVariantDetails(variantIds);
    return new Response(JSON.stringify({ open: true, variants }), { headers });
  } catch (error) {
    console.error("Failed to refresh cart prices", error);
    return new Response(null, { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "5" } });
  }
};
