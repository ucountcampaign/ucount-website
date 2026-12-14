import { env as cloudflareEnv } from "cloudflare:workers";
import {
  isStoreOpenAt,
  parseStoreMode,
  type StoreMode,
} from "./store-schedule";

type RuntimeEnv = Record<string, unknown>;

/**
 * Read `STORE_MODE` from Cloudflare Worker runtime bindings only (never
 * `import.meta.env`) so a developer's local `.env` cannot bake an override into
 * a production bundle.
 *
 * - `"closed"`: force closed immediately (e.g. `.dev.vars` or preview testing)
 * - `"open"`: force open (e.g. reopening once the Square storefront is ready)
 * - unset / any other value: follow `STORE_CLOSES_AT`
 */
export function getStoreMode(): StoreMode {
  return parseStoreMode((cloudflareEnv as RuntimeEnv).STORE_MODE);
}

export function isStoreOpen(now: Date = new Date(Date.now())): boolean {
  return isStoreOpenAt(now, getStoreMode());
}
