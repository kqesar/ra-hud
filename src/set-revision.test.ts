import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { LOCAL_ACHIEVEMENT_ID_FLOOR, officialIds, setDrift } from "./set-revision.ts";

test("the logic's official ids leave out unofficial and injected achievements", () => {
  const ids = officialIds([
    { ID: 1, Flags: 3 },
    { ID: 2, Flags: 5 },
    { ID: LOCAL_ACHIEVEMENT_ID_FLOOR + 1, Flags: 3 },
    { ID: 4, Flags: 3 },
    { ID: 5, Flags: null },
  ]);
  deepStrictEqual([...ids].sort(), [1, 4]);
});

test("a web set matching the logic is no drift", () => {
  strictEqual(setDrift([4, 1], new Set([1, 4])), null);
});

test("a revision names what was added and what was removed", () => {
  // 3 promoted from unofficial, 4 demoted.
  deepStrictEqual(setDrift([1, 3, 2], new Set([1, 2, 4])), { added: [3], removed: [4] });
});

test("an empty web set says nothing about the logic", () => {
  strictEqual(setDrift([], new Set([1, 2])), null);
});
