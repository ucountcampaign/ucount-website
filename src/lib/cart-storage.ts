/**
 * Browser storage key for the cart. The key changed when the shop moved from
 * Wix to Square, because saved Wix product IDs cannot check out on Square.
 */
export const CART_STORAGE_KEY = "ucount-cart-square";

/** Keys from earlier stores. The cart removes them on load. */
export const LEGACY_CART_STORAGE_KEYS = ["ucount-cart"];
