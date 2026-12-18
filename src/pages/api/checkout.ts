import type { APIRoute } from "astro";
import {
  createCheckoutUrlForCart,
  type CheckoutLineItemInput,
} from "../../lib/square-store";
import { isStoreOpen } from "../../lib/store-status";

function getString(formData: FormData, key: string): string {
  const value = formData.get(key);

  return typeof value === "string" ? value.trim() : "";
}

function getQuantity(value: unknown): number {
  const quantity = Number.parseInt(String(value), 10);

  if (!Number.isFinite(quantity)) {
    return 1;
  }

  // No upper clamp: checkout rejects totals above 100 units instead of
  // quietly selling fewer than the shopper asked for.
  return Math.max(1, quantity);
}

function parseCartItems(raw: string): CheckoutLineItemInput[] {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  const items: CheckoutLineItemInput[] = [];

  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const record = entry as Record<string, unknown>;
    const productId =
      typeof record.productId === "string" ? record.productId.trim() : "";
    const productSlug =
      typeof record.productSlug === "string" ? record.productSlug.trim() : "";

    if (!productId || !productSlug) {
      continue;
    }

    const variantId =
      typeof record.variantId === "string" && record.variantId.trim()
        ? record.variantId.trim()
        : undefined;

    items.push({
      productId,
      productSlug,
      variantId,
      quantity: getQuantity(record.quantity),
    });
  }

  return items;
}

function closedCheckoutRedirect(redirect: Parameters<APIRoute>[0]["redirect"]): Response {
  const response = redirect("/shop", 303);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export const POST: APIRoute = async ({ request, redirect }) => {
  if (!isStoreOpen()) {
    return closedCheckoutRedirect(redirect);
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return new Response(null, { status: 400 });
  }
  const cartPayload = getString(formData, "cart");
  const productSlug = getString(formData, "productSlug");
  const fallbackPath = cartPayload
    ? "/shop?checkout=error"
    : productSlug
      ? `/product-page/${encodeURIComponent(productSlug)}?checkout=error`
      : "/shop?checkout=error";

  const items = cartPayload
    ? parseCartItems(cartPayload)
    : [
        {
          productId: getString(formData, "productId"),
          productSlug,
          variantId: getString(formData, "variantId") || undefined,
          quantity: getQuantity(getString(formData, "quantity")),
        },
      ];

  if (!isStoreOpen()) {
    return closedCheckoutRedirect(redirect);
  }

  try {
    const checkoutUrl = await createCheckoutUrlForCart(items);

    return redirect(checkoutUrl, 303);
  } catch (error) {
    console.error("Failed to create Square checkout", error);
    return redirect(fallbackPath, 303);
  }
};
