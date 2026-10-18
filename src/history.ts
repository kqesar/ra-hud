/**
 * Local session memory: what happened tonight, which nothing else keeps.
 *
 * `state.json` is a snapshot -- it says what is true now and forgets it a moment
 * later. RetroAchievements keeps only your personal best. Neither can answer the
 * questions a player actually asks mid-session: how many times have I fought
 * this boss, am I getting faster, how much have I earned since I sat down.
 *
 * Everything here is written from signals the daemon already receives. There is
 * no new data source and no new network call:
 *
 *   sessions   the `contentLoaded` transitions `src/main.ts` already detects
 *   unlocks    `UnlockEvent` off RetroArch's log, plus the server payload as a
 *              backstop for anyone running with `RA_LOG_TAIL=false`
 *   attempts   `LeaderboardEvent`, which already brackets an attempt exactly and
 *              carries the figure RetroArch submitted
 *
 * ## Why SQLite, and why the built-in one
 *
 * The read pattern is "median of the values for this leaderboard in this
 * session", which is a query, not a scan. `node:sqlite` ships inside Node, so it
 * costs no dependency, no build step and no native module to rebuild after a
 * Node upgrade -- verified to run under the sandboxed systemd unit with a bare
 * `node src/main.ts` and no extra flag, which was the condition for choosing it
 * over an append-only JSONL journal.
 *
 * `DatabaseSync` is synchronous, and that is fine *here* and nowhere else: every
 * write is one row on a transition the player caused (a game loaded, an unlock,
 * an attempt ending), never anything on the 250 ms poll loop. Reads on that loop
 * are served from the memo below, so the hot path touches no statement at all.
 *
 * ## Migration discipline
 *
 * Forward-only, in code, one entry per schema revision in `MIGRATIONS`. Never
 * edit an existing entry: a database in the field has already run it, so an edit
 * changes what new installs get and nothing else, which is how two machines end
 * up with silently different schemas. Add an entry instead.
 *
 * The file holds no secret -- ids, timestamps, points and times -- and lives at
 * `~/.local/state/ra-hud/history.db`, already inside the unit's `ReadWritePaths`.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

/** How many past values the sparkline gets. Enough to read a trend, not a chart. */
const RECENT_ATTEMPTS = 8;

export type AttemptOutcome = "started" | "canceled" | "submitted";

/** Per-leaderboard aggregates, for the current session only. */
export type LeaderboardStats = {
  /** Attempts this session, including the one running right now. */
  attempts: number;
  /** Best submitted time this session, in ms. Null off a time-formatted board. */
  bestMs: number | null;
  /** Median submitted time this session, in ms. Null before two results. */
  medianMs: number | null;
  /** Raw submitted values, oldest first, for the sparkline. */
  recent: number[];
  /**
   * Best submitted time on this board across every session of this game, this
   * one included -- "best Moldorm 0:41, all evenings". Null off a timed board,
   * or before the session knows which game it is.
   */
  bestAllMs: number | null;
};

export const NO_LEADERBOARD_STATS: LeaderboardStats = {
  attempts: 0,
  bestMs: null,
  medianMs: null,
  recent: [],
  bestAllMs: null,
};

/** "À faire maintenant" over 30 days; see `History.suggestionStats`. */
export type SuggestionStats = { shown: number; hits: number; medianMs: number | null };

/** One calendar day of a game, finished sittings only. See `History.gameEvenings`. */
/** One game's share of a period in the overview. */
export type OverviewGame = { title: string; ms: number; unlocks: number; points: number };

/** Finished sittings over a period, across every game. See `History.overview`. */
export type OverviewPeriod = {
  ms: number;
  /** Distinct local days with a sitting. */
  evenings: number;
  unlocks: number;
  points: number;
  /** Longest first. */
  games: OverviewGame[];
};

export type Overview = { week: OverviewPeriod; month: OverviewPeriod };

/** Where the latest finished sitting of a game ended. See `History.lastTime`. */
export type LastTime = { presence: string; endedAt: number };

export type GameEvening = {
  /** Local date, YYYY-MM-DD. */
  day: string;
  sessions: number;
  ms: number;
  unlocks: number;
  points: number;
};

/** One game, across every sitting the log holds. See `History.gameTotals`. */
export type GameTotals = {
  /** Distinct calendar days with a session of this game, today's included. */
  evenings: number;
  /** Time in finished sessions of this game; the open one is the caller's to add. */
  pastMs: number;
};

export type SessionStats = {
  unlocks: number;
  points: number;
  elapsedMs: number;
};

export const NO_SESSION_STATS: SessionStats = { unlocks: 0, points: 0, elapsedMs: 0 };

export type SessionUnlock = {
  achievementId: number;
  points: number;
  hardcore: boolean;
  at: number;
  /** RetroArch's capture of it, when one was found; see `src/captures.ts`. */
  screenshot: string | null;
};

/**
 * Schema revisions, applied in order. Append only -- see the header.
 *
 * Times are epoch milliseconds rather than ISO strings: they sort correctly as
 * integers, subtract without parsing, and the only consumer is this file.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE session (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at INTEGER NOT NULL,
    ended_at   INTEGER,
    game_id    INTEGER,
    system     TEXT NOT NULL,
    game       TEXT NOT NULL,
    hardcore   INTEGER NOT NULL
  );

  CREATE TABLE unlock (
    session_id     INTEGER NOT NULL REFERENCES session(id),
    achievement_id INTEGER NOT NULL,
    at             INTEGER NOT NULL,
    points         INTEGER NOT NULL,
    hardcore       INTEGER NOT NULL,
    -- The log tap and the server payload both report the same unlock. Recording
    -- it from either without double counting is the whole reason for this key.
    PRIMARY KEY (session_id, achievement_id)
  ) WITHOUT ROWID;

  CREATE TABLE attempt (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id     INTEGER NOT NULL REFERENCES session(id),
    leaderboard_id INTEGER NOT NULL,
    started_at     INTEGER NOT NULL,
    ended_at       INTEGER,
    outcome        TEXT NOT NULL,
    -- The submitted figure as RA counts it, whatever the unit.
    value          REAL,
    -- The same figure in milliseconds, when the board measures time at all.
    value_ms       INTEGER,
    formatted      TEXT
  );

  CREATE INDEX attempt_by_board ON attempt (session_id, leaderboard_id, started_at);
  `,
  // 2: RetroArch's own capture of the unlock, when it took one -- a path under
  // its screenshot directory, never image data. See `src/captures.ts`.
  `
  ALTER TABLE unlock ADD COLUMN screenshot TEXT;
  `,
  // 3: where the sitting ended, as the rich presence said it last, and the
  // game's RA title -- for "the last time" at the next load, and for the
  // overview across games, where a ROM file name reads poorly.
  `
  ALTER TABLE session ADD COLUMN last_presence TEXT;
  ALTER TABLE session ADD COLUMN game_title TEXT;
  `,
  // 4: the family of content RA does not know (a randomizer's seeds), which
  // groups its sittings in the overview; see src/family.ts. Rows recorded
  // before take the name before " - ", the only rule their stored name allows.
  `
  ALTER TABLE session ADD COLUMN family TEXT;
  UPDATE session
     SET family = CASE WHEN instr(game, ' - ') > 1 THEN substr(game, 1, instr(game, ' - ') - 1) ELSE game END
   WHERE game_id IS NULL;
  `,
  // 5: each "À faire maintenant" suggestion, from when it showed to when it
  // went, and the unlock if it followed -- what tells a useful suggestion from
  // a noisy one. See src/next-step.ts.
  `
  CREATE TABLE suggestion (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id     INTEGER NOT NULL REFERENCES session(id),
    achievement_id INTEGER NOT NULL,
    shown_at       INTEGER NOT NULL,
    hidden_at      INTEGER,
    unlocked_at    INTEGER
  );

  CREATE INDEX suggestion_by_session ON suggestion (session_id, achievement_id);
  CREATE INDEX suggestion_by_time ON suggestion (shown_at);
  `,
];

/**
 * An unlock still counts for a suggestion this long after it went: the player
 * read it, walked out of the radar's room for a key, and came back.
 */
export const SUGGESTION_GRACE_MS = 5 * 60_000;

type SessionInfo = {
  gameId: number | null;
  system: string;
  game: string;
  hardcore: boolean;
};

/**
 * The session history.
 *
 * One instance per daemon, holding at most one open session. Every method is a
 * no-op when there is no open session, so callers never have to guard: a
 * leaderboard event arriving between two games is simply not history.
 */
export class History {
  private readonly db: DatabaseSync;
  private readonly statements: {
    insertSession: StatementSync;
    endSession: StatementSync;
    setLastPresence: StatementSync;
    setSessionTitle: StatementSync;
    setSessionFamily: StatementSync;
    lastTime: StatementSync;
    finishedSince: StatementSync;
    deleteSession: StatementSync;
    deleteSessionUnlocks: StatementSync;
    deleteSessionAttempts: StatementSync;
    setSessionGame: StatementSync;
    endDangling: StatementSync;
    insertUnlock: StatementSync;
    setScreenshot: StatementSync;
    insertAttempt: StatementSync;
    closeAttempt: StatementSync;
    countAttempts: StatementSync;
    submittedValues: StatementSync;
    recentValues: StatementSync;
    sessionTotals: StatementSync;
    sessionUnlocks: StatementSync;
    sessionBoards: StatementSync;
    gameTotals: StatementSync;
    bestAll: StatementSync;
    gameEvenings: StatementSync;
    insertSuggestion: StatementSync;
    hideSuggestion: StatementSync;
    suggestionUnlocked: StatementSync;
    deleteSessionSuggestions: StatementSync;
    suggestionsSince: StatementSync;
  };

  private sessionId: number | null = null;
  /** The RA game the open session is, once known; see `noteSessionGame`. */
  private sessionGameId: number | null = null;
  /** `gameTotals` changes only when a session opens, closes or learns its game. */
  private totalsByGame: GameTotals | null = null;
  /** Same lifetime as `totalsByGame`. */
  private eveningsByGame: GameEvening[] | null = null;
  /** Same lifetime as `totalsByGame`; `undefined` until asked. */
  private lastTimeByGame: LastTime | null | undefined = undefined;
  /** The overview and when it was computed; see `overview`. */
  private overviewCache: { at: number; value: Overview } | null = null;
  /** Whether the open session has its RA title yet; see `noteSessionTitle`. */
  private sessionTitled = false;
  private sessionStartedAt = 0;
  /**
   * Aggregates are recomputed only when an attempt closes or an unlock lands,
   * never on the 250 ms loop that reads them. Both caches are invalidated by
   * the writes above, which is the only thing that can change an answer.
   */
  private readonly boardCache = new Map<number, LeaderboardStats>();
  private totalsCache: { unlocks: number; points: number } | null = null;
  /** The suggestion on screen, if any; see `suggestionShown`. */
  private openSuggestion: number | null = null;
  /** `suggestionStats`, until a suggestion or an unlock changes it. */
  private suggestionCache: { at: number; value: SuggestionStats } | null = null;

  constructor(db: DatabaseSync) {
    this.db = db;
    migrate(db);

    this.statements = {
      insertSession: db.prepare(
        `INSERT INTO session (started_at, game_id, system, game, hardcore)
         VALUES (?, ?, ?, ?, ?)`,
      ),
      endSession: db.prepare(`UPDATE session SET ended_at = ? WHERE id = ?`),
      setLastPresence: db.prepare(`UPDATE session SET last_presence = ? WHERE id = ?`),
      setSessionTitle: db.prepare(`UPDATE session SET game_title = ? WHERE id = ? AND game_title IS NULL`),
      setSessionFamily: db.prepare(`UPDATE session SET family = ? WHERE id = ?`),
      // Finished sittings since a moment, each with what it earned.
      finishedSince: db.prepare(
        `SELECT s.game_id AS gameId, s.game AS game, s.game_title AS title, s.family AS family,
                s.started_at AS startedAt, s.ended_at - s.started_at AS ms,
                (SELECT COUNT(*) FROM unlock u WHERE u.session_id = s.id) AS unlocks,
                (SELECT COALESCE(SUM(points), 0) FROM unlock u WHERE u.session_id = s.id) AS points
           FROM session s
          WHERE s.started_at >= ? AND s.ended_at IS NOT NULL
          ORDER BY s.started_at`,
      ),
      // The latest *finished* sitting of this game that said where it was.
      lastTime: db.prepare(
        `SELECT last_presence AS presence, ended_at AS endedAt FROM session
          WHERE game_id = ? AND id != ? AND ended_at IS NOT NULL
            AND last_presence IS NOT NULL AND last_presence != ''
          ORDER BY ended_at DESC LIMIT 1`,
      ),
      deleteSession: db.prepare(`DELETE FROM session WHERE id = ?`),
      deleteSessionUnlocks: db.prepare(`DELETE FROM unlock WHERE session_id = ?`),
      deleteSessionAttempts: db.prepare(`DELETE FROM attempt WHERE session_id = ?`),
      setSessionGame: db.prepare(
        `UPDATE session SET game_id = ? WHERE id = ? AND game_id IS NULL`,
      ),
      // A daemon killed mid-session leaves ended_at NULL. Close those against
      // the last thing that actually happened in them, so a crash does not
      // inflate a session to however long the machine stayed off.
      endDangling: db.prepare(
        `UPDATE session SET ended_at = COALESCE(
           (SELECT MAX(at) FROM unlock WHERE unlock.session_id = session.id),
           (SELECT MAX(COALESCE(ended_at, started_at)) FROM attempt
              WHERE attempt.session_id = session.id),
           started_at)
         WHERE ended_at IS NULL`,
      ),
      insertUnlock: db.prepare(
        `INSERT OR IGNORE INTO unlock (session_id, achievement_id, at, points, hardcore)
         VALUES (?, ?, ?, ?, ?)`,
      ),
      setScreenshot: db.prepare(
        `UPDATE unlock SET screenshot = ? WHERE session_id = ? AND achievement_id = ?`,
      ),
      insertAttempt: db.prepare(
        `INSERT INTO attempt (session_id, leaderboard_id, started_at, outcome)
         VALUES (?, ?, ?, 'started')`,
      ),
      // Only the newest still-open attempt on that board: RetroArch can restart
      // one without cancelling the previous, and closing them all would turn a
      // single result into several.
      closeAttempt: db.prepare(
        `UPDATE attempt
            SET ended_at = ?, outcome = ?, value = ?, value_ms = ?, formatted = ?
          WHERE id = (SELECT id FROM attempt
                       WHERE session_id = ? AND leaderboard_id = ? AND ended_at IS NULL
                    ORDER BY started_at DESC LIMIT 1)`,
      ),
      countAttempts: db.prepare(
        `SELECT COUNT(*) AS n FROM attempt WHERE session_id = ? AND leaderboard_id = ?`,
      ),
      submittedValues: db.prepare(
        `SELECT value_ms FROM attempt
          WHERE session_id = ? AND leaderboard_id = ?
            AND outcome = 'submitted' AND value_ms IS NOT NULL
       ORDER BY value_ms ASC`,
      ),
      recentValues: db.prepare(
        `SELECT value FROM attempt
          WHERE session_id = ? AND leaderboard_id = ?
            AND outcome = 'submitted' AND value IS NOT NULL
       ORDER BY started_at DESC LIMIT ?`,
      ),
      sessionTotals: db.prepare(
        `SELECT COUNT(*) AS unlocks, COALESCE(SUM(points), 0) AS points
           FROM unlock WHERE session_id = ?`,
      ),
      sessionUnlocks: db.prepare(
        `SELECT achievement_id, points, hardcore, at, screenshot
           FROM unlock WHERE session_id = ? ORDER BY at`,
      ),
      sessionBoards: db.prepare(
        `SELECT leaderboard_id FROM attempt WHERE session_id = ?
          GROUP BY leaderboard_id ORDER BY MIN(started_at)`,
      ),
      // Days in local time: an evening that runs past midnight is still one
      // evening to the player, but a session that *starts* the next day is not.
      gameTotals: db.prepare(
        `SELECT COUNT(DISTINCT date(started_at / 1000, 'unixepoch', 'localtime')) AS evenings,
                COALESCE(SUM(CASE WHEN ended_at IS NOT NULL THEN ended_at - started_at END), 0) AS past
           FROM session WHERE game_id = ?`,
      ),
      // Finished sittings only: tonight's open one is on screen already, and a
      // row whose time grows every tick would rewrite state.json just as often.
      gameEvenings: db.prepare(
        `WITH per AS (
           SELECT date(s.started_at / 1000, 'unixepoch', 'localtime') AS day,
                  s.ended_at - s.started_at AS ms,
                  (SELECT COUNT(*) FROM unlock u WHERE u.session_id = s.id) AS unlocks,
                  (SELECT COALESCE(SUM(points), 0) FROM unlock u WHERE u.session_id = s.id) AS points
             FROM session s WHERE s.game_id = ? AND s.ended_at IS NOT NULL)
         SELECT day, COUNT(*) AS sessions, SUM(ms) AS ms, SUM(unlocks) AS unlocks, SUM(points) AS points
           FROM per GROUP BY day ORDER BY day DESC LIMIT ?`,
      ),
      bestAll: db.prepare(
        `SELECT MIN(a.value_ms) AS low, MAX(a.value_ms) AS high
           FROM attempt a JOIN session s ON s.id = a.session_id
          WHERE s.game_id = ? AND a.leaderboard_id = ?
            AND a.outcome = 'submitted' AND a.value_ms IS NOT NULL`,
      ),
      insertSuggestion: db.prepare(
        `INSERT INTO suggestion (session_id, achievement_id, shown_at) VALUES (?, ?, ?)`,
      ),
      hideSuggestion: db.prepare(`UPDATE suggestion SET hidden_at = ? WHERE id = ? AND hidden_at IS NULL`),
      // The latest showing of that achievement in this sitting, on screen or gone
      // less than the grace ago: one unlock credits one suggestion.
      suggestionUnlocked: db.prepare(
        `UPDATE suggestion SET unlocked_at = ?
          WHERE id = (SELECT id FROM suggestion
                       WHERE session_id = ? AND achievement_id = ? AND unlocked_at IS NULL
                         AND (hidden_at IS NULL OR ? - hidden_at <= ?)
                       ORDER BY id DESC LIMIT 1)`,
      ),
      deleteSessionSuggestions: db.prepare(`DELETE FROM suggestion WHERE session_id = ?`),
      suggestionsSince: db.prepare(
        `SELECT shown_at AS shownAt, unlocked_at AS unlockedAt FROM suggestion WHERE shown_at >= ?`,
      ),
    };

    this.statements.endDangling.run();
  }

  /**
   * Open the database at `path`, creating its directory.
   *
   * Throws if the file cannot be opened -- a read-only state directory, a
   * corrupt file. The caller decides that history is optional; this function
   * does not decide it for them by returning a silently inert object.
   */
  static open(path: string): History {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    // WAL keeps a write from blocking the panel's reads, and NORMAL trades an
    // fsync per commit for one per checkpoint. The worst case is losing the last
    // few seconds of a session log after a power cut, which is the right trade
    // for a file whose entire content is a convenience.
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    return new History(db);
  }

  /** Begin a session, closing any previous one at the same instant. */
  startSession(info: SessionInfo, now = Date.now()): void {
    this.endSession(now);
    const result = this.statements.insertSession.run(
      now,
      info.gameId,
      info.system,
      info.game,
      info.hardcore ? 1 : 0,
    );
    this.sessionId = Number(result.lastInsertRowid);
    this.sessionStartedAt = now;
    this.sessionGameId = info.gameId;
    this.sessionTitled = false;
    this.boardCache.clear();
    this.totalsCache = null;
    this.totalsByGame = null;
    this.eveningsByGame = null;
    this.lastTimeByGame = undefined;
    this.overviewCache = null;
  }

  /**
   * Attach the RA game id once it is known.
   *
   * A session starts the instant RetroArch loads content, which is up to a couple
   * of minutes before RA agrees on which game that is. Recording the id we held
   * at that moment would label the session with the *previous* game, so the
   * column starts null and is filled in exactly once.
   */
  noteSessionGame(gameId: number): void {
    if (this.sessionId === null) return;
    this.statements.setSessionGame.run(gameId, this.sessionId);
    this.sessionGameId = gameId;
    this.totalsByGame = null;
    this.eveningsByGame = null;
    this.lastTimeByGame = undefined;
    this.overviewCache = null;
    this.boardCache.clear();
  }
  /**
   * Record the game's RA title for the open session, once. The session row
   * only has the content's file name, which reads poorly in an overview.
   */
  noteSessionTitle(title: string): void {
    if (this.sessionId === null || this.sessionTitled || title === "") return;
    this.statements.setSessionTitle.run(title, this.sessionId);
    this.sessionTitled = true;
  }

  /**
   * File the open session under a family: content RA does not know, kept for
   * the overview. See src/family.ts.
   */
  noteSessionFamily(family: string): void {
    if (this.sessionId === null) return;
    this.statements.setSessionFamily.run(family, this.sessionId);
    this.overviewCache = null;
  }

  /**
   * Where the latest finished sitting of the open session's game ended, by the
   * rich presence it last showed: "you were in Turtle Rock, 3 days ago".
   * Memoised like `gameTotals`. Null without one, or before the game is known.
   */
  lastTime(): LastTime | null {
    if (this.sessionId === null || this.sessionGameId === null) return null;
    if (this.lastTimeByGame === undefined) {
      const row = this.statements.lastTime.get(this.sessionGameId, this.sessionId) as
        | { presence: string; endedAt: number }
        | undefined;
      this.lastTimeByGame = row ? { presence: row.presence, endedAt: Number(row.endedAt) } : null;
    }
    return this.lastTimeByGame;
  }


  /**
   * This game across every sitting: how many evenings, and how long in total.
   *
   * Memoised: it is read on every publish and only moves when a session opens,
   * closes or is told its game. Null before the open session knows its game.
   */
  gameTotals(): GameTotals | null {
    if (this.sessionId === null || this.sessionGameId === null) return null;
    if (!this.totalsByGame) {
      const row = this.statements.gameTotals.get(this.sessionGameId) as
        | { evenings: number; past: number }
        | undefined;
      this.totalsByGame = { evenings: Number(row?.evenings ?? 0), pastMs: Number(row?.past ?? 0) };
    }
    return this.totalsByGame;
  }

  /**
   * Close the open session. `presence` is the rich presence it last showed --
   * where the player stopped -- for the next sitting's "last time"; null when
   * the daemon cannot vouch it describes this session's game.
   */
  endSession(now = Date.now(), presence: string | null = null): void {
    if (this.sessionId === null) return;
    this.suggestionHidden(now);
    this.statements.endSession.run(now, this.sessionId);
    if (presence) this.statements.setLastPresence.run(presence, this.sessionId);
    this.sessionId = null;
    this.sessionGameId = null;
    this.boardCache.clear();
    this.totalsCache = null;
    this.totalsByGame = null;
    this.eveningsByGame = null;
    this.lastTimeByGame = undefined;
    this.overviewCache = null;
  }

  /**
   * Forget the open session as if it had never been recorded.
   *
   * For content RetroAchievements does not know: rcheevos says so a second or
   * two after the load, by which time the session is already open. Such a
   * sitting has no game id, so no figure read from this log can use it, and
   * kept it only fills the table -- a randomizer tested for a minute was three
   * rows in one afternoon. Nothing can have been earned on it, but anything
   * attached goes too, in one transaction, so the foreign keys never trip.
   */
  discardSession(): void {
    if (this.sessionId === null) return;
    const id = this.sessionId;
    this.db.exec("BEGIN");
    try {
      this.statements.deleteSessionAttempts.run(id);
      this.statements.deleteSessionUnlocks.run(id);
      this.statements.deleteSessionSuggestions.run(id);
      this.statements.deleteSession.run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.sessionId = null;
    this.sessionGameId = null;
    this.openSuggestion = null;
    this.suggestionCache = null;
    this.boardCache.clear();
    this.totalsCache = null;
    this.totalsByGame = null;
    this.eveningsByGame = null;
    this.lastTimeByGame = undefined;
    this.overviewCache = null;
  }

  /**
   * Record an unlock, once.
   *
   * Both the log tap and the server payload report the same unlock, seconds or
   * minutes apart; the primary key makes the second one a no-op rather than a
   * duplicate that would double the session's point total.
   */
  /**
   * Remember where RetroArch saved the picture of an unlock in this session. A
   * no-op for an unlock this session did not record -- an achievement earned
   * in an earlier sitting keeps no picture here.
   *
   * True when it followed an "À faire maintenant" suggestion of it: see
   * `suggestionShown`.
   */
  noteScreenshot(achievementId: number, path: string): void {
    if (this.sessionId === null) return;
    this.statements.setScreenshot.run(path, this.sessionId, achievementId);
  }

  recordUnlock(
    unlock: { achievementId: number; points: number; hardcore: boolean },
    at = Date.now(),
  ): boolean {
    if (this.sessionId === null) return false;
    const result = this.statements.insertUnlock.run(
      this.sessionId,
      unlock.achievementId,
      at,
      unlock.points,
      unlock.hardcore ? 1 : 0,
    );
    if (result.changes > 0) {
      this.totalsCache = null;
      this.overviewCache = null;
      const credited = this.statements.suggestionUnlocked.run(
        at, this.sessionId, unlock.achievementId, at, SUGGESTION_GRACE_MS,
      );
      if (credited.changes > 0) {
        this.suggestionCache = null;
        return true;
      }
    }
    return false;
  }

  /**
   * "À faire maintenant" put an achievement on screen. One row per showing:
   * the same achievement suggested twice in a sitting is two rows, and an
   * unlock credits the latest. See src/next-step.ts.
   */
  suggestionShown(achievementId: number, now = Date.now()): void {
    if (this.sessionId === null) return;
    this.suggestionHidden(now);
    const result = this.statements.insertSuggestion.run(this.sessionId, achievementId, now);
    this.openSuggestion = Number(result.lastInsertRowid);
    this.suggestionCache = null;
  }

  /** The suggestion on screen went: another came, the radar lost it, the sitting ended. */
  suggestionHidden(now = Date.now()): void {
    if (this.openSuggestion === null) return;
    this.statements.hideSuggestion.run(now, this.openSuggestion);
    this.openSuggestion = null;
  }

  /**
   * The last 30 days of suggestions: how many showed, how many the unlock
   * followed, and the median delay. Memoised until a suggestion or an unlock
   * changes it, and for ten minutes at most, so the window slides.
   */
  suggestionStats(now = Date.now()): SuggestionStats {
    if (this.suggestionCache && now - this.suggestionCache.at < 10 * 60_000) return this.suggestionCache.value;
    const rows = this.statements.suggestionsSince.all(now - 30 * 24 * 60 * 60_000) as {
      shownAt: number; unlockedAt: number | null;
    }[];
    const delays = rows
      .filter((r) => r.unlockedAt !== null)
      .map((r) => Number(r.unlockedAt) - Number(r.shownAt))
      .sort((a, b) => a - b);
    const value = { shown: rows.length, hits: delays.length, medianMs: delays.length > 0 ? median(delays) : null };
    this.suggestionCache = { at: now, value };
    return value;
  }

  attemptStarted(leaderboardId: number, now = Date.now()): void {
    if (this.sessionId === null) return;
    this.statements.insertAttempt.run(this.sessionId, leaderboardId, now);
    this.boardCache.delete(leaderboardId);
  }

  /**
   * An attempt ended, either cancelled or submitted.
   *
   * `value` is RA's own figure and `valueMs` the same thing in milliseconds when
   * the board measures time; a cancelled attempt carries neither, because there
   * is no result to record -- only the fact that you tried.
   */
  attemptClosed(
    leaderboardId: number,
    outcome: Exclude<AttemptOutcome, "started">,
    result: { value: number | null; valueMs: number | null; formatted: string | null },
    now = Date.now(),
  ): void {
    if (this.sessionId === null) return;
    this.statements.closeAttempt.run(
      now,
      outcome,
      result.value,
      result.valueMs,
      result.formatted,
      this.sessionId,
      leaderboardId,
    );
    this.boardCache.delete(leaderboardId);
  }

  /**
   * Aggregates for one leaderboard in the current session.
   *
   * Read on every publish, so it is memoised: the underlying query only becomes
   * stale when an attempt opens or closes, and both of those invalidate the
   * entry rather than letting the 250 ms loop pay for a query it cannot change.
   */
  statsFor(leaderboardId: number, lowerIsBetter = true): LeaderboardStats {
    if (this.sessionId === null) return NO_LEADERBOARD_STATS;

    const cached = this.boardCache.get(leaderboardId);
    if (cached) return cached;

    const attempts = Number(
      (this.statements.countAttempts.get(this.sessionId, leaderboardId) as
        | { n: number }
        | undefined)?.n ?? 0,
    );

    // Already sorted ascending by the query, so the median is an index and the
    // best is whichever end of the array the board counts as an improvement.
    const times = (
      this.statements.submittedValues.all(this.sessionId, leaderboardId) as {
        value_ms: number;
      }[]
    ).map((row) => Number(row.value_ms));

    const recent = (
      this.statements.recentValues.all(
        this.sessionId,
        leaderboardId,
        RECENT_ATTEMPTS,
      ) as { value: number }[]
    )
      .map((row) => Number(row.value))
      .reverse();

    const all =
      this.sessionGameId === null
        ? undefined
        : (this.statements.bestAll.get(this.sessionGameId, leaderboardId) as
            | { low: number | null; high: number | null }
            | undefined);
    const bestAll = lowerIsBetter ? all?.low : all?.high;

    const stats: LeaderboardStats = {
      attempts,
      bestMs: times.length === 0 ? null : (lowerIsBetter ? times[0]! : times.at(-1)!),
      bestAllMs: bestAll === null || bestAll === undefined ? null : Number(bestAll),
      // One result is a reading, not a distribution: publishing it as a median
      // would put an authoritative-looking figure next to the run that produced
      // it and say nothing the figure itself did not already say.
      medianMs: times.length < 2 ? null : median(times),
      recent,
    };

    this.boardCache.set(leaderboardId, stats);
    return stats;
  }

  /**
   * This game, evening by evening, newest first: the dashboard's table. Finished
   * sittings only -- see the statement. Memoised with `gameTotals`.
   */
  /**
   * The last 7 and 30 days across every game: time played, evenings, unlocks
   * and points, and each game's share. Finished sittings only, like the
   * evenings -- an open sitting's time grows every tick. Memoised: recomputed
   * when a session opens or closes, an unlock lands, or ten minutes pass (the
   * window slides, so a value cannot be kept forever).
   */
  overview(now = Date.now()): Overview {
    if (this.overviewCache && now - this.overviewCache.at < 10 * 60_000) return this.overviewCache.value;
    const DAY = 24 * 60 * 60_000;
    const rows = (this.statements.finishedSince.all(now - 30 * DAY) as {
      gameId: number | null; game: string; title: string | null; family: string | null; startedAt: number; ms: number; unlocks: number; points: number;
    }[]).map((r) => ({ ...r, startedAt: Number(r.startedAt), ms: Number(r.ms), unlocks: Number(r.unlocks), points: Number(r.points) }));
    const period = (since: number): OverviewPeriod => {
      const within = rows.filter((r) => r.startedAt >= since);
      const days = new Set(within.map((r) => new Date(r.startedAt).toDateString()));
      const byGame = new Map<string, OverviewGame>();
      for (const r of within) {
        // Content RA does not know goes under its family ("alttpr · hors RA"):
        // every seed is a different file, and one line per seed would bury the rest.
        const key = r.gameId !== null ? `id:${r.gameId}` : `family:${r.family ?? r.game}`;
        const fallback = r.gameId !== null ? r.game : `${r.family ?? r.game} · hors RA`;
        const entry = byGame.get(key) ?? { title: fallback, ms: 0, unlocks: 0, points: 0 };
        // RA's title when a sitting of the game recorded one; the file name otherwise.
        if (r.title && r.gameId !== null) entry.title = r.title;
        entry.ms += r.ms;
        entry.unlocks += r.unlocks;
        entry.points += r.points;
        byGame.set(key, entry);
      }
      const games = [...byGame.values()].sort((a, b) => b.ms - a.ms);
      return {
        ms: games.reduce((sum, g) => sum + g.ms, 0),
        evenings: days.size,
        unlocks: games.reduce((sum, g) => sum + g.unlocks, 0),
        points: games.reduce((sum, g) => sum + g.points, 0),
        games,
      };
    };
    const value = { week: period(now - 7 * DAY), month: period(now - 30 * DAY) };
    this.overviewCache = { at: now, value };
    return value;
  }

  gameEvenings(limit = 30): GameEvening[] {
    if (this.sessionId === null || this.sessionGameId === null) return [];
    if (!this.eveningsByGame) {
      this.eveningsByGame = (this.statements.gameEvenings.all(this.sessionGameId, limit) as {
        day: string;
        sessions: number;
        ms: number;
        unlocks: number;
        points: number;
      }[]).map((row) => ({
        day: String(row.day),
        sessions: Number(row.sessions),
        ms: Number(row.ms),
        unlocks: Number(row.unlocks),
        points: Number(row.points),
      }));
    }
    return this.eveningsByGame;
  }

  /** This session's unlocks, oldest first, for the end-of-session recap. */
  sessionUnlocks(): SessionUnlock[] {
    if (this.sessionId === null) return [];
    return (this.statements.sessionUnlocks.all(this.sessionId) as {
      achievement_id: number;
      points: number;
      hardcore: number;
      at: number;
      screenshot: string | null;
    }[]).map((row) => ({
      achievementId: Number(row.achievement_id),
      points: Number(row.points),
      hardcore: Number(row.hardcore) === 1,
      at: Number(row.at),
      screenshot: row.screenshot ?? null,
    }));
  }

  /** Leaderboards this session made any attempt at, in the order first tried. */
  sessionBoards(): number[] {
    if (this.sessionId === null) return [];
    return (this.statements.sessionBoards.all(this.sessionId) as { leaderboard_id: number }[]).map(
      (row) => Number(row.leaderboard_id),
    );
  }

  /** Unlocks, points and wall time for the current session. */
  sessionStats(now = Date.now()): SessionStats {
    if (this.sessionId === null) return NO_SESSION_STATS;

    if (!this.totalsCache) {
      const row = this.statements.sessionTotals.get(this.sessionId) as
        | { unlocks: number; points: number }
        | undefined;
      this.totalsCache = {
        unlocks: Number(row?.unlocks ?? 0),
        points: Number(row?.points ?? 0),
      };
    }

    // Elapsed time is arithmetic on a number we already hold, so it stays out of
    // the memo: caching it would mean either a stale clock or no memo at all.
    return { ...this.totalsCache, elapsedMs: Math.max(0, now - this.sessionStartedAt) };
  }

  /**
   * Write a consistent copy of the whole database to `path`, which must not
   * exist. `VACUUM INTO` reads through the WAL, so writes not yet checkpointed
   * are in the copy -- which a plain file copy does not guarantee. See
   * `src/backup.ts`.
   */
  backupTo(path: string): void {
    this.db.prepare("VACUUM INTO ?").run(path);
  }

  close(now = Date.now(), presence: string | null = null): void {
    this.endSession(now, presence);
    this.db.close();
  }
}

/** Lower median of an ascending array. `xs` must hold at least one value. */
function median(xs: number[]): number {
  const middle = Math.floor(xs.length / 2);
  return xs.length % 2 === 1 ? xs[middle]! : Math.round((xs[middle - 1]! + xs[middle]!) / 2);
}

/**
 * Bring a database up to the current schema.
 *
 * Every migration runs inside one transaction with its own version bump, so an
 * interrupted upgrade leaves the database on the last complete revision rather
 * than half-way through one.
 */
function migrate(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`);
  const row = db.prepare(`SELECT MAX(version) AS version FROM schema_version`).get() as
    | { version: number | null }
    | undefined;
  const current = Number(row?.version ?? 0);

  for (let version = current; version < MIGRATIONS.length; version += 1) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[version]!);
      db.prepare(`INSERT INTO schema_version (version) VALUES (?)`).run(version + 1);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
