import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { awardOf } from "./award.ts";
import type { HudGameAchievement } from "./state.ts";

function row(id: number, type: string, unlocked: boolean, hardcore = unlocked): HudGameAchievement {
  return {
    id, title: `#${id}`, description: "", points: 5, trueRatio: 5, type, badgeUrl: null, url: "",
    unlocked, unlockedAt: null, hardcore, rarityPct: null, rarityHardcorePct: null, displayOrder: id, places: [], set: null,
  };
}

test("beaten: every progression earned and one win condition", () => {
  const set = [row(1, "progression", true), row(2, "progression", true), row(3, "win_condition", true), row(4, "win_condition", false), row(5, "", false)];
  strictEqual(awardOf(set, true), "beaten");
});

test("not beaten while a progression achievement is missing, or no win condition is earned", () => {
  strictEqual(awardOf([row(1, "progression", false), row(2, "win_condition", true)], true), null);
  strictEqual(awardOf([row(1, "progression", true), row(2, "win_condition", false)], true), null);
});

test("a set with progression achievements and no win condition is beaten on progression alone", () => {
  strictEqual(awardOf([row(1, "progression", true), row(2, "", false)], true), "beaten");
});

test("a set with neither type can only be mastered", () => {
  strictEqual(awardOf([row(1, "", true), row(2, "missable", false)], true), null);
  strictEqual(awardOf([row(1, "", true), row(2, "missable", true)], true), "mastered");
});

test("mastered is every core achievement, in the mode played", () => {
  const softOnly = [row(1, "progression", true, false), row(2, "win_condition", true, false)];
  strictEqual(awardOf(softOnly, false), "mastered", "completed, in softcore terms");
  strictEqual(awardOf(softOnly, true), null, "a softcore unlock does not count in a hardcore session");
});

test("an empty list is no award", () => {
  strictEqual(awardOf([], true), null);
});
