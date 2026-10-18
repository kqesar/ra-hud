import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  earnedInMode, effectiveSetFilter, groupForDashboard, inSet, placeOrder, placeTally, rarityOf, sortAchievements,
  awardLabel, awardRank, stepNote, stepReason, weeklyEarned, weeklyRow,
} from "./achievements.mjs";

/** A minimal achievement: only what this module reads. */
function ach(id, displayOrder, extra = {}) {
  return { id, displayOrder, places: [], unlocked: false, hardcore: false, points: 5, set: null, ...extra };
}

const ids = rows => rows.map(a => a.id);

test("earned means earned in the mode played", () => {
  const softOnly = ach(1, 1, { unlocked: true, hardcore: false });
  const hard = ach(2, 2, { unlocked: true, hardcore: true });
  strictEqual(earnedInMode(softOnly, false), true);
  strictEqual(earnedInMode(softOnly, true), false, "a softcore unlock does not count in hardcore");
  strictEqual(earnedInMode(hard, true), true);
  strictEqual(earnedInMode(ach(3, 3), false), false);
});

test("the rarity read is the one for the mode played", () => {
  const a = ach(1, 1, { rarityPct: 40, rarityHardcorePct: 12 });
  strictEqual(rarityOf(a, false), 40);
  strictEqual(rarityOf(a, true), 12);
  strictEqual(rarityOf(ach(2, 2), true), null);
  strictEqual(rarityOf(null, true), null);
});

test("places rank by the first achievement the set ties to them", () => {
  const set = [
    ach(1, 1, { places: ["Hyrule"] }),
    ach(2, 2, { places: ["Palais de l'Est"] }),
    ach(3, 3, { places: ["Hyrule", "Palais de l'Est"] }),
    ach(4, 4),
  ];
  deepStrictEqual(placeOrder(set), { "Hyrule": 1, "Palais de l'Est": 2 },
                  "only the first place files an achievement, and the unplaced rank nowhere");
});

test("the tally counts what the set ties to the place, earned in the mode played", () => {
  const set = [
    ach(1, 1, { places: ["Palais de l'Est"], unlocked: true, hardcore: true }),
    ach(2, 2, { places: ["Hyrule", "Palais de l'Est"], unlocked: true, hardcore: false }),
    ach(3, 3, { places: ["Palais de l'Est"] }),
  ];
  deepStrictEqual(placeTally(set, "Palais de l'Est", true), { earned: 1, total: 3 });
  deepStrictEqual(placeTally(set, "Palais de l'Est", false), { earned: 2, total: 3 });
  strictEqual(placeTally(set, "Tour d'Hera", true), null);
  strictEqual(placeTally(set, "", true), null);
});

test("the place sort follows play order and sinks the unplaced, both directions", () => {
  const set = [
    ach(1, 1, { places: ["Hyrule"] }),
    ach(2, 2),
    ach(3, 3, { places: ["Palais de l'Est"] }),
    ach(4, 4, { places: ["Hyrule"] }),
  ];
  deepStrictEqual(ids(sortAchievements(set, set, "place", true, false)), [1, 4, 3, 2]);
  deepStrictEqual(ids(sortAchievements(set, set, "place", false, false)), [3, 1, 4, 2]);
});

test("a place keeps its rank when a filter hides the achievement that opens it", () => {
  const set = [
    ach(1, 1, { places: ["Hyrule"], unlocked: true }),
    ach(2, 2, { places: ["Palais de l'Est"] }),
    ach(3, 9, { places: ["Hyrule"] }),
  ];
  const missing = set.filter(a => !a.unlocked);
  deepStrictEqual(ids(sortAchievements(missing, set, "place", true, false)), [3, 2]);
});

test("unknown rarity sinks to the bottom in both directions", () => {
  // The regression: (Infinity - x) * -1 floated them to the top of a
  // descending sort, against the rule the row and its comment state.
  const set = [
    ach(1, 1, { rarityPct: 30 }),
    ach(2, 2),
    ach(3, 3, { rarityPct: 5 }),
    ach(4, 4),
  ];
  deepStrictEqual(ids(sortAchievements(set, set, "rarity", true, false)), [3, 1, 2, 4]);
  deepStrictEqual(ids(sortAchievements(set, set, "rarity", false, false)), [1, 3, 2, 4]);
});

test("the rarity sort reads the mode played", () => {
  const set = [ach(1, 1, { rarityPct: 10, rarityHardcorePct: 50 }), ach(2, 2, { rarityPct: 20, rarityHardcorePct: 5 })];
  deepStrictEqual(ids(sortAchievements(set, set, "rarity", true, false)), [1, 2]);
  deepStrictEqual(ids(sortAchievements(set, set, "rarity", true, true)), [2, 1]);
});

test("points, date and RA's order sort as labelled, without touching the input", () => {
  const set = [
    ach(1, 2, { points: 10, unlockedAt: "2026-10-18T10:00:00Z" }),
    ach(2, 1, { points: 25 }),
    ach(3, 3, { points: 5, unlockedAt: "2026-10-17T10:00:00Z" }),
  ];
  const before = ids(set);
  deepStrictEqual(ids(sortAchievements(set, set, "points", false, false)), [2, 1, 3]);
  deepStrictEqual(ids(sortAchievements(set, set, "date", false, false)), [1, 3, 2]);
  deepStrictEqual(ids(sortAchievements(set, set, "order", true, false)), [2, 1, 3]);
  deepStrictEqual(ids(set), before, "the shared source array is left alone");
});

test("the dashboard groups what is missing by place, in play order, unplaced last", () => {
  const set = [
    ach(1, 1, { places: ["Hyrule"], unlocked: true, hardcore: true }),
    ach(2, 2),
    ach(3, 3, { places: ["Palais de l'Est"] }),
    ach(4, 5, { places: ["Hyrule"] }),
    ach(5, 4, { places: ["Hyrule"], unlocked: true, hardcore: false }),
  ];
  const groups = groupForDashboard(set, true);
  deepStrictEqual(groups.map(g => [g.place, ids(g.rows), g.total]), [
    ["Hyrule", [5, 4], 3],
    ["Palais de l'Est", [3], 1],
    ["", [2], 1],
  ]);
  deepStrictEqual(groupForDashboard(set, false).map(g => ids(g.rows)), [[4], [3], [2]],
                  "in softcore the softcore unlock is earned");
});

test("each subset follows the core's places as a group of its own", () => {
  const set = [
    ach(1, 1, { places: ["Hyrule"] }),
    ach(2, 2),
    ach(611485, 100_000, { set: "Low%" }),
    ach(611486, 100_001, { set: "Low%", places: ["Hyrule"], unlocked: true, hardcore: true }),
    ach(611487, 100_002, { set: "Low%" }),
    ach(9, 200_000, { set: "Bonus", unlocked: true, hardcore: true }),
  ];
  deepStrictEqual(groupForDashboard(set, true).map(g => [g.set, g.place, ids(g.rows), g.total]), [
    [null, "Hyrule", [1], 1],
    [null, "", [2], 1],
    ["Low%", "", [611485, 611487], 3],
  ], "a subset's place does not pull it into the core's groups; a finished subset drops out");
});

test("the set filter keeps everything, the core set, or one subset", () => {
  const core = ach(1, 1);
  const low = ach(611485, 100_000, { set: "Low%" });
  deepStrictEqual([core, low].filter(a => inSet(a, "")).map(a => a.id), [1, 611485]);
  deepStrictEqual([core, low].filter(a => inSet(a, "core")).map(a => a.id), [1]);
  deepStrictEqual([core, low].filter(a => inSet(a, "Low%")).map(a => a.id), [611485]);
});

test("a saved set filter applies only to a game that has that subset", () => {
  const subsets = [{ gameId: 38565, title: "Low%" }];
  strictEqual(effectiveSetFilter("Low%", subsets), "Low%");
  strictEqual(effectiveSetFilter("core", subsets), "core");
  strictEqual(effectiveSetFilter("Low%", [{ gameId: 1, title: "Bonus" }]), "", "another game's subset");
  strictEqual(effectiveSetFilter("core", []), "", "no subset: nothing to separate");
  strictEqual(effectiveSetFilter("", subsets), "");
});

test("the achievement of the week is found on the loaded game, subsets included", () => {
  const list = [ach(1, 1), ach(611485, 100_000, { set: "Low%" })];
  strictEqual(weeklyRow({ achievementId: 611485 }, list).id, 611485);
  strictEqual(weeklyRow({ achievementId: 42 }, list), null, "another game's");
  strictEqual(weeklyRow(null, list), null);
});

test("whether you have it: the row in the mode played, else RA's list", () => {
  const list = [ach(1, 1, { unlocked: true, hardcore: false })];
  strictEqual(weeklyEarned({ achievementId: 1, earned: null }, list, true), false, "softcore unlock, hardcore session");
  strictEqual(weeklyEarned({ achievementId: 1, earned: null }, list, false), true);
  strictEqual(weeklyEarned({ achievementId: 42, earned: null }, list, true), null, "another game, list full: unknown");
  strictEqual(weeklyEarned({ achievementId: 42, earned: true }, list, true), true);
});

test("the award is named in the mode played, and ranked for spotting a step up", () => {
  strictEqual(awardLabel("mastered", true), "MAÎTRISÉ");
  strictEqual(awardLabel("mastered", false), "COMPLÉTÉ");
  strictEqual(awardLabel("beaten", true), "TERMINÉ");
  strictEqual(awardLabel(null, true), "");
  strictEqual(awardRank(null) < awardRank("beaten") && awardRank("beaten") < awardRank("mastered"), true);
});

test("two missing conditions are both named", () => {
  strictEqual(stepNote({ missing: ["A ↑", "B = 3"] }), "à 2 conditions : A ↑ · B = 3");
  strictEqual(stepNote(null), "");
});

test("the step's reason, in words, from the daemon's code", () => {
  strictEqual(stepReason({ reason: "pinned" }), "ton objectif");
  strictEqual(stepReason({ reason: "local" }), "ici");
  strictEqual(stepReason({ reason: "order" }), "", "the set's order needs no heading of its own");
  strictEqual(stepReason({ reason: "something new" }), "");
  strictEqual(stepReason(null), "");
});
