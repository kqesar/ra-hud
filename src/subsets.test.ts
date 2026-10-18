import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type { HudGameAchievement } from "./state.ts";
import {
  SUBSET_BACKSTOP_MS,
  SUBSET_FIRST_DELAY_MS,
  SUBSET_RETRY_MS,
  SUBSET_SPACING_MS,
  Subsets,
} from "./subsets.ts";

/** A Link to the Past (355) with its Low% bonus set (38565) and a made-up second one. */
const SETS = [
  { gameId: 38565, title: "Low%" },
  { gameId: 40000, title: "Bonus" },
];

function row(id: number, extra: Partial<HudGameAchievement> = {}): HudGameAchievement {
  return {
    id, title: `#${id}`, description: "", points: 5, trueRatio: 5, type: "", badgeUrl: null, url: "",
    unlocked: false, unlockedAt: null, hardcore: false, rarityPct: null, rarityHardcorePct: null,
    displayOrder: 0, places: [], set: null, ...extra,
  };
}

test("the first fetches wait past the game-load burst, then go one at a time", () => {
  const s = new Subsets();
  s.reset(355, SETS, 0);
  strictEqual(s.due(SUBSET_FIRST_DELAY_MS - 1), null);
  strictEqual(s.due(SUBSET_FIRST_DELAY_MS), 38565);
  s.fetched(38565, [row(1)], SUBSET_FIRST_DELAY_MS);
  strictEqual(s.due(SUBSET_FIRST_DELAY_MS + 1), null, "spaced from the previous one");
  strictEqual(s.due(SUBSET_FIRST_DELAY_MS + SUBSET_SPACING_MS), 40000);
});

test("a fetched list is refetched on the backstop, or sooner when something points at it", () => {
  const s = new Subsets();
  s.reset(355, SETS.slice(0, 1), 0);
  s.fetched(38565, [row(1)], 10_000);
  strictEqual(s.due(10_000 + SUBSET_BACKSTOP_MS - 1), null);
  strictEqual(s.due(10_000 + SUBSET_BACKSTOP_MS), 38565);

  s.fetched(38565, [row(1)], 20_000);
  s.want(38565, 30_000); // its counter moved, or the log announced one of its unlocks
  strictEqual(s.due(30_000), 38565);
});

test("a failure retries after a minute, a 429 after the throttle floor", () => {
  const s = new Subsets();
  s.reset(355, SETS.slice(0, 1), 0);
  s.failed(38565, 0, 10_000);
  strictEqual(s.due(10_000 + SUBSET_RETRY_MS - 1), null);
  strictEqual(s.due(10_000 + SUBSET_RETRY_MS), 38565);
  s.failed(38565, 300_000, 100_000);
  strictEqual(s.due(100_000 + SUBSET_RETRY_MS), null);
  strictEqual(s.due(400_000), 38565);
});

test("subset rows are labelled and ordered after the core, by id when RA leaves orders at 0", () => {
  const s = new Subsets();
  s.reset(355, SETS, 0);
  s.fetched(40000, [row(9)], 0);
  s.fetched(38565, [row(611487), row(611485), row(611486)], 0);
  const rows = s.achievements();
  deepStrictEqual(rows.map((a) => [a.id, a.set]), [
    [611485, "Low%"], [611486, "Low%"], [611487, "Low%"], [9, "Bonus"],
  ], "RA's set order, whatever order the lists arrived in");
  strictEqual(rows[0]!.displayOrder > 1_000, true, "after any core row");
  strictEqual(rows[3]!.displayOrder > rows[2]!.displayOrder, true);
  strictEqual(s.subsetOf(611486), 38565);
  strictEqual(s.subsetOf(12), null);
});

test("the summary counts earned in the mode played, for lists in hand only", () => {
  const s = new Subsets();
  s.reset(355, SETS, 0);
  s.fetched(38565, [row(1, { unlocked: true, hardcore: true }), row(2, { unlocked: true }), row(3)], 0);
  const merged = s.achievements();
  deepStrictEqual(s.summary(merged, true), [
    { gameId: 38565, title: "Low%", earned: 1, total: 3, url: "https://retroachievements.org/game/38565" },
  ]);
  strictEqual(s.summary(merged, false)[0]!.earned, 2);
});

test("a new game load forgets the previous lists", () => {
  const s = new Subsets();
  s.reset(355, SETS, 0);
  s.fetched(38565, [row(1)], 0);
  s.reset(863, [], 1_000);
  deepStrictEqual(s.achievements(), []);
  deepStrictEqual(s.ids(), []);
  strictEqual(s.subsetOf(1), null);
  strictEqual(s.due(1_000_000), null);
  strictEqual(s.parent(), 863);
});
