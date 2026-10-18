import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { remainingToMaster, shareAtLeast } from "./placement.ts";

test("your share counts everyone with at least as many as you", () => {
  // 100 players: 60 with 1, 30 with 5, 10 with 10 (mastered).
  const distribution = new Map([[1, 60], [5, 30], [10, 10]]);
  deepStrictEqual(shareAtLeast(distribution, 5), { atLeast: 5, pct: 40 });
  deepStrictEqual(shareAtLeast(distribution, 10), { atLeast: 10, pct: 10 });
  deepStrictEqual(shareAtLeast(distribution, 6), { atLeast: 6, pct: 10 });
});

test("no unlock of your own, or no distribution, claims nothing", () => {
  strictEqual(shareAtLeast(new Map([[1, 5]]), 0), null);
  strictEqual(shareAtLeast(new Map(), 3), null);
});

test("time left is the median clock's end minus where you stand on it", () => {
  strictEqual(remainingToMaster(85_941, 47_000, 35), 38_941);
  strictEqual(remainingToMaster(85_941, 90_000, 35), null, "past the median: no figure, not a negative one");
  strictEqual(remainingToMaster(85_941, 47_000, 0), null, "mastered");
  strictEqual(remainingToMaster(null, 47_000, 35), null);
  strictEqual(remainingToMaster(85_941, null, 35), null);
});
