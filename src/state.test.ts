import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  applyPendingUnlocks,
  pendingUnlockFrom,
  raTimestamp,
  type HudAchievement,
  type HudGameAchievement,
  type HudState,
} from "./state.ts";

function achievement(
  id: number,
  overrides: Partial<HudGameAchievement> = {},
): HudGameAchievement {
  return {
    id,
    title: `Achievement ${id}`,
    description: "",
    points: 10,
    trueRatio: 20,
    type: "",
    badgeUrl: null,
    url: `https://retroachievements.org/achievement/${id}`,
    unlocked: false,
    unlockedAt: null,
    hardcore: false,
    rarityPct: 50,
    rarityHardcorePct: 25,
    displayOrder: id,
    ...overrides,
  };
}

const progress: NonNullable<HudState["progress"]> = {
  earned: 4,
  total: 20,
  points: 40,
  possiblePoints: 200,
  earnedHardcore: 4,
  pointsHardcore: 40,
};

const at = new Date("2026-08-19T10:30:00.000Z");

test("RA's timestamp shape is reproduced, so string sorting stays valid", () => {
  strictEqual(raTimestamp(at), "2026-08-19 10:30:00");
});

test("a pending unlock marks the achievement and moves the counters", () => {
  const list = [achievement(1), achievement(2)];
  const pending = [pendingUnlockFrom(list[1]!, true, at)];

  const merged = applyPendingUnlocks(list, [], progress, pending, 5);

  strictEqual(merged.achievements[1]!.unlocked, true);
  strictEqual(merged.achievements[1]!.unlockedAt, "2026-08-19 10:30:00");
  strictEqual(merged.achievements[1]!.hardcore, true);
  // Untouched neighbour.
  strictEqual(merged.achievements[0]!.unlocked, false);

  strictEqual(merged.progress!.earned, 5);
  strictEqual(merged.progress!.points, 50);
  strictEqual(merged.progress!.earnedHardcore, 5);
  strictEqual(merged.progress!.pointsHardcore, 50);
});

test("a softcore unlock leaves the hardcore counters alone", () => {
  const list = [achievement(1)];
  const pending = [pendingUnlockFrom(list[0]!, false, at)];

  const merged = applyPendingUnlocks(list, [], progress, pending, 5);

  strictEqual(merged.progress!.earned, 5);
  strictEqual(merged.progress!.earnedHardcore, 4);
  strictEqual(merged.progress!.pointsHardcore, 40);
});

test("once the server confirms, nothing is counted twice", () => {
  const pending = [pendingUnlockFrom(achievement(1), true, at)];
  // Same achievement, now unlocked in the server payload.
  const confirmed = [
    achievement(1, { unlocked: true, unlockedAt: "2026-08-19 10:30:02", hardcore: true }),
  ];

  const merged = applyPendingUnlocks(confirmed, [], progress, pending, 5);

  deepStrictEqual(merged.progress, progress);
  // The server's own timestamp survives, not the locally invented one.
  strictEqual(merged.achievements[0]!.unlockedAt, "2026-08-19 10:30:02");
  strictEqual(merged.recent.length, 0);
});

test("the pending unlock leads the recent list and displaces nothing else", () => {
  const list = [achievement(9, { title: "Fresh", points: 25 })];
  const older: HudAchievement[] = [
    {
      id: 3,
      title: "Older",
      description: "",
      points: 5,
      badgeUrl: null,
      unlockedAt: "2026-08-19 09:00:00",
      hardcore: false,
    },
  ];

  const merged = applyPendingUnlocks(list, older, progress, [
    pendingUnlockFrom(list[0]!, false, at),
  ], 5);

  strictEqual(merged.recent.length, 2);
  strictEqual(merged.recent[0]!.title, "Fresh");
  strictEqual(merged.recent[0]!.points, 25);
  strictEqual(merged.recent[1]!.title, "Older");
});

test("the recent list is trimmed to the configured size", () => {
  const list = [achievement(1), achievement(2), achievement(3)];
  const pending = list.map((a) => pendingUnlockFrom(a, false, at));

  const merged = applyPendingUnlocks(list, [], progress, pending, 2);

  strictEqual(merged.recent.length, 2);
});

test("an already-listed unlock is not duplicated in recent", () => {
  const list = [achievement(7)];
  const alsoInRecent: HudAchievement[] = [
    {
      id: 7,
      title: "Achievement 7",
      description: "",
      points: 10,
      badgeUrl: null,
      unlockedAt: "2026-08-19 10:30:01",
      hardcore: false,
    },
  ];

  const merged = applyPendingUnlocks(list, alsoInRecent, progress, [
    pendingUnlockFrom(list[0]!, false, at),
  ], 5);

  strictEqual(merged.recent.length, 1);
});

test("no progress record means no invented totals", () => {
  const list = [achievement(1)];
  const merged = applyPendingUnlocks(list, [], null, [
    pendingUnlockFrom(list[0]!, false, at),
  ], 5);

  strictEqual(merged.progress, null);
  // The achievement itself is still marked: only the counters need a baseline.
  strictEqual(merged.achievements[0]!.unlocked, true);
});

test("nothing pending is a pass-through, identical references included", () => {
  const list = [achievement(1)];
  const merged = applyPendingUnlocks(list, [], progress, [], 5);

  strictEqual(merged.achievements, list);
  strictEqual(merged.progress, progress);
});
