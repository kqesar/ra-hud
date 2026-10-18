import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AchievementOfTheWeek } from "./ra-api.ts";
import { readCachedWeekly, toHudWeekly, weeklyDueAt, writeCachedWeekly } from "./weekly.ts";

/** The shape observed on 2026-10-18, made up and trimmed to what is read. */
function payload(users: string[]): AchievementOfTheWeek {
  return {
    Achievement: { ID: 611974, Title: "Melted Away", Description: "Blow up the giant marshmallow.", Points: 2, BadgeName: "702047" },
    Game: { ID: 9967, Title: "Vault Quest DS" },
    Console: { Title: "Nintendo DS" },
    StartAt: "2026-10-12T00:00:00.000000Z",
    Unlocks: users.map((User) => ({ User })),
  };
}

test("the payload is reduced to what the panel shows", () => {
  deepStrictEqual(toHudWeekly(payload(["someone"]), "player"), {
    achievementId: 611974,
    title: "Melted Away",
    description: "Blow up the giant marshmallow.",
    points: 2,
    badgeUrl: "https://media.retroachievements.org/Badge/702047.png",
    url: "https://retroachievements.org/achievement/611974",
    gameId: 9967,
    gameTitle: "Vault Quest DS",
    console: "Nintendo DS",
    startAt: "2026-10-12T00:00:00.000Z",
    earned: false,
  });
});

test("being in the unlock list means earned, whatever the case of the name", () => {
  strictEqual(toHudWeekly(payload(["Someone", "PLAYER"]), "player").earned, true);
});

test("missing from a full list of 500 proves nothing", () => {
  const full = Array.from({ length: 500 }, (_, i) => `user${i}`);
  strictEqual(toHudWeekly(payload(full), "player").earned, null);
});

test("refetched after a day, or as soon as the week is over", () => {
  strictEqual(weeklyDueAt(null), 0, "nothing cached: now");
  const weekly = toHudWeekly(payload([]), "player");
  const monday = Date.parse("2026-10-12T00:00:00Z");
  strictEqual(weeklyDueAt({ fetchedAt: monday + 3600_000, weekly }), monday + 3600_000 + 86_400_000);
  // Fetched late on Sunday: the new week starts before the day is up.
  const sunday = monday + 6 * 86_400_000 + 20 * 3600_000;
  strictEqual(weeklyDueAt({ fetchedAt: sunday, weekly }), monday + 7 * 86_400_000);
});

test("the cache keeps the projection and gives it back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ra-hud-weekly-"));
  strictEqual(await readCachedWeekly(dir), null);
  const weekly = toHudWeekly(payload([]), "player");
  await writeCachedWeekly(dir, weekly, 1234);
  deepStrictEqual(await readCachedWeekly(dir), { fetchedAt: 1234, weekly });
});
