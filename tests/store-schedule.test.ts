import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isStoreOpenAt,
  parseStoreMode,
  STORE_CLOSES_AT,
} from "../src/lib/store-schedule.ts";

test("STORE_CLOSES_AT is midnight Mountain Standard Time on December 14, 2026", () => {
  assert.equal(STORE_CLOSES_AT.toISOString(), "2026-12-14T07:00:00.000Z");
});

test("scheduled mode is open through 11:59:59.999 PM MST on Dec 13 and closed at midnight Dec 14", () => {
  assert.equal(
    isStoreOpenAt(new Date("2026-12-14T06:59:59.999Z"), "scheduled"),
    true,
  );
  assert.equal(
    isStoreOpenAt(new Date("2026-12-14T07:00:00.000Z"), "scheduled"),
    false,
  );
  assert.equal(
    isStoreOpenAt(new Date("2026-12-20T18:00:00.000Z"), "scheduled"),
    false,
  );
});

test("open and closed overrides take precedence over the schedule in both directions", () => {
  const beforeCutoff = new Date("2026-12-12T12:00:00.000Z");
  const afterCutoff = new Date("2026-12-25T12:00:00.000Z");

  assert.equal(isStoreOpenAt(beforeCutoff, "closed"), false);
  assert.equal(isStoreOpenAt(afterCutoff, "open"), true);
});

test("parseStoreMode accepts exact open/closed values and falls back to scheduled for anything else", () => {
  assert.equal(parseStoreMode("open"), "open");
  assert.equal(parseStoreMode(" closed "), "closed");
  assert.equal(parseStoreMode("scheduled"), "scheduled");
  assert.equal(parseStoreMode(""), "scheduled");
  assert.equal(parseStoreMode("   "), "scheduled");
  assert.equal(parseStoreMode("OPEN"), "scheduled");
  assert.equal(parseStoreMode("Closed"), "scheduled");
  assert.equal(parseStoreMode("true"), "scheduled");
  assert.equal(parseStoreMode(undefined), "scheduled");
  assert.equal(parseStoreMode(null), "scheduled");
  assert.equal(parseStoreMode(1), "scheduled");
});
