/**
 * Scheduled cutoff for the U COUNT Marketplace reboot.
 *
 * U COUNT operates in Fort Collins, Colorado (America/Denver). December is
 * Mountain Standard Time (UTC-7, no daylight saving transition), so midnight at
 * the start of Monday, December 14, 2026 is 2026-12-14T07:00:00.000Z.
 */
export const STORE_CLOSES_AT = new Date("2026-12-14T00:00:00-07:00");

/** Mailchimp signup for people who want an email when the Marketplace reopens. */
export const STORE_REOPEN_SIGNUP_URL =
  "https://ucountcampaign.us4.list-manage.com/subscribe?u=c1a44deddae520e917cdd5f4e&id=2072e7ee49";

export type StoreMode = "open" | "closed" | "scheduled";

/**
 * Parse the runtime `STORE_MODE` override. Only exact lowercase `"open"` and
 * `"closed"` (ignoring surrounding whitespace) force the state; anything else
 * falls back to `"scheduled"` so a typo cannot accidentally leave the shop open.
 */
export function parseStoreMode(raw: unknown): StoreMode {
  if (typeof raw !== "string") {
    return "scheduled";
  }

  const normalized = raw.trim();
  if (normalized === "open" || normalized === "closed") {
    return normalized;
  }

  return "scheduled";
}

export function isStoreOpenAt(
  now: Date,
  mode: StoreMode,
  closesAt: Date = STORE_CLOSES_AT,
): boolean {
  if (mode === "open") {
    return true;
  }

  if (mode === "closed") {
    return false;
  }

  return now.getTime() < closesAt.getTime();
}
