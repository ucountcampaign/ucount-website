export const siteCache = {
  ttlSeconds: 60,
  staleWhileRevalidateSeconds: 60 * 60,
  errorTtlSeconds: 30,
  readWaitSeconds: 4,
  refreshTimeoutSeconds: 20,
  maxEntries: 256,
} as const;

export const siteCacheTtlMs = siteCache.ttlSeconds * 1000;
export const siteCacheStaleTtlMs =
  siteCache.staleWhileRevalidateSeconds * 1000;
export const siteCacheErrorTtlMs = siteCache.errorTtlSeconds * 1000;

export const publicCacheControl = [
  "public",
  `max-age=${siteCache.ttlSeconds}`,
  `s-maxage=${siteCache.ttlSeconds}`,
  `stale-while-revalidate=${siteCache.staleWhileRevalidateSeconds}`,
].join(", ");

// Store-dependent routes must revalidate so scheduled cutoffs and runtime
// STORE_MODE overrides take effect immediately without waiting out a 1-hour
// browser stale-while-revalidate window. Upstream Wix data stays memoized in
// the Worker's in-process read cache.
export const storeCacheControl = "public, max-age=0, must-revalidate";

export function setPublicCacheControl(headers: Headers): void {
  headers.set("Cache-Control", publicCacheControl);
}

export function setStoreCacheControl(headers: Headers): void {
  headers.set("Cache-Control", storeCacheControl);
}
