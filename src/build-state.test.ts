import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { buildState, hiddenState, suppressedState, type LiveView, type StateInputs } from "./build-state.ts";
import type { Config } from "./config.ts";
import { GameData } from "./game-data.ts";
import type { LiveReading } from "./live.ts";
import type { UserSummary } from "./ra-api.ts";
import { newSession } from "./session.ts";
import type { HudGameAchievement, PendingUnlock } from "./state.ts";

/**
 * The state assembly on its own, with every input written out. It used to read
 * a dozen module variables in main.ts and could not be called from a test; the
 * daemon's integration tests (src/e2e/) cover it from the outside, these from
 * the inside.
 */

const NOW = Date.parse("2026-10-18T12:00:00Z");
const CONTENT = "Vault Quest (World)";

const config = { username: "player", recentCount: 5, richPresenceFreshnessMs: 300_000 } as Config;

const summary: UserSummary = {
  User: "player", TotalPoints: 100, TotalTruePoints: 120, Rank: 5000, UserPic: "/UserPic/player.png",
  RichPresenceMsg: "In the cellar", RichPresenceMsgDate: "2026-10-18 11:59:00", TotalRanked: 100000,
  LastGameID: 900,
  LastGame: { ID: 900, Title: "Vault Quest", ConsoleID: 3, ConsoleName: "SNES/Super Famicom", ImageIcon: null, ImageBoxArt: null },
  Awarded: { "900": { NumPossibleAchievements: 3, PossibleScore: 20, NumAchieved: 1, ScoreAchieved: 5, NumAchievedHardcore: 1, ScoreAchievedHardcore: 5 } },
  RecentAchievements: {},
};

function row(id: number, extra: Partial<HudGameAchievement> = {}): HudGameAchievement {
  return {
    id, title: `#${id}`, description: "", points: 5, trueRatio: 5, type: "", badgeUrl: null, url: "",
    unlocked: false, unlockedAt: null, hardcore: false, rarityPct: null, rarityHardcorePct: null,
    displayOrder: id, places: [], set: null, ...extra,
  };
}

const EMPTY_READING: LiveReading = {
  richPresence: null, richPresenceAt: null, trackers: [], leaderboards: [], challenges: [], here: null,
  memory: { available: true, reason: null }, richPresenceFallback: null,
};

const live: LiveView = {
  placesFor: () => new Map(),
  reading: () => EMPTY_READING,
  boardsTable: () => [],
};

/** Vault Quest (900) loaded and identified, its list in hand: one of three earned. */
function inputs(overrides: Partial<StateInputs> = {}): StateInputs {
  const game = new GameData();
  game.achievements = [row(1, { unlocked: true, hardcore: true }), row(2), row(3)];
  game.achievementsGameId = 900;
  const session = newSession(`super_nes/${CONTENT}`, new Date(NOW - 60_000), 900);
  session.identifiedId = 900;
  return {
    config, now: NOW, status: { kind: "playing", system: "super_nes", game: CONTENT, paused: false },
    summary, session, identifiedId: 900, mode: { hardcore: true, source: "log" }, game, history: null, live,
    consoles: [], weekly: null, capture: null, logTap: true, apiFailing: false, previous: null, recap: null, requests: null,
    ...overrides,
  };
}

function pending(id: number, set: string | null): PendingUnlock {
  return { id, title: `#${id}`, description: "", points: 5, badgeUrl: null, at: "2026-10-18 11:59:30", hardcore: true, set };
}

test("before RA has said anything, the panel shows nothing of a game", () => {
  const state = buildState(inputs({ summary: null }));
  strictEqual(state.game, null);
  strictEqual(state.retroarchRunning, true);
  strictEqual(state.contentLoaded, false);
});

test("the list, the mode and its source come through", () => {
  const state = buildState(inputs());
  strictEqual(state.game?.id, 900);
  deepStrictEqual(state.achievements.map((a) => a.id), [1, 2, 3]);
  strictEqual(state.hardcore, true);
  strictEqual(state.hardcoreSource, "log");
  strictEqual(state.contentLoaded, true);
});

test("a pending core unlock counts at once; a pending subset unlock is listed but leaves progress", () => {
  const i = inputs();
  i.game.pending = [pending(2, null)];
  const core = buildState(i);
  strictEqual(core.achievements.find((a) => a.id === 2)?.unlocked, true);
  strictEqual(core.progress?.earned, (buildState(inputs()).progress?.earned ?? 0) + 1);

  const j = inputs();
  j.game.achievements = [...j.game.achievements];
  j.game.newLiveGame(900, [{ gameId: 901, title: "No Weapons" }], 0);
  j.game.subsets.fetched(901, [row(9)], 0);
  j.game.pending = [pending(9, "No Weapons")];
  const subset = buildState(j);
  strictEqual(subset.achievements.find((a) => a.id === 9)?.unlocked, true);
  strictEqual(subset.progress?.earned, buildState(inputs()).progress?.earned);
  deepStrictEqual(subset.subsets.map((s) => [s.title, s.earned, s.total]), [["No Weapons", 1, 1]]);
});

test("another game's list is never attached to the game on screen", () => {
  const i = inputs();
  i.game.achievementsGameId = 1;
  deepStrictEqual(buildState(i).achievements, []);
});

test("a failing API marks the state stale rather than blanking it", () => {
  const state = buildState(inputs({ apiFailing: true }));
  strictEqual(state.stale, true);
  strictEqual(state.game?.id, 900);
});

test("the hidden state keeps the profile, drops what RAM said, and carries the recap", () => {
  const previous = buildState(inputs());
  const recap = { game: "Vault Quest", elapsedMs: 3_600_000, points: 5, unlocks: [], boards: [], until: "2026-10-18T12:00:20.000Z" };
  const hidden = hiddenState(inputs({ previous, recap }), true);
  strictEqual(hidden.contentLoaded, false);
  strictEqual(hidden.profile.user, "player");
  deepStrictEqual(hidden.trackers, []);
  strictEqual(hidden.here, null);
  deepStrictEqual(hidden.recap, recap);
});

test("a ROM RA does not know is hidden with its reason, and no game", () => {
  const i = inputs({ previous: buildState(inputs()) });
  const state = suppressedState(i, { kind: "playing", system: "super_nes", game: "seed", paused: false }, "unrecognized");
  strictEqual(state.suppressed, "unrecognized");
  strictEqual(state.contentLoaded, true);
  strictEqual(state.game, null);
  deepStrictEqual(state.achievements, []);
  strictEqual(state.session?.game, "seed");
});
