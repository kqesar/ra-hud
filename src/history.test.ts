import assert from "node:assert/strict";
import { test } from "node:test";
import { History, NO_LEADERBOARD_STATS, SUGGESTION_GRACE_MS } from "./history.ts";

/**
 * Everything runs against `:memory:`.
 *
 * The point of choosing SQLite over a JSONL journal was that the aggregates are
 * a query; testing them through the real engine rather than a hand-rolled fake
 * is what makes that choice worth anything.
 */
function open(): History {
  return History.open(":memory:");
}

const SESSION = { gameId: 355, system: "super_nes", game: "Vault Quest", hardcore: true };

const BOSS = 65174;

/** One complete attempt: RetroArch's start line, then its submit line. */
function attempt(history: History, at: number, valueMs: number | null, raw: number): void {
  history.attemptStarted(BOSS, at);
  history.attemptClosed(
    BOSS,
    "submitted",
    { value: raw, valueMs, formatted: "x" },
    at + 1000,
  );
}

test("a fresh database migrates itself and reopening is a no-op", () => {
  const history = open();
  history.startSession(SESSION, 1000);
  assert.deepEqual(history.sessionStats(1000), { unlocks: 0, points: 0, elapsedMs: 0 });
  history.close(2000);

  // The second open runs `migrate` again against a database already at the
  // current revision. Getting this wrong is how a forward-only scheme turns into
  // "CREATE TABLE session" failing on every start after the first.
  const second = open();
  second.startSession(SESSION, 1000);
  second.close(2000);
});

test("aggregates a session's attempts at one leaderboard", () => {
  const history = open();
  history.startSession(SESSION, 0);

  attempt(history, 10_000, 16_100, 966);
  attempt(history, 20_000, 14_500, 870);
  attempt(history, 30_000, 15_000, 900);

  const stats = history.statsFor(BOSS);
  assert.equal(stats.attempts, 3);
  assert.equal(stats.bestMs, 14_500, "lower is better on a speedrun board");
  assert.equal(stats.medianMs, 15_000);
  // Oldest first: the sparkline reads left to right like a timeline.
  assert.deepEqual(stats.recent, [966, 870, 900]);
  history.close();
});

test("a board where more is better takes the other end of the range", () => {
  const history = open();
  history.startSession(SESSION, 0);
  attempt(history, 10_000, 1000, 1000);
  attempt(history, 20_000, 4000, 4000);

  assert.equal(history.statsFor(BOSS, false).bestMs, 4000);
  history.close();
});

test("a cancelled attempt counts as a try but contributes no result", () => {
  const history = open();
  history.startSession(SESSION, 0);

  history.attemptStarted(BOSS, 10_000);
  history.attemptClosed(
    BOSS,
    "canceled",
    { value: null, valueMs: null, formatted: null },
    12_000,
  );
  attempt(history, 20_000, 16_100, 966);

  const stats = history.statsFor(BOSS);
  // Most attempts at a boss end in a reset, and "your fourth try" has to count
  // them or the figure describes a different evening than the one you had.
  assert.equal(stats.attempts, 2);
  assert.equal(stats.bestMs, 16_100);
  // One result is a reading, not a distribution.
  assert.equal(stats.medianMs, null);
  assert.deepEqual(stats.recent, [966]);
  history.close();
});

test("a board with no time format records tries but no milliseconds", () => {
  const history = open();
  history.startSession(SESSION, 0);
  attempt(history, 10_000, null, 4200);
  attempt(history, 20_000, null, 5100);

  const stats = history.statsFor(BOSS);
  assert.equal(stats.attempts, 2);
  assert.equal(stats.bestMs, null);
  assert.equal(stats.medianMs, null);
  // The sparkline still works: it normalises over its own range, so a score is
  // as plottable as a time.
  assert.deepEqual(stats.recent, [4200, 5100]);
  history.close();
});

test("a session with no attempt at a leaderboard reports nothing about it", () => {
  const history = open();
  history.startSession(SESSION, 0);
  assert.deepEqual(history.statsFor(BOSS), {
    attempts: 0,
    bestMs: null,
    medianMs: null,
    recent: [],
    bestAllMs: null,
  });
  history.close();
});

test("the same unlock reported twice is counted once", () => {
  const history = open();
  history.startSession(SESSION, 0);

  // The log tap gets there first; the server payload repeats it minutes later.
  history.recordUnlock({ achievementId: 1, points: 25, hardcore: true }, 5000);
  history.recordUnlock({ achievementId: 1, points: 25, hardcore: true }, 90_000);
  history.recordUnlock({ achievementId: 2, points: 10, hardcore: true }, 95_000);

  assert.deepEqual(history.sessionStats(100_000), {
    unlocks: 2,
    points: 35,
    elapsedMs: 100_000,
  });
  history.close();
});

test("a new session starts from zero and does not see the previous one", () => {
  const history = open();
  history.startSession(SESSION, 0);
  attempt(history, 10_000, 16_100, 966);
  history.recordUnlock({ achievementId: 1, points: 25, hardcore: true }, 11_000);

  history.startSession({ ...SESSION, gameId: 1, game: "Other Quest" }, 60_000);

  assert.deepEqual(history.statsFor(BOSS), NO_LEADERBOARD_STATS);
  assert.deepEqual(history.sessionStats(60_000), {
    unlocks: 0,
    points: 0,
    elapsedMs: 0,
  });
  history.close();
});

test("events arriving with no session open are dropped, not thrown", () => {
  // A leaderboard line can land between two games, or before the first one.
  // The daemon must not have to guard every call site.
  const history = open();
  history.attemptStarted(BOSS, 1000);
  history.recordUnlock({ achievementId: 1, points: 25, hardcore: true }, 1000);
  history.noteSessionGame(355);

  assert.deepEqual(history.statsFor(BOSS), NO_LEADERBOARD_STATS);
  assert.deepEqual(history.sessionStats(2000), { unlocks: 0, points: 0, elapsedMs: 0 });
  history.close();
});

test("restarting an attempt without cancelling closes only the newest", () => {
  // RetroArch can re-announce a start without a cancel in between. Closing every
  // open row would turn one result into several.
  const history = open();
  history.startSession(SESSION, 0);

  history.attemptStarted(BOSS, 10_000);
  history.attemptStarted(BOSS, 20_000);
  history.attemptClosed(
    BOSS,
    "submitted",
    { value: 966, valueMs: 16_100, formatted: "0:16.10" },
    30_000,
  );

  const stats = history.statsFor(BOSS);
  assert.equal(stats.attempts, 2);
  assert.deepEqual(stats.recent, [966], "one submit, one result");
  history.close();
});

/**
 * Every real database already exists at revision 1. Upgrading it must keep its
 * rows and add the column, in place, once.
 */
test("a revision-1 database upgrades in place and keeps its unlocks", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const path = join(await mkdtemp(join(tmpdir(), "ra-hud-history-")), "history.db");

  // Revision 1 as the first release created it, with one unlock in it.
  const v1 = new DatabaseSync(path);
  v1.exec(`
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    INSERT INTO schema_version (version) VALUES (1);
    CREATE TABLE session (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL,
      ended_at INTEGER, game_id INTEGER, system TEXT NOT NULL, game TEXT NOT NULL,
      hardcore INTEGER NOT NULL);
    CREATE TABLE unlock (session_id INTEGER NOT NULL REFERENCES session(id),
      achievement_id INTEGER NOT NULL, at INTEGER NOT NULL, points INTEGER NOT NULL,
      hardcore INTEGER NOT NULL, PRIMARY KEY (session_id, achievement_id)) WITHOUT ROWID;
    CREATE TABLE attempt (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL,
      leaderboard_id INTEGER NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
      outcome TEXT NOT NULL, value REAL, value_ms INTEGER, formatted TEXT);
    INSERT INTO session (started_at, ended_at, game_id, system, game, hardcore)
      VALUES (1, 2, 355, 'super_nes', 'Old', 1);
    INSERT INTO unlock VALUES (1, 2192, 1, 10, 1);
  `);
  v1.close();

  const history = History.open(path);
  history.startSession(SESSION, 5000);
  history.recordUnlock({ achievementId: 2282, points: 5, hardcore: true }, 5100);
  history.noteScreenshot(2282, "/shots/Zelda-cheevo-2282.png");
  history.close(6000);

  const check = new DatabaseSync(path);
  const rows = check.prepare(`SELECT achievement_id, screenshot FROM unlock ORDER BY at`).all();
  const version = check.prepare(`SELECT MAX(version) AS v FROM schema_version`).get() as { v: number };
  check.close();
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { achievement_id: 2192, screenshot: null },
    { achievement_id: 2282, screenshot: "/shots/Zelda-cheevo-2282.png" },
  ]);
  assert.equal(version.v, 5);
});

test("the session's unlocks and attempted boards are there for the recap", () => {
  const history = open();
  history.startSession(SESSION, 0);
  history.recordUnlock({ achievementId: 2, points: 5, hardcore: true }, 200);
  history.recordUnlock({ achievementId: 1, points: 10, hardcore: false }, 100);
  history.noteScreenshot(2, "/shots/x-cheevo-2.png");
  history.attemptStarted(BOSS, 300);
  history.attemptStarted(42, 50);
  assert.deepEqual(history.sessionUnlocks(), [
    { achievementId: 1, points: 10, hardcore: false, at: 100, screenshot: null },
    { achievementId: 2, points: 5, hardcore: true, at: 200, screenshot: "/shots/x-cheevo-2.png" },
  ]);
  assert.deepEqual(history.sessionBoards(), [42, BOSS], "in the order first tried");
  history.endSession(400);
  assert.deepEqual(history.sessionUnlocks(), [], "nothing once the session is closed");
  history.close();
});

test("a game across evenings: how many, how long, and the best ever on a board", () => {
  const history = open();
  const day = (d: number, h: number, m = 0) => new Date(2026, 9, d, h, m).getTime();

  // Two sittings on the 16th count as one evening; the 17th is a second.
  for (const [start, end] of [[day(16, 20), day(16, 21)], [day(16, 22), day(16, 23)], [day(17, 21), day(17, 21, 30)]]) {
    history.startSession({ ...SESSION, gameId: 355 }, start!);
    history.attemptStarted(BOSS, start! + 1000);
    history.attemptClosed(BOSS, "submitted", { value: 0, valueMs: 40_000 + (start! % 7) * 1000, formatted: "x" }, start! + 2000);
    history.endSession(end!);
  }
  // Another game entirely, which must not count.
  history.startSession({ ...SESSION, gameId: 1 }, day(17, 22));
  history.endSession(day(17, 23));

  history.startSession({ ...SESSION, gameId: 355 }, day(18, 20));
  const totals = history.gameTotals();
  assert.equal(totals?.evenings, 3, "the 16th, the 17th, and tonight");
  assert.equal(totals?.pastMs, 2.5 * 3600_000, "finished sittings only; tonight is the caller's to add");

  history.attemptStarted(BOSS, day(18, 20, 1));
  history.attemptClosed(BOSS, "submitted", { value: 0, valueMs: 45_000, formatted: "x" }, day(18, 20, 2));
  const stats = history.statsFor(BOSS, true);
  assert.equal(stats.bestMs, 45_000, "tonight's best");
  assert.ok(stats.bestAllMs !== null && stats.bestAllMs < 45_000, "an earlier evening was faster");
  history.close();
});

test("a session that does not know its game yet claims no totals", () => {
  const history = open();
  history.startSession({ ...SESSION, gameId: null }, 0);
  assert.equal(history.gameTotals(), null);
  history.noteSessionGame(355);
  assert.equal(history.gameTotals()?.evenings, 1);
  history.close();
});

test("the dashboard's evenings: one row per day, finished sittings, newest first", () => {
  const history = open();
  const day = (d: number, h: number) => new Date(2026, 9, d, h).getTime();
  history.startSession({ ...SESSION, gameId: 355 }, day(16, 20));
  history.recordUnlock({ achievementId: 1, points: 10, hardcore: true }, day(16, 20) + 1);
  history.endSession(day(16, 21));
  history.startSession({ ...SESSION, gameId: 355 }, day(16, 22));
  history.recordUnlock({ achievementId: 2, points: 5, hardcore: true }, day(16, 22) + 1);
  history.endSession(day(16, 23));
  history.startSession({ ...SESSION, gameId: 355 }, day(17, 21));
  history.endSession(day(17, 22));

  history.startSession({ ...SESSION, gameId: 355 }, day(18, 20));
  assert.deepEqual(history.gameEvenings(), [
    { day: "2026-10-17", sessions: 1, ms: 3600_000, unlocks: 0, points: 0 },
    { day: "2026-10-16", sessions: 2, ms: 7200_000, unlocks: 2, points: 15 },
  ]);
  history.close();
});

test("a discarded session leaves no row, and the sessions around it stay", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const path = join(await mkdtemp(join(tmpdir(), "ra-hud-history-")), "history.db");

  const history = History.open(path);
  history.startSession(SESSION, 0);
  history.endSession(60_000);
  // An unknown ROM: no game id, and -- defensively -- something attached.
  history.startSession({ ...SESSION, gameId: null, game: "alttpr seed" }, 100_000);
  attempt(history, 101_000, 16_100, 966);
  history.discardSession();
  history.discardSession(); // a second call is a no-op
  assert.deepEqual(history.sessionStats(102_000), { unlocks: 0, points: 0, elapsedMs: 0 });
  history.startSession(SESSION, 200_000);
  history.close(260_000);

  const check = new DatabaseSync(path);
  const sessions = check.prepare(`SELECT game FROM session ORDER BY id`).all().map((r) => r.game);
  const attempts = check.prepare(`SELECT COUNT(*) AS n FROM attempt`).get() as { n: number };
  check.close();
  assert.deepEqual(sessions, ["Vault Quest", "Vault Quest"]);
  assert.equal(attempts.n, 0);
});

test("the last time is where the latest finished sitting of this game ended", () => {
  const history = open();
  history.startSession(SESSION, 0);
  history.endSession(60_000, "In the Cellar · 3 ❤️");
  history.startSession({ ...SESSION, gameId: 1, game: "Other Quest" }, 70_000);
  history.endSession(80_000, "Somewhere else entirely");
  history.startSession(SESSION, 100_000);
  history.endSession(160_000, null); // the daemon could not vouch for it
  history.startSession(SESSION, 200_000);
  assert.deepEqual(history.lastTime(), { presence: "In the Cellar · 3 ❤️", endedAt: 60_000 });

  // The open session never counts as its own "last time".
  history.endSession(260_000, "In the Tower · 5 ❤️");
  history.startSession(SESSION, 300_000);
  assert.deepEqual(history.lastTime(), { presence: "In the Tower · 5 ❤️", endedAt: 260_000 });
  history.close();
});

test("no last time before the game is known, or on a first sitting", () => {
  const history = open();
  history.startSession({ ...SESSION, gameId: null }, 0);
  assert.equal(history.lastTime(), null);
  history.noteSessionGame(355);
  assert.equal(history.lastTime(), null, "first sitting of this game");
  history.close();
});

test("the RA title is written once per session", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const path = join(await mkdtemp(join(tmpdir(), "ra-hud-history-")), "history.db");
  const history = History.open(path);
  history.startSession(SESSION, 0);
  history.noteSessionTitle("The Legend of Zelda: A Link to the Past");
  history.noteSessionTitle("Something that must not overwrite it");
  history.close(1000, "Light World");
  const check = new DatabaseSync(path, { readOnly: true });
  const row = check.prepare("SELECT game_title, last_presence FROM session").get() as { game_title: string; last_presence: string };
  check.close();
  assert.equal(row.game_title, "The Legend of Zelda: A Link to the Past");
  assert.equal(row.last_presence, "Light World", "closing the daemon records it too");
});

test("the overview sums finished sittings over 7 and 30 days, per game, with RA's titles", () => {
  const history = open();
  const DAY = 86_400_000;
  const now = Date.parse("2026-10-18T20:00:00Z");
  // Twenty days ago: counts in the month, not the week.
  history.startSession({ ...SESSION, gameId: 1, game: "Other Quest (USA)" }, now - 20 * DAY);
  history.recordUnlock({ achievementId: 1, points: 10, hardcore: true }, now - 20 * DAY + 1000);
  history.endSession(now - 20 * DAY + 3_600_000);
  // Two sittings of Vault Quest this week, one of which learned its title.
  history.startSession(SESSION, now - 2 * DAY);
  history.noteSessionTitle("Vault Quest");
  history.recordUnlock({ achievementId: 2, points: 5, hardcore: true }, now - 2 * DAY + 1000);
  history.endSession(now - 2 * DAY + 1_800_000);
  history.startSession(SESSION, now - DAY);
  history.endSession(now - DAY + 600_000);
  // Still open: not in the overview.
  history.startSession(SESSION, now - 60_000);

  const overview = history.overview(now);
  assert.deepEqual(overview.week, {
    ms: 2_400_000, evenings: 2, unlocks: 1, points: 5,
    games: [{ title: "Vault Quest", ms: 2_400_000, unlocks: 1, points: 5 }],
  });
  assert.equal(overview.month.ms, 6_000_000);
  assert.deepEqual(overview.month.games.map((g) => g.title), ["Other Quest (USA)", "Vault Quest"], "longest first; no title, the file name");
  history.close();
});

test("unknown content is grouped by family in the overview, and old rows get theirs on upgrade", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const path = join(await mkdtemp(join(tmpdir(), "ra-hud-history-")), "history.db");
  const now = Date.parse("2026-10-18T20:00:00Z");

  // Revision 3, with two seed sittings recorded before families existed: one
  // under the name GET_STATUS cut at a comma.
  const history3 = History.open(path);
  history3.startSession({ gameId: null, system: "super_nes", game: "alttpr - Daily Challenge_ Oct 16", hardcore: true }, now - 3_600_000);
  history3.endSession(now - 1_800_000);
  history3.close();
  const v3 = new DatabaseSync(path);
  v3.exec("DROP TABLE suggestion; ALTER TABLE session DROP COLUMN family; DELETE FROM schema_version WHERE version >= 4;");
  v3.close();

  const history = History.open(path); // upgrades to 5 and backfills
  history.startSession({ gameId: null, system: "super_nes", game: "alttpr - NoGlitches-open", hardcore: true }, now - 1_000_000);
  history.noteSessionFamily("alttpr");
  history.endSession(now - 400_000);
  history.startSession(SESSION, now - 300_000);
  history.noteSessionTitle("Vault Quest");
  history.endSession(now - 100_000);

  const games = history.overview(now).week.games;
  assert.deepEqual(games.map((g) => [g.title, g.ms]), [
    ["alttpr · hors RA", 2_400_000],
    ["Vault Quest", 200_000],
  ], "both seeds under one family, whatever their file names");
  history.close();
});

test("a suggestion the unlock follows is a hit, while shown or within the grace", () => {
  const history = History.open(":memory:");
  const t0 = Date.parse("2026-10-18T20:00:00Z");
  history.startSession(SESSION, t0);

  history.suggestionShown(101, t0 + 1_000);
  history.recordUnlock({ achievementId: 101, points: 10, hardcore: true }, t0 + 61_000); // while shown

  history.suggestionShown(102, t0 + 100_000); // closes 101's row
  history.suggestionHidden(t0 + 110_000);
  history.recordUnlock({ achievementId: 102, points: 5, hardcore: true }, t0 + 110_000 + SUGGESTION_GRACE_MS); // at the grace's edge

  history.suggestionShown(103, t0 + 500_000);
  history.suggestionHidden(t0 + 510_000);
  history.recordUnlock({ achievementId: 103, points: 5, hardcore: true }, t0 + 510_001 + SUGGESTION_GRACE_MS); // past it

  history.suggestionShown(104, t0 + 900_000); // never unlocked
  history.recordUnlock({ achievementId: 105, points: 5, hardcore: true }, t0 + 905_000); // never suggested

  // Delays of 60 s and 10 s + the grace: the lower median of two is their mean.
  assert.deepEqual(history.suggestionStats(t0 + 1_000_000), { shown: 4, hits: 2, medianMs: (60_000 + 10_000 + SUGGESTION_GRACE_MS) / 2 });
  history.close();
});

test("an unlock credits one showing, the latest, and only in its own sitting", () => {
  const history = History.open(":memory:");
  const t0 = Date.parse("2026-10-18T20:00:00Z");
  history.startSession(SESSION, t0);
  history.suggestionShown(101, t0 + 1_000);
  history.suggestionHidden(t0 + 2_000);
  history.suggestionShown(101, t0 + 3_000);
  history.endSession(t0 + 4_000); // closes the open showing
  history.startSession(SESSION, t0 + 10_000);
  history.recordUnlock({ achievementId: 101, points: 10, hardcore: true }, t0 + 11_000);
  assert.deepEqual(history.suggestionStats(t0 + 20_000), { shown: 2, hits: 0, medianMs: null }, "another sitting's suggestion");
  history.suggestionShown(101, t0 + 12_000);
  history.suggestionShown(101, t0 + 13_000);
  // The unlock was already recorded this sitting: a repeat report changes nothing.
  history.recordUnlock({ achievementId: 101, points: 10, hardcore: true }, t0 + 14_000);
  assert.equal(history.suggestionStats(t0 + 30_000).hits, 0);
  history.close();
});

test("a discarded sitting takes its suggestions with it", () => {
  const history = History.open(":memory:");
  const t0 = Date.parse("2026-10-18T20:00:00Z");
  history.startSession(SESSION, t0);
  history.suggestionShown(101, t0 + 1_000);
  history.discardSession();
  assert.deepEqual(history.suggestionStats(t0 + 2_000), { shown: 0, hits: 0, medianMs: null });
  history.close();
});
