/**
 * One loaded piece of content, from the tick that sees it load to the tick that
 * sees it go.
 *
 * Everything here describes *this* session and nothing else, so a new session
 * starts from a fresh object rather than from a list of fields to reset. That
 * list existed twice in `main.ts` -- once for leaving to the menu, once for
 * loading new content -- the two had already drifted apart, and the previous
 * game's state leaking into the next one is a bug this project has shipped.
 *
 * What is *not* here is deliberate; see `GameData` in `src/game-data.ts`.
 */

import { parseRaDate, type GameProgress, type UserSummary } from "./ra-api.ts";
import type { RetroArchStatus } from "./retroarch.ts";
import type { HudState } from "./state.ts";
import type { Suppression } from "./suppression.ts";
import { titlesLikelyMatch } from "./titles.ts";

export type Session = {
  /** `system/game` as `GET_STATUS` reports it; a different key is a new session. */
  readonly key: string;
  readonly startedAt: Date;
  /**
   * Which game RA was reporting when this session began. While RA still reports
   * that same id, it has not registered the new game yet and everything it says
   * describes the *previous* one.
   */
  readonly gameIdBefore: number | null;
  /**
   * RA's id for this content, as rcheevos announced it in the log. Latched: when
   * RetroArch shuts down, rcheevos logs "Unloading game" a moment before the
   * command interface stops reporting the content, and the log's verdict goes
   * back to unknown. The identification still holds for this session's content;
   * dropping it there sent the daemon back to the summary, which on a game RA
   * had not registered yet described the previous one, flashing "syncing".
   */
  identifiedId: number | null;
  /**
   * The content's RA hash from the same log line, latched with it. It is what
   * names the content's subsets (`fetchSubsets`); null without the log tap.
   */
  identifiedHash: string | null;
  /** The RA game the live layer was set up for, once known. */
  liveGameId: number | null;
  /**
   * RA answered for this session's game with an empty set. Latched for the
   * session: a set does not grow mid-session, and rcheevos would not load one
   * that did.
   */
  setIsEmpty: boolean;
  /**
   * Last suppression decided: holds an unknown-ROM verdict for the session, and
   * notices the identification grace running out.
   */
  suppression: Suppression | null;
  /**
   * Leaderboard standings owed for the loaded game: when, and how many tries in.
   *
   * Deferred rather than fetched with the game. A game load already fires the
   * summary, the counters, the set and the medians at once, and the standings'
   * two requests on top were the ones RA answered 429 to -- three times in a week,
   * each at a session start. Nothing needs them that early: they decorate a
   * leaderboard clock, and an attempt rarely starts in a game's first seconds.
   */
  standingsDue: Owed | null;
  /**
   * Your rank and the distribution of achievements on this game: owed once per
   * game, later still than the standings, for the same reason -- RA answers a
   * burst of requests at a game load with 429.
   */
  placementDue: Owed | null;
  /**
   * RetroArch was started by a tool with `--appendconfig`, not by the player:
   * the sitting is dropped from the log when it closes. See src/retroarch-process.ts.
   */
  testLaunch: boolean;
};

/** A per-game fetch owed for later: which game, when, and how many tries in. See src/owed.ts. */
export type Owed = { gameId: number; at: number; attempt: number };

export function newSession(key: string, startedAt: Date, gameIdBefore: number | null): Session {
  return {
    key,
    startedAt,
    gameIdBefore,
    identifiedId: null,
    identifiedHash: null,
    liveGameId: null,
    setIsEmpty: false,
    suppression: null,
    standingsDue: null,
    placementDue: null,
    testLaunch: false,
  };
}

export type SyncInput = {
  summary: UserSummary;
  session: Session | null;
  status: RetroArchStatus;
  /** rcheevos' id for the loaded content, from the log; null without one. */
  identifiedId: number | null;
  /** The game's own payload, fetched by that id before the summary names it. */
  gameProgress: GameProgress | null;
  contentLoaded: boolean;
};

export type SyncVerdict = {
  /** Whether the summary describes the game loaded now. */
  raIsCaughtUp: boolean;
  /** The game's own payload to describe it with while the summary lags, if any. */
  payload: GameProgress | null;
  /** Nothing yet describes the loaded game: the panel shows its placeholder. */
  syncing: boolean;
};

/**
 * Whether RA has caught up with a game change, and what describes the game
 * until it has.
 *
 * Without the log, two independent signals say it has caught up, either one
 * enough: `LastGameID` moved off the game it reported when this session began,
 * or its rich presence timestamp is newer than the session start. When the
 * daemon starts with no prior data there is no id baseline at all, so the
 * timestamp carries the decision on its own -- getting that case wrong left the
 * panel showing the *previous* game as if it were current, with no retry until
 * the next full interval. The decisive signal, though, is RA's title matching
 * the ROM RetroArch has loaded.
 *
 * rcheevos' id, when the log has one for this content, settles it outright: the
 * summary is current exactly when it names that game. Until it does, the game's
 * own payload -- fetched by that id -- describes it instead, so the placeholder
 * lasts as long as that one request rather than until RA has registered the
 * session.
 */
export function syncVerdict(input: SyncInput): SyncVerdict {
  const { summary, session, status, identifiedId, gameProgress, contentLoaded } = input;

  const richPresenceAt = parseRaDate(summary.RichPresenceMsgDate);
  const gameIdBefore = session?.gameIdBefore ?? null;
  const idMovedOn = gameIdBefore !== null && (summary.LastGameID ?? null) !== gameIdBefore;
  const presenceIsForThisSession =
    richPresenceAt !== null && session !== null && richPresenceAt >= session.startedAt;
  const titleMatches =
    status.kind === "playing" && titlesLikelyMatch(summary.LastGame?.Title, status.game);

  const raIsCaughtUp =
    identifiedId !== null
      ? summary.LastGameID === identifiedId
      : titleMatches || idMovedOn || presenceIsForThisSession;
  const payload =
    identifiedId !== null && !raIsCaughtUp && gameProgress?.ID === identifiedId
      ? gameProgress
      : null;
  const syncing = contentLoaded && session !== null && !raIsCaughtUp && payload === null;
  return { raIsCaughtUp, payload, syncing };
}

/**
 * The RA game id, once the summary is known to describe *this* session's game.
 *
 * Read off the last published state because that is where `syncing` is decided.
 * It has to be this session's state, though: on a session's first tick the last
 * publish still describes the menu or the previous game, says `syncing: false`,
 * and `LastGameID` is still the previous game. Trusting it loaded the previous
 * game's logic against the new game's memory for as long as RA took to catch
 * up -- forever on a ROM RA does not know -- and wrote that wrong id into the
 * session log.
 */
export function caughtUpGameId(published: HudState | null, session: Session | null): number | null {
  if (!published || published.syncing || published.suppressed || !published.session) return null;
  if (!session) return null;
  if (published.session.startedAt !== session.startedAt.toISOString()) return null;
  // The game that state describes, not `LastGameID`: a state built from the
  // game's own payload is not syncing while the summary still names the
  // previous game.
  return published.game?.id ?? null;
}
