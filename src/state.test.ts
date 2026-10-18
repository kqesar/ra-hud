import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { NO_MISSABLES } from "./missables.ts";
import {
  applyPendingUnlocks,
  liveFingerprint,
  pendingUnlockFrom,
  raTimestamp,
  slowFingerprint,
  SCHEMA_VERSION,
  withGameFromProgress,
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
    places: [],
    set: null,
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


// ---------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------

/**
 * The fingerprints are what keep the two state files from being rewritten on
 * every tick. That is not a micro-optimisation: the panel watches both files, so
 * a needless write to `state.json` rebuilds the achievement ListView and resets
 * its scroll position, which makes a live list look broken.
 *
 * Which half a change lands in is the other half of the contract -- rich
 * presence must never touch the slow file, an unlock must never be confined to
 * the fast one. These cases pin both directions on both files.
 */
function hudState(overrides: Partial<HudState> = {}): HudState {
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: "2026-08-19T12:00:00.000Z",
    retroarchRunning: true,
    contentLoaded: true,
    detection: "command-interface",
    session: {
      system: "super_nes",
      game: "Vault Quest",
      startedAt: "2026-08-19T11:00:00.000Z",
      stats: { unlocks: 0, points: 0, elapsedMs: 3_600_000 },
    },
    syncing: false,
    suppressed: null,
    stale: false,
    hardcore: true,
    hardcoreSource: "retroarch-config",
    profile: {
      user: "player", totalPoints: 270, rank: 1, rankTotal: 2, topPct: 50,
      avatarUrl: null, url: "https://retroachievements.org/user/player",
    },
    game: {
      id: 355, title: "Zelda", console: "SNES", boxArtUrl: null, iconUrl: null,
      richPresence: "In the crystal vault", richPresenceAt: "2026-08-19T11:59:00.000Z",
      richPresenceSource: "local", url: "https://retroachievements.org/game/355",
    },
    progress: { ...progress },
    recent: [],
    achievements: [],
    consoles: [],
    trackers: [],
    leaderboards: [],
    challenges: [],
    here: null,
    missables: NO_MISSABLES,
    memory: { available: true, reason: null },
    paused: false,
    richPresenceFallback: null,
    logTap: true,
    latestCapture: null,
    recap: null,
    onThisGame: null,
    boards: [],
    subsets: [],
    weekly: null,
    award: null,
    overview: null,
    requests: null,
    suggestions: null,
    next: null,
    ...overrides,
  };
}

test("a tick that changed nothing produces the same fingerprint", () => {
  // `updatedAt` moves every tick by construction and must never count.
  strictEqual(
    slowFingerprint(hudState()),
    slowFingerprint(hudState({ updatedAt: "2026-08-19T12:00:00.250Z" })),
  );
  strictEqual(
    liveFingerprint(hudState()),
    liveFingerprint(hudState({ updatedAt: "2026-08-19T12:00:00.250Z" })),
  );
});

test("recomputing the same rich presence does not republish", () => {
  // Only the text counts. The timestamp says when the string last *changed*, so
  // a moving one with identical text is a recomputation and nothing more.
  const before = hudState();
  const after = hudState({
    game: { ...before.game!, richPresenceAt: "2026-08-19T12:00:00.000Z" },
  });
  strictEqual(liveFingerprint(before), liveFingerprint(after));
});

test("a rich presence that actually changed does republish", () => {
  const before = hudState();
  const after = hudState({
    game: {
      ...before.game!,
      richPresence: "In the sunken library",
      richPresenceAt: "2026-08-19T12:00:00.000Z",
    },
  });
  strictEqual(liveFingerprint(before) === liveFingerprint(after), false);
});

/**
 * The reason the two files exist. On A Link to the Past the rich presence
 * embeds the heart count, so this fires every time the player takes a hit; if it
 * reached the slow file it would rewrite 58 KB of achievement set and rebuild
 * the whole list, which is precisely the coupling the split removed.
 */
test("rich presence never touches the slow file", () => {
  const before = hudState();
  const after = hudState({
    game: { ...before.game!, richPresence: "In the sunken library • 3 ❤️" },
  });
  strictEqual(slowFingerprint(before), slowFingerprint(after));
});

/**
 * `suppressed` is what hides the panel on a ROM RA does not know. Missing from
 * the slow fingerprint, a session that went from "identifying" to "unrecognized"
 * would never rewrite the file, and the panel would act on a stale reason.
 */
test("a suppression changing reaches the slow file", () => {
  const identifying = hudState({ suppressed: "identifying" });
  strictEqual(slowFingerprint(hudState()) === slowFingerprint(identifying), false);
  strictEqual(
    slowFingerprint(identifying) === slowFingerprint(hudState({ suppressed: "unrecognized" })),
    false,
  );
});

test("an unlock lands in the slow file, where the achievement list lives", () => {
  const before = hudState({ achievements: [achievement(1)] });
  const after = hudState({
    achievements: [achievement(1, { unlocked: true, unlockedAt: "2026-08-19 12:00:00" })],
  });
  strictEqual(slowFingerprint(before) === slowFingerprint(after), false);
});

test("a tracker counter moving republishes", () => {
  const tracker = {
    id: 9001, title: "Vault Plunderer", description: "", badgeUrl: null,
    url: "", type: "missable", current: 3, target: 4, pct: 75,
  };
  const before = hudState({ trackers: [tracker] });
  const after = hudState({ trackers: [{ ...tracker, current: 4, pct: 100 }] });
  strictEqual(liveFingerprint(before) === liveFingerprint(after), false);
  // ...and only in the fast file: a chest counter must not rebuild the list.
  strictEqual(slowFingerprint(before), slowFingerprint(after));
});

test("a running leaderboard clock does not republish on its own", () => {
  // The panel advances the timer from `anchorAt`; the daemon must stay quiet.
  const leaderboard = {
    id: 65174, title: "Boss Rush Speedrun", description: "", format: "FRAMES",
    anchorAt: "2026-08-19T11:59:00.000Z", running: true, elapsedMs: 0,
    value: null, exact: false,
    attempts: 1, bestMs: null, medianMs: null, recent: [], bestAllMs: null, standing: null, newRecord: false,
  };
  strictEqual(
    liveFingerprint(hudState({ leaderboards: [leaderboard] })),
    liveFingerprint(hudState({ leaderboards: [{ ...leaderboard }] })),
  );
});

// ---------------------------------------------------------------------------
// The game's own payload, before the summary catches up
// ---------------------------------------------------------------------------

/** The summary in that window: it still describes the previous game. */
function summaryOfPreviousGame(overrides: Partial<HudState> = {}): HudState {
  return hudState({
    game: {
      id: 1, title: "Previous game", console: "NES", boxArtUrl: null, iconUrl: null,
      richPresence: "Somewhere in the previous game", richPresenceAt: "2026-08-19T11:59:00.000Z",
      richPresenceSource: "server", url: "https://retroachievements.org/game/1",
    },
    recent: [
      {
        id: 99, title: "Previous unlock", description: "", points: 50, badgeUrl: null,
        unlockedAt: "2026-08-19 10:00:00", hardcore: true,
      },
    ],
    ...overrides,
  });
}

const ALTTP = {
  ID: 355,
  Title: "The Legend of Zelda: A Link to the Past",
  ConsoleName: "SNES/Super Famicom",
  ImageBoxArt: "/Images/022504.png",
  ImageIcon: "/Images/165392.png",
};

test("the payload describes the game, with counters derived from its list", () => {
  const list = [
    achievement(1, { points: 5, unlocked: true, unlockedAt: "2026-08-20 13:05:44", hardcore: true }),
    achievement(2, { points: 10, unlocked: true, unlockedAt: "2026-08-20 15:04:57" }),
    achievement(3, { points: 25 }),
  ];
  const state = withGameFromProgress(summaryOfPreviousGame(), ALTTP, list, 5);

  strictEqual(state.game?.id, 355);
  strictEqual(state.game?.title, "The Legend of Zelda: A Link to the Past");
  strictEqual(state.game?.console, "SNES/Super Famicom");
  strictEqual(state.game?.boxArtUrl, "https://media.retroachievements.org/Images/022504.png");
  strictEqual(state.game?.url, "https://retroachievements.org/game/355");
  deepStrictEqual(state.progress, {
    earned: 2, total: 3, points: 15, possiblePoints: 40, earnedHardcore: 1, pointsHardcore: 5,
  });
  // Newest first, and none of the previous game's.
  deepStrictEqual(state.recent.map((a) => a.id), [2, 1]);
  strictEqual(withGameFromProgress(summaryOfPreviousGame(), ALTTP, list, 1).recent.length, 1);
});

test("the previous game's rich presence is not carried over", () => {
  const state = withGameFromProgress(summaryOfPreviousGame(), ALTTP, [], 5);
  strictEqual(state.game?.richPresence, "");
  strictEqual(state.game?.richPresenceAt, null);
});

test("without a config answer, the mode is read off this game's unlocks", () => {
  const softcoreOnly = [achievement(1, { unlocked: true, unlockedAt: "2026-08-20 13:05:44" })];
  const guessed = summaryOfPreviousGame({ hardcore: true, hardcoreSource: "unlock-heuristic" });
  strictEqual(withGameFromProgress(guessed, ALTTP, softcoreOnly, 5).hardcore, false);

  const configured = summaryOfPreviousGame({ hardcore: true, hardcoreSource: "retroarch-config" });
  strictEqual(withGameFromProgress(configured, ALTTP, softcoreOnly, 5).hardcore, true);
});

/**
 * Places need the set's logic, which loads after the achievement list. Their
 * arrival changes no count the fingerprint used to watch, so without its own
 * term state.json would keep the unlabelled list until the next unlock.
 */
test("places arriving on an unchanged list are worth a rewrite of the slow half", () => {
  const list = [achievement(1), achievement(2)];
  const before = hudState({ achievements: list });
  const after = hudState({
    achievements: list.map((a) => (a.id === 1 ? { ...a, places: ["In Turtle Rock"] } : a)),
  });
  strictEqual(slowFingerprint(before) === slowFingerprint(after), false);
});

test("pausing rewrites the fast half, which is what turns the panel into a reading surface", () => {
  strictEqual(
    liveFingerprint(hudState({ paused: false })) === liveFingerprint(hudState({ paused: true })),
    false,
  );
});
