import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { toHudMissables } from "./missables.ts";
import type { GameProgression } from "./ra-api.ts";
import type { HudGameAchievement } from "./state.ts";

/**
 * The radar makes a claim about a run in progress, so every case here is about
 * *refusing to overclaim*: no position, a thin sample, or a median RA does not
 * have must all end in silence rather than a warning the player cannot check.
 */

function achievement(
  id: number,
  type: string,
  unlocked: boolean,
): HudGameAchievement {
  return {
    id,
    title: `Achievement ${id}`,
    description: "",
    points: 5,
    trueRatio: 5,
    type,
    badgeUrl: null,
    url: `https://retroachievements.org/achievement/${id}`,
    unlocked,
    unlockedAt: unlocked ? "2026-08-19 12:00:00" : null,
    hardcore: unlocked,
    rarityPct: null,
    rarityHardcorePct: null,
    displayOrder: id,
    places: [],
    set: null,
  };
}

/** `medians` maps achievement id -> [seconds, sample size] for hardcore. */
function progression(medians: Record<number, [number, number]>): GameProgression {
  return {
    ID: 355,
    Title: "Test Set",
    NumAchievements: Object.keys(medians).length,
    NumDistinctPlayers: 46_416,
    MedianTimeToBeat: 50_117,
    MedianTimeToBeatHardcore: 46_717,
    MedianTimeToMaster: 85_918,
    Achievements: Object.entries(medians).map(([id, [seconds, sample]]) => ({
      ID: Number(id),
      Title: `Achievement ${id}`,
      Description: "",
      Points: 5,
      Type: null,
      BadgeName: null,
      TimesUsedInUnlockMedian: sample,
      TimesUsedInHardcoreUnlockMedian: sample,
      MedianTimeToUnlock: seconds,
      MedianTimeToUnlockHardcore: seconds,
    })),
  };
}

test("a missable most players had earlier than your position is flagged", () => {
  const achievements = [
    achievement(1, "progression", true),
    achievement(2, "progression", true),
    achievement(3, "missable", false),
  ];
  // Position is p90 of {600, 7200} = 7200. The missable's median sits well below.
  const result = toHudMissables(
    achievements,
    progression({ 1: [600, 40], 2: [7200, 40], 3: [1800, 40] }),
    true,
  );

  deepStrictEqual(result.behind.map((m) => m.id), [3]);
  strictEqual(result.remaining, 1);
  strictEqual(result.positionSeconds, 7200);
});

test("a missable players reach later than your position is left alone", () => {
  const achievements = [achievement(1, "progression", true), achievement(2, "missable", false)];
  const result = toHudMissables(
    achievements,
    progression({ 1: [600, 40], 2: [7200, 40] }),
    true,
  );

  deepStrictEqual(result.behind, []);
  strictEqual(result.remaining, 1);
});

test("a median resting on too few players is never turned into a warning", () => {
  const achievements = [achievement(1, "progression", true), achievement(2, "missable", false)];
  // Below the position, so it would be flagged -- but 3 samples is not evidence.
  const result = toHudMissables(
    achievements,
    progression({ 1: [7200, 40], 2: [1800, 3] }),
    true,
  );

  deepStrictEqual(result.behind, []);
  // Still counted as outstanding: unjudged is not the same as absent.
  strictEqual(result.remaining, 1);
});

test("with nothing earned there is no position, so nothing is behind it", () => {
  const achievements = [achievement(1, "missable", false), achievement(2, "missable", false)];
  const result = toHudMissables(
    achievements,
    progression({ 1: [600, 40], 2: [1800, 40] }),
    true,
  );

  deepStrictEqual(result.behind, []);
  strictEqual(result.positionSeconds, null);
  strictEqual(result.remaining, 2);
});

test("an already-earned missable is never flagged", () => {
  const achievements = [achievement(1, "progression", true), achievement(2, "missable", true)];
  const result = toHudMissables(
    achievements,
    progression({ 1: [7200, 40], 2: [600, 40] }),
    true,
  );

  deepStrictEqual(result.behind, []);
  strictEqual(result.remaining, 0);
});

test("softcore reads the softcore medians, not the hardcore ones", () => {
  const achievements = [achievement(1, "progression", true), achievement(2, "missable", false)];
  const set = progression({ 1: [7200, 40], 2: [1800, 40] });
  // Diverge the two populations: softcore reaches this one much later.
  set.Achievements![1]!.MedianTimeToUnlock = 99_000;

  strictEqual(toHudMissables(achievements, set, true).behind.length, 1);
  strictEqual(toHudMissables(achievements, set, false).behind.length, 0);
});

test("a set RA has no progression data for produces no claim at all", () => {
  const achievements = [achievement(1, "progression", true), achievement(2, "missable", false)];

  deepStrictEqual(toHudMissables(achievements, null, true).behind, []);
  strictEqual(toHudMissables(achievements, null, true).positionSeconds, null);
});

test("a mode with no unlocks at all has medians of zero, which is not a time", () => {
  const achievements = [achievement(1, "progression", true), achievement(2, "missable", false)];
  const result = toHudMissables(
    achievements,
    progression({ 1: [0, 40], 2: [0, 40] }),
    true,
  );

  // No usable median anywhere means no position, hence no warning.
  strictEqual(result.positionSeconds, null);
  deepStrictEqual(result.behind, []);
});

test("the furthest behind is listed first", () => {
  const achievements = [
    achievement(1, "progression", true),
    achievement(2, "missable", false),
    achievement(3, "missable", false),
  ];
  const result = toHudMissables(
    achievements,
    progression({ 1: [20_000, 40], 2: [5_000, 40], 3: [1_000, 40] }),
    true,
  );

  deepStrictEqual(result.behind.map((m) => m.id), [3, 2]);
});

/** A probable loss is half an answer without the room it happened in. */
test("a flagged missable says where it is won", () => {
  const achievements = [
    achievement(1, "progression", true),
    achievement(2, "progression", true),
    { ...achievement(3, "missable", false), places: ["In Thieves' Town"] },
  ];
  const result = toHudMissables(
    achievements,
    progression({ 1: [600, 40], 2: [7200, 40], 3: [1800, 40] }),
    true,
  );
  deepStrictEqual(result.behind[0]?.places, ["In Thieves' Town"]);
});
