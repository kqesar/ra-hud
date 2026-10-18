import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";
import { journalTrouble, sessionReport, type ReportInput } from "./session-report.ts";

const START = Date.parse("2026-10-18T19:00:00Z");

function input(extra: Partial<ReportInput> = {}): ReportInput {
  return {
    session: {
      id: 54, startedAt: START, endedAt: START + 95 * 60_000, gameId: 355, game: "Legend of Zelda, The - A Link to the Past (USA)",
      title: "The Legend of Zelda: A Link to the Past", family: null, hardcore: true, lastPresence: "In Turtle Rock · 7 ❤️",
    },
    unlocks: [{ points: 10 }, { points: 5 }],
    attempts: [{ outcome: "submitted" }, { outcome: "canceled" }],
    suggestions: [{ unlockedAt: START + 60_000 }, { unlockedAt: null }],
    journal: [],
    now: START + 200 * 60_000,
    ...extra,
  };
}

const warn = (event: string, msg: string) => `<4>{"t":"2026-10-18T19:10:00.000Z","level":"warn","event":"${event}","msg":"${msg}"}`;

test("a sitting of a known game, its unlocks, attempts and suggestions", () => {
  const lines = sessionReport(input());
  deepStrictEqual(lines.slice(2), [
    "  ended at: In Turtle Rock · 7 ❤️",
    "  unlocks: 2 (15 pts)",
    "  leaderboard attempts: 2, 1 submitted",
    '  "à faire maintenant": shown 2, followed by the unlock 1',
    "  journal: no warning, no error",
  ]);
  deepStrictEqual(lines[0], "#54 The Legend of Zelda: A Link to the Past");
  deepStrictEqual(lines[1]!.endsWith(", 1 h 35, hardcore"), true, String(lines[1]));
});

test("an open sitting runs to now; unknown content is named by its family", () => {
  const session = { ...input().session, endedAt: null, gameId: null, title: null, family: "alttpr", lastPresence: null };
  const lines = sessionReport(input({ session, unlocks: [], attempts: [], suggestions: [] }));
  deepStrictEqual(lines[0], "#54 alttpr (unknown to RetroAchievements)");
  deepStrictEqual(lines[1]!.endsWith(", 3 h 20 so far (still open), hardcore"), true, String(lines[1]));
  deepStrictEqual(lines.slice(2), ["  unlocks: 0", '  "à faire maintenant": never shown', "  journal: no warning, no error"]);
});

test("the journal's trouble, by event, most frequent first, with 429s and watchdog restarts counted", () => {
  const journal = [
    warn("ra.failed", "sentinel poll failed (1): HTTP 500"),
    warn("ra.throttled", "RetroAchievements answered 429 to API_GetUserProgress"),
    warn("ra.failed", "sentinel poll failed (2): HTTP 500"),
    '<6>{"t":"2026-10-18T19:11:00.000Z","level":"info","event":"state","msg":"state: …"}',
    "ra-hud.service: Watchdog timeout (limit 1min)!",
  ];
  deepStrictEqual(journalTrouble(journal).map((t) => [t.event, t.count]), [["ra.failed", 2], ["ra.throttled", 1]]);
  deepStrictEqual(sessionReport(input({ journal })).slice(-3), [
    "  journal: 3 warning(s)/error(s), 1 × 429, 1 watchdog restart(s)",
    "    warn ra.failed ×2: sentinel poll failed (2): HTTP 500",
    "    warn ra.throttled ×1: RetroAchievements answered 429 to API_GetUserProgress",
  ]);
});
