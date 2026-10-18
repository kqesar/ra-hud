import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  earnedInMode, effectiveSetFilter, groupForDashboard, inSet, placeOrder, placeTally, rarityOf, sortAchievements,
  awardLabel, awardRank, nextStep, stepNote, weeklyEarned, weeklyRow,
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

/** A radar row: what HudState.here.achievements carries. */
function hereRow(id, extra = {}) {
  return { id, title: `#${id}`, description: "", badgeUrl: null, url: "", type: "", points: 5, rarityPct: 10, local: false, imminent: [], ...extra };
}

function stepInput(rows, extra = {}) {
  return {
    here: { place: "In the Cellar", remaining: rows.length, achievements: rows },
    achievements: rows.map((r, i) => ach(r.id, i + 1)),
    pinnedIds: [], weeklyId: null, hardcore: true,
    memoryAvailable: true, distrusted: false, syncing: false, ended: false,
    ...extra,
  };
}

test("the step is only ever a radar row one named condition away", () => {
  const rows = [hereRow(1, { local: true }), hereRow(2, { imminent: ["Bombes ↑"] })];
  const step = nextStep(stepInput(rows));
  strictEqual(step.id, 2, "the local row is not within reach; the imminent one is");
  deepStrictEqual(step.missing, ["Bombes ↑"]);
  strictEqual(stepNote(step), "à une condition : Bombes ↑");
});

test("urgency decides: pinned, then missable, then the week's, then here, then the set's order", () => {
  const imminent = ["X ↑"];
  const rows = [
    hereRow(1, { imminent }),
    hereRow(2, { imminent, local: true }),
    hereRow(3, { imminent }),
    hereRow(4, { imminent, type: "missable" }),
    hereRow(5, { imminent }),
  ];
  strictEqual(nextStep(stepInput(rows, { pinnedIds: [5] })).reason, "ton objectif");
  strictEqual(nextStep(stepInput(rows, { pinnedIds: [5] })).id, 5);
  strictEqual(nextStep(stepInput(rows)).id, 4, "missable");
  strictEqual(nextStep(stepInput(rows.filter(r => r.id !== 4), { weeklyId: 3 })).id, 3, "the week's");
  strictEqual(nextStep(stepInput(rows.filter(r => r.id !== 4))).id, 2, "here");
  strictEqual(nextStep(stepInput([hereRow(9, { imminent }), hereRow(7, { imminent })])).id, 9, "the set's order, not the id");
});

test("never an achievement already earned in the mode played", () => {
  const rows = [hereRow(1, { imminent: ["X ↑"] })];
  const input = stepInput(rows);
  input.achievements = [ach(1, 1, { unlocked: true, hardcore: true })];
  strictEqual(nextStep(input), null);
  input.achievements = [ach(1, 1, { unlocked: true, hardcore: false })];
  strictEqual(nextStep(input).id, 1, "a softcore unlock does not count in a hardcore session");
});

test("silent whenever the radar's word is in doubt", () => {
  const rows = [hereRow(1, { imminent: ["X ↑"] })];
  for (const [what, extra] of [
    ["memory unreadable", { memoryAvailable: false }],
    ["local evaluator distrusted", { distrusted: true }],
    ["RA still on another game", { syncing: true }],
    ["the sitting over", { ended: true }],
    ["no radar", { here: null }],
  ]) {
    strictEqual(nextStep(stepInput(rows, extra)), null, what);
  }
  strictEqual(nextStep(stepInput([hereRow(1, { local: true })])), null, "nothing within reach");
});

test("two missing conditions are both named", () => {
  strictEqual(stepNote({ missing: ["A ↑", "B = 3"] }), "à 2 conditions : A ↑ · B = 3");
  strictEqual(stepNote(null), "");
});
