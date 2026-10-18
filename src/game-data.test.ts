import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { GameData, PENDING_TTL_MS } from "./game-data.ts";
import type { HudGameAchievement, PendingUnlock } from "./state.ts";

function row(id: number, extra: Partial<HudGameAchievement> = {}): HudGameAchievement {
  return {
    id, title: `#${id}`, description: "", points: 5, trueRatio: 5, type: "", badgeUrl: null, url: "",
    unlocked: false, unlockedAt: null, hardcore: false, rarityPct: null, rarityHardcorePct: null,
    displayOrder: id, places: [], set: null, ...extra,
  };
}

function pending(id: number, at: string): PendingUnlock {
  return { id, title: `#${id}`, description: "", points: 5, badgeUrl: null, at, hardcore: true, set: null };
}

test("the whole list is the core's, then the subsets' once they belong to the same game", () => {
  const game = new GameData();
  game.achievements = [row(1)];
  game.achievementsGameId = 355;
  game.newLiveGame(355, [{ gameId: 38565, title: "Low%" }], 0);
  game.subsets.fetched(38565, [row(9)], 0);
  deepStrictEqual(game.all().map((a) => a.id), [1, 9]);

  game.achievementsGameId = 1; // another game's list arrived first
  deepStrictEqual(game.all().map((a) => a.id), [1]);
});

test("a pending unlock goes when the server confirms it, or when it is too old to be true", () => {
  const game = new GameData();
  const now = Date.parse("2026-10-18T12:00:00Z");
  game.achievements = [row(1, { unlocked: true }), row(2), row(3)];
  game.pending = [pending(1, "2026-10-18 11:59:00"), pending(2, "2026-10-18 11:59:00"), pending(3, "2026-10-18 11:40:00")];
  deepStrictEqual(game.reconcilePending(now), [3], "only the expired one is reported");
  deepStrictEqual(game.pending.map((p) => p.id), [2]);
  strictEqual(PENDING_TTL_MS, 10 * 60_000);
});

test("each moment forgets its own part, and only that", () => {
  const game = new GameData();
  game.achievements = [row(1)];
  game.counters = { NumPossibleAchievements: 1, PossibleScore: 5, NumAchieved: 0, ScoreAchieved: 0, NumAchievedHardcore: 0, ScoreAchievedHardcore: 0 };
  game.pending = [pending(1, "2026-10-18 11:59:00")];
  game.newContent();
  strictEqual(game.counters, null);
  deepStrictEqual(game.pending, []);
  strictEqual(game.achievements.length, 1, "the list is keyed by game id and kept");

  game.newLiveGame(355, [{ gameId: 38565, title: "Low%" }], 0);
  game.subsetCounters.set(38565, game.counters as never);
  game.endSession(1000);
  strictEqual(game.subsets.parent(), null);
});
