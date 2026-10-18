import { awardOf } from "./award.ts";
import type { Config } from "./config.ts";
import type { GameData } from "./game-data.ts";
import { NO_SESSION_STATS, type History } from "./history.ts";
import type { LiveLayer } from "./live.ts";
import { NO_MISSABLES, toHudMissables } from "./missables.ts";
import { remainingToMaster, shareAtLeast } from "./placement.ts";
import { parseRaDate, type UserSummary } from "./ra-api.ts";
import type { RetroArchStatus } from "./retroarch.ts";
import { syncVerdict, type Session } from "./session.ts";
import {
  applyPendingUnlocks,
  SCHEMA_VERSION,
  toHudState,
  withGameFromProgress,
  type HudConsole,
  type HudGameAchievement,
  type HudOnThisGame,
  type HudRecap,
  type HudState,
  type HudWeekly,
} from "./state.ts";
import type { Suppression } from "./suppression.ts";
import type { BudgetSnapshot } from "./request-budget.ts";

/**
 * Assembling the `HudState` the daemon publishes, from everything it holds.
 *
 * This lived in `main.ts`, reading a dozen module variables, so the one
 * function that decides what the panel shows could not be called from a test.
 * Here every input is a field of `StateInputs`, gathered by the daemon at the
 * moment it publishes, and nothing is read from anywhere else -- not even the
 * clock.
 */

/** The live layer as the assembly reads it: three queries, no control. */
export type LiveView = Pick<LiveLayer, "placesFor" | "reading" | "boardsTable">;

export type StateInputs = {
  config: Config;
  now: number;
  status: RetroArchStatus;
  /** RA's latest user summary; null before the first one. */
  summary: UserSummary | null;
  session: Session | null;
  /** The RA id rcheevos identified the loaded content as, or null. */
  identifiedId: number | null;
  /** The session's mode and where it was read; see `sessionMode` in main.ts. */
  mode: { hardcore: boolean | null; source: "log" | "retroarch-config" };
  game: GameData;
  history: Pick<History, "sessionStats" | "gameTotals" | "gameEvenings" | "lastTime" | "overview" | "suggestionStats"> | null;
  live: LiveView;
  consoles: HudConsole[];
  weekly: HudWeekly | null;
  /** RetroArch's picture of the latest unlock, once found. */
  capture: { achievementId: number; url: string } | null;
  logTap: boolean;
  apiFailing: boolean;
  /** The last state published, which the hidden state is built from. */
  previous: HudState | null;
  /** The finished sitting's recap while it is held. */
  recap: HudRecap | null;
  /** The last snapshot of the request budget; see `src/request-budget.ts`. */
  requests: BudgetSnapshot | null;
};

/**
 * Fallback when RetroArch's command interface is off: treat a recent rich
 * presence as proof of play. RetroArch pushes it every ~2 min while a game runs
 * and stops in the menus, so a stale timestamp is a reliable "not playing" --
 * just far slower to react than the UDP answer.
 */
function richPresenceLooksLive(i: StateInputs): boolean {
  if (!i.summary) return false;
  const at = parseRaDate(i.summary.RichPresenceMsgDate);
  if (!at) return false;
  return i.now - at.getTime() <= i.config.richPresenceFreshnessMs;
}

export function emptyState(i: StateInputs, retroarchRunning: boolean): HudState {
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: new Date(i.now).toISOString(),
    retroarchRunning,
    contentLoaded: false,
    detection: "none",
    session: null,
    syncing: false,
    suppressed: null,
    stale: false,
    hardcore: i.mode.hardcore ?? false,
    hardcoreSource: i.mode.hardcore === null ? "unlock-heuristic" : i.mode.source,
    profile: {
      user: i.config.username,
      totalPoints: 0,
      rank: null,
      rankTotal: null,
      topPct: null,
      avatarUrl: null,
      url: `https://retroachievements.org/user/${i.config.username}`,
    },
    game: null,
    progress: null,
    recent: [],
    achievements: [],
    consoles: i.consoles,
    trackers: [],
    leaderboards: [],
    challenges: [],
    here: null,
    missables: NO_MISSABLES,
    memory: { available: false, reason: null },
    paused: false,
    richPresenceFallback: null,
    logTap: i.logTap,
    latestCapture: null,
    recap: null,
    onThisGame: null,
    boards: [],
    subsets: [],
    weekly: i.weekly,
    award: null,
    overview: i.history?.overview(i.now) ?? null,
    requests: i.requests,
    suggestions: i.history?.suggestionStats(i.now) ?? null,
    // Decided by the step gate at publishing (src/next-step.ts), never here.
    next: null,
  };
}

function lastTimeOf(last: { presence: string; endedAt: number } | null): HudOnThisGame["lastTime"] {
  return last ? { presence: last.presence, endedAt: new Date(last.endedAt).toISOString() } : null;
}

/** This game across sittings and players; see `HudOnThisGame`. */
function onThisGame(
  i: StateInputs,
  gameId: number,
  achievements: HudGameAchievement[],
  missables: HudState["missables"],
  hardcore: boolean,
): HudOnThisGame {
  const { game, history } = i;
  const totals = history?.gameTotals() ?? null;
  const here = game.placement && game.placement.gameId === gameId ? game.placement : null;
  // The core set's figures: RA's distribution and median clock know nothing of subsets.
  const core = achievements.filter((a) => a.set === null);
  const earned = core.filter((a) => a.unlocked && (!hardcore || a.hardcore)).length;
  return {
    evenings: totals?.evenings ?? null,
    pastMs: totals?.pastMs ?? null,
    rank: here?.rank?.rank ?? null,
    players: game.progress?.ID === gameId ? (game.progress.NumDistinctPlayers ?? null) : null,
    share: here ? shareAtLeast(here.distribution, earned) : null,
    remainingSeconds: remainingToMaster(
      game.progression?.MedianTimeToMaster ?? null,
      missables.positionSeconds,
      core.length - earned,
    ),
    byEvening: history?.gameEvenings() ?? [],
    lastTime: lastTimeOf(history?.lastTime() ?? null),
  };
}

export function hiddenState(i: StateInputs, retroarchRunning: boolean): HudState {
  if (i.previous) {
    return {
      ...i.previous,
      updatedAt: new Date(i.now).toISOString(),
      retroarchRunning,
      contentLoaded: false,
      session: null,
      syncing: false,
      suppressed: null,
      // Everything below is read from emulated RAM that no longer exists.
      // Carrying it over would leave the state file asserting a chest counter
      // and a running boss timer for a game that has been closed.
      trackers: [],
      leaderboards: [],
      challenges: [],
      // The radar describes a run in progress. With no game loaded there is no
      // run, and a warning about a door you may already have walked past is
      // exactly the kind of stale claim the rest of this block exists to avoid.
      missables: NO_MISSABLES,
      // What is within reach describes emulated RAM that is no longer being
      // emulated -- and with the recap holding the panel up, it would show.
      here: null,
      memory: { available: false, reason: "no game loaded" },
      paused: false,
      richPresenceFallback: null,
      logTap: i.logTap,
      recap: i.recap,
    };
  }
  return emptyState(i, retroarchRunning);
}

/**
 * A loaded game RetroAchievements has nothing for: hidden, as in the menus.
 *
 * Built on the hidden state so the profile and library breakdown survive, with
 * every game field cleared: whatever RA's summary says still describes the
 * previous game, and the state file must not claim otherwise.
 */
export function suppressedState(
  i: StateInputs,
  status: Extract<RetroArchStatus, { kind: "playing" }>,
  reason: Suppression,
): HudState {
  return {
    ...hiddenState(i, true),
    contentLoaded: true,
    detection: "command-interface",
    session: i.session
      ? {
          system: status.system,
          game: status.game,
          startedAt: i.session.startedAt.toISOString(),
          stats: i.history?.sessionStats() ?? NO_SESSION_STATS,
        }
      : null,
    suppressed: reason,
    award: null,
    game: null,
    progress: null,
    recent: [],
    achievements: [],
  };
}

/** The state while RetroArch runs: RA's view, the merged list, and what RAM says. */
export function buildState(i: StateInputs): HudState {
  const { config, game, live, session, status, summary } = i;
  const playing = status.kind === "playing";
  const contentLoaded = playing || richPresenceLooksLive(i);
  const detection: HudState["detection"] = playing
    ? "command-interface"
    : "rich-presence-freshness";

  if (!summary) return emptyState(i, true);

  // RA lags a game change; see `syncVerdict` for how its catching up is judged.
  const { payload, syncing } = syncVerdict({
    summary,
    session,
    status,
    identifiedId: i.identifiedId,
    gameProgress: game.progress,
    contentLoaded,
  });

  const fromSummary = toHudState(summary, config, {
    retroarchRunning: true,
    contentLoaded,
    detection,
    session:
      playing && session
        ? {
            system: status.system,
            game: status.game,
            startedAt: session.startedAt.toISOString(),
            // Memoised in `src/history.ts`; only the elapsed figure is computed
            // here, and it is one subtraction.
            stats: i.history?.sessionStats() ?? NO_SESSION_STATS,
          }
        : null,
    syncing,
    hardcore: i.mode.hardcore,
    hardcoreSource: i.mode.source,
  });
  const state = payload
    ? withGameFromProgress(fromSummary, payload, game.achievements, config.recentCount)
    : fromSummary;

  // Only attach the achievement list when it belongs to the game on screen,
  // otherwise a game change would briefly show the previous game's list.
  const listIsCurrent = state.game !== null && state.game.id === game.achievementsGameId;
  const achievements = listIsCurrent ? game.all() : [];

  // Overlay the unlocks RetroArch has announced but RA has not confirmed. The
  // pending entries describe the game whose list we are holding, so they only
  // apply when that list is the current one.
  const merged = listIsCurrent
    ? applyPendingUnlocks(achievements, state.recent, state.progress, game.pending, config.recentCount)
    : { achievements, recent: state.recent, progress: state.progress };

  // Rooms, from the set's own place selector -- the web API knows nothing about
  // them. Only for the set the live layer has loaded, which `placesFor` checks.
  const places = live.placesFor(game.achievementsGameId);
  const placed =
    places.size > 0
      ? merged.achievements.map((a) => ({ ...a, places: places.get(a.id) ?? [] }))
      : merged.achievements;

  // Everything computed from emulated RAM. Rich presence only replaces the
  // server's copy when the local evaluator actually produced one, so a game with
  // no script, an unreadable core or a distrusted address space all degrade to
  // exactly the behaviour that existed before this layer.
  const reading = live.reading(placed, state.hardcore);

  // The core set's medians: a subset's rows have none and would only count as
  // missables the radar can never place.
  const missables = listIsCurrent
    ? toHudMissables(placed.filter((a) => a.set === null), game.progression, state.hardcore)
    : NO_MISSABLES;

  const withList: HudState = {
    ...state,
    achievements: placed,
    recent: merged.recent,
    progress: merged.progress,
    consoles: i.consoles,
    trackers: reading.trackers,
    leaderboards: reading.leaderboards,
    challenges: reading.challenges,
    here: reading.here,
    // Computed from the merged list, so an unlock RetroArch has announced but RA
    // has not confirmed already counts towards your position on the clock.
    missables,
    onThisGame:
      listIsCurrent && state.game?.id != null
        ? onThisGame(i, state.game.id, placed, missables, state.hardcore)
        : null,
    // The live layer's boards, only when it describes the game on screen.
    boards: session?.liveGameId != null && session.liveGameId === state.game?.id ? live.boardsTable() : [],
    subsets: listIsCurrent ? game.subsets.summary(placed, state.hardcore) : [],
    weekly: i.weekly,
    award: listIsCurrent ? awardOf(placed.filter((a) => a.set === null), state.hardcore) : null,
    overview: i.history?.overview(i.now) ?? null,
    requests: i.requests,
    suggestions: i.history?.suggestionStats(i.now) ?? null,
    // Decided by the step gate at publishing (src/next-step.ts), never here.
    next: null,
    memory: reading.memory,
    paused: status.kind === "playing" && status.paused,
    richPresenceFallback: reading.richPresenceFallback,
    logTap: i.logTap,
    latestCapture: i.capture,
    // A game is loaded: the last one's recap has nothing more to say.
    recap: null,
    game:
      state.game && reading.richPresence !== null
        ? {
            ...state.game,
            richPresence: reading.richPresence,
            // When the string changed, not when it was last recomputed. The
            // live fingerprint keys off the text alone, so this is no longer
            // load-bearing -- but a timestamp that claims a freshness it does
            // not have is still a lie the panel would repeat.
            richPresenceAt: new Date(reading.richPresenceAt ?? i.now).toISOString(),
            richPresenceSource: "local",
          }
        : state.game,
  };
  return i.apiFailing ? { ...withList, stale: true } : withList;
}
