import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { NO_LEADERBOARD_STATS } from "./history.ts";
import { assembleRecap, RECAP_HOLD_MS, type RecapInput } from "./recap.ts";
import type { HudGameAchievement } from "./state.ts";

const ROW = {
  id: 2192, title: "Bested Blind", description: "", points: 10, trueRatio: 0, type: "",
  badgeUrl: "file:///badges/2192.png", url: "", unlocked: true, unlockedAt: null, hardcore: true,
  rarityPct: null, rarityHardcorePct: null, displayOrder: 0, places: [], set: null,
} satisfies HudGameAchievement;

function input(overrides: Partial<RecapInput> = {}): RecapInput {
  return {
    game: "The Legend of Zelda: A Link to the Past",
    startedAt: 0,
    endedAt: 45 * 60_000,
    unlocks: [],
    achievements: [ROW],
    boards: [],
    ...overrides,
  };
}

test("a sitting is summed up: time, unlocks with their pictures, points", () => {
  const recap = assembleRecap(input({
    unlocks: [
      { achievementId: 2192, points: 10, hardcore: true, at: 1, screenshot: "/shots/Zelda, The-cheevo-2192.png" },
      { achievementId: 9999, points: 5, hardcore: true, at: 2, screenshot: null },
    ],
  }));
  strictEqual(recap?.elapsedMs, 45 * 60_000);
  strictEqual(recap?.points, 15);
  deepStrictEqual(recap?.unlocks.map((u) => [u.title, u.capture]), [
    // A path with spaces and commas, as RetroArch names them, made a valid URL.
    ["Bested Blind", "file:///shots/Zelda,%20The-cheevo-2192.png"],
    // An id the list does not hold keeps its number rather than vanishing.
    ["#9999", null],
  ]);
  strictEqual(recap?.until, new Date(45 * 60_000 + RECAP_HOLD_MS).toISOString());
});

test("only attempted boards appear, with the session's best", () => {
  const recap = assembleRecap(input({
    boards: [
      { id: 1, title: "Moldorm", stats: { ...NO_LEADERBOARD_STATS, attempts: 4, bestMs: 41_000 } },
      { id: 2, title: "Never tried", stats: NO_LEADERBOARD_STATS },
    ],
  }));
  deepStrictEqual(recap?.boards, [{ id: 1, title: "Moldorm", attempts: 4, bestMs: 41_000 }]);
});

test("a game opened and closed again leaves nothing to recap", () => {
  strictEqual(assembleRecap(input({ endedAt: 20_000 })), null);
  // A long sitting with nothing earned still tells how long it was.
  strictEqual(assembleRecap(input())?.unlocks.length, 0);
});
