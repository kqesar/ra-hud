import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type { GameProgress, UserSummary } from "./ra-api.ts";
import type { RetroArchStatus } from "./retroarch.ts";
import { caughtUpGameId, newSession, syncVerdict, type Session, type SyncInput } from "./session.ts";
import type { HudState } from "./state.ts";

/**
 * The scenario every case below varies: the player was on Super Metroid (id 1),
 * then loaded A Link to the Past (id 355) at noon. RA lags that change by a few
 * seconds, and everything it says in between describes the previous game.
 */

const STARTED_AT = new Date("2026-10-18T12:00:00.000Z");
const ALTTP_ROM = "Legend of Zelda, The - A Link to the Past (USA)";

const playing: RetroArchStatus = {
  kind: "playing",
  system: "super_nes",
  game: ALTTP_ROM,
  paused: false,
};

function session(gameIdBefore: number | null = 1): Session {
  return newSession(`super_nes/${ALTTP_ROM}`, STARTED_AT, gameIdBefore);
}

/** RA still describing the previous game, with a ping from before the session. */
const stale = {
  LastGameID: 1,
  LastGame: { Title: "Super Metroid" },
  RichPresenceMsgDate: "2026-10-18 11:58:00",
} as UserSummary;

const caughtUp = {
  LastGameID: 355,
  LastGame: { Title: "The Legend of Zelda: A Link to the Past" },
  RichPresenceMsgDate: "2026-10-18 12:00:05",
} as UserSummary;

function input(overrides: Partial<SyncInput> = {}): SyncInput {
  return {
    summary: stale,
    session: session(),
    status: playing,
    identifiedId: null,
    gameProgress: null,
    contentLoaded: true,
    ...overrides,
  };
}

test("a fresh session starts with nothing inherited", () => {
  deepStrictEqual(session(), {
    key: `super_nes/${ALTTP_ROM}`,
    startedAt: STARTED_AT,
    gameIdBefore: 1,
    identifiedId: null,
    identifiedHash: null,
    liveGameId: null,
    setIsEmpty: false,
    suppression: null,
    standingsDue: null,
    placementDue: null,
    testLaunch: false,
  });
});

test("a summary still describing the previous game is syncing", () => {
  deepStrictEqual(syncVerdict(input()), { raIsCaughtUp: false, payload: null, syncing: true });
});

test("RA's title matching the loaded ROM settles it", () => {
  strictEqual(syncVerdict(input({ summary: caughtUp })).raIsCaughtUp, true);
});

test("LastGameID moving off the previous game is enough on its own", () => {
  // A title too different to match, but RA has visibly moved on.
  const moved = { ...stale, LastGameID: 355, LastGame: { Title: "Unrelated" } } as UserSummary;
  strictEqual(syncVerdict(input({ summary: moved })).raIsCaughtUp, true);
});

test("a cold start has no id baseline, so the ping time decides", () => {
  const coldStart = session(null);
  const untitled = { ...caughtUp, LastGame: { Title: "Unrelated" } } as UserSummary;
  strictEqual(syncVerdict(input({ session: coldStart, summary: untitled })).raIsCaughtUp, true);

  const oldPing = { ...untitled, RichPresenceMsgDate: "2026-10-18 11:58:00" } as UserSummary;
  strictEqual(syncVerdict(input({ session: coldStart, summary: oldPing })).raIsCaughtUp, false);
});

test("rcheevos' id outranks every heuristic", () => {
  // The title matches, but the summary names a different game than rcheevos did.
  const verdict = syncVerdict(input({ summary: caughtUp, identifiedId: 7 }));
  strictEqual(verdict.raIsCaughtUp, false);
});

test("the game's own payload describes it while the summary lags", () => {
  const payload = { ID: 355 } as GameProgress;
  deepStrictEqual(syncVerdict(input({ identifiedId: 355, gameProgress: payload })), {
    raIsCaughtUp: false,
    payload,
    syncing: false,
  });
});

test("a payload for another game is not used", () => {
  const otherGame = { ID: 1 } as GameProgress;
  const verdict = syncVerdict(input({ identifiedId: 355, gameProgress: otherGame }));
  strictEqual(verdict.payload, null);
  strictEqual(verdict.syncing, true);
});

test("no content loaded is never syncing", () => {
  strictEqual(syncVerdict(input({ contentLoaded: false })).syncing, false);
  strictEqual(syncVerdict(input({ session: null })).syncing, false);
});

function published(overrides: Partial<HudState> = {}): HudState {
  return {
    syncing: false,
    suppressed: null,
    session: { startedAt: STARTED_AT.toISOString() },
    game: { id: 355 },
    ...overrides,
  } as HudState;
}

test("a caught-up publish of this session names its game", () => {
  strictEqual(caughtUpGameId(published(), session()), 355);
});

/**
 * The bug 2073e10 fixed: on a session's first tick the last publish still
 * describes the previous game and says syncing: false.
 */
test("a publish from the previous session is not trusted", () => {
  const previous = published({
    session: { startedAt: "2026-10-18T11:00:00.000Z" } as HudState["session"],
    game: { id: 1 } as HudState["game"],
  });
  strictEqual(caughtUpGameId(previous, session()), null);
});

test("a publish that is syncing or suppressed names nothing", () => {
  strictEqual(caughtUpGameId(published({ syncing: true }), session()), null);
  strictEqual(caughtUpGameId(published({ suppressed: "unrecognized" }), session()), null);
  strictEqual(caughtUpGameId(published(), null), null);
  strictEqual(caughtUpGameId(null, session()), null);
});
