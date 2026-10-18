import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.ts";
import {
  fetchCompletionProgress,
  fetchConsoleIcons,
  fetchGameLeaderboards,
  fetchGameProgress,
  fetchGameProgression,
  fetchUserGameLeaderboards,
  fetchAchievementDistribution,
  fetchAchievementOfTheWeek,
  fetchUserProgress,
  fetchUserGameRank,
  fetchUserSummary,
  parseRaDate,
  RaApiError,
  type GameCounters,
  type GameProgress,
  type GameProgression,
  type UserGameRank,
  type UserSummary,
} from "./ra-api.ts";
import {
  NO_MISSABLES,
  readCachedProgression,
  toHudMissables,
  writeCachedProgression,
} from "./missables.ts";
import { acquireSingleInstanceLock } from "./lock.ts";
import {
  getStatus,
  readRetroarchSettings,
  type RetroarchSettings,
  type RetroArchStatus,
} from "./retroarch.ts";
import { createLogTail, resolveLogPath, verdictMatchesContent } from "./retroarch-log.ts";
import { LiveLayer } from "./live.ts";
import { mergeStandings } from "./leaderboards.ts";
import { History, NO_SESSION_STATS } from "./history.ts";
import { caughtUpGameId, newSession, syncVerdict, type Session } from "./session.ts";
import { runOwed, type OwedContext, type OwedJob } from "./owed.ts";
import { Subsets } from "./subsets.ts";
import { BACKUP_CHECK_MS, backupIfDue } from "./backup.ts";
import { readCachedWeekly, toHudWeekly, weeklyDueAt, writeCachedWeekly } from "./weekly.ts";
import { listCaptures, pickCapture } from "./captures.ts";
import { assembleRecap } from "./recap.ts";
import { remainingToMaster, shareAtLeast } from "./placement.ts";
import {
  ApiSchedule,
  CONSOLE_ICONS_POLL_MS,
  CONSOLES_POLL_MS,
  THROTTLED_BACKOFF_MS,
} from "./api-schedule.ts";
import { IDENTIFY_GRACE_MS, suppressionFor, type Suppression } from "./suppression.ts";
import { openMediaCache, type MediaCache } from "./media-cache.ts";
import {
  applyPendingUnlocks,
  liveFingerprint,
  mediaUrlsOf,
  pendingUnlockFrom,
  SCHEMA_VERSION,
  slowFingerprint,
  toHudAchievements,
  toHudConsoles,
  toHudState,
  withGameFromProgress,
  writeLiveState,
  writeSlowState,
  type HudConsole,
  type HudGameAchievement,
  type HudOnThisGame,
  type HudRecap,
  type HudState,
  type HudWeekly,
  type PendingUnlock,
} from "./state.ts";

const config = loadConfig();

/**
 * Independent cadences, each matched to how fast its source actually changes.
 *
 * The loop itself ticks fast and cheap; every job below decides for itself
 * whether it is due. Coupling them -- an earlier mistake -- left the overlay on
 * screen for up to a full minute after RetroArch closed.
 *
 *   loop      250 ms  one Date.now() comparison per job, plus one stat when the
 *                     log tap is on. This is the resolution of "instant", and
 *                     it also bounds how late a leaderboard timer can start.
 *   memory    250 ms  emulated RAM, for rich presence and progress trackers.
 *   presence    2 s   is a game loaded? The panel must vanish promptly.
 *   sentinel   15 s   cheap RA counters, only while actually playing.
 *   summary    60 s   rich presence, rank, points. RA itself only refreshes
 *                     rich presence every ~2 min, so faster buys nothing.
 *   game set   on demand -- the expensive call, spent only when something moved.
 */
const LOOP_MS = 250;
/** Memory cadence while the emulator is stopped: a heartbeat, not a poll. */
const PAUSED_MEMORY_INTERVAL_MS = 1_000;
const PRESENCE_POLL_MS = 2_000;
/** How far before a session's start an RA-stamped unlock may still belong to it. */
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
/**
 * Give up on a locally-detected unlock the server never confirms. Without this,
 * a single mis-parsed log line would leave a phantom achievement on the panel
 * until the daemon restarts.
 */
const PENDING_TTL_MS = 10 * 60_000;
/** A timestamped log rotates per RetroArch launch; re-resolve occasionally. */
const LOG_PATH_RECHECK_MS = 30_000;
/**
 * While RA is still describing the previous game, poll hard instead of waiting
 * out the normal interval: the panel is showing a "syncing" placeholder and the
 * whole point is to replace it as soon as RA catches up.
 */
const SYNCING_POLL_MS = 3_000;

let lastSummary: UserSummary | null = null;
/** The core set's web list; a subset's rows live in `subsets`. See `allAchievements`. */
let lastAchievements: HudGameAchievement[] = [];
let lastAchievementsGameId: number | null = null;
/** The payload `lastAchievements` came from: the game's header, before the summary has it. */
let lastGameProgress: GameProgress | null = null;
/**
 * Median unlock times for the current game, and the game and mode they describe.
 *
 * Held rather than refetched because they are near-static, and keyed by mode
 * because RA computes a different median for the hardcore population -- flipping
 * the emulator's mode mid-session must invalidate them, not silently reuse the
 * other population's figures.
 */
let lastProgression: GameProgression | null = null;
let lastProgressionKey: string | null = null;
let nextProgressionAllowedAt = 0;
/** A set with no progression data will not grow one this session. Ask rarely. */
const PROGRESSION_RETRY_MS = 10 * 60_000;
let lastConsoles: HudConsole[] = [];
let consoleIcons = new Map<number, string>();
let lastPublished: HudState | null = null;
let lastSlowFingerprint = "";
let lastLiveFingerprint = "";
/**
 * Local copies of RA's artwork, so the QML process never touches the network.
 *
 * Null until the cache has been opened, and null forever when it is disabled or
 * its directory is unusable -- in which case the panel simply gets the remote
 * URLs it used to get. See `src/media-cache.ts`.
 */
let mediaCache: MediaCache | null = null;
/** Set when a prefetch burst actually landed files, so the URLs are worth rewriting. */
let mediaArrived = false;
let lastMediaSize = 0;
/** When each RA call may next go out, and the shared backoff. */
const api = new ApiSchedule(config.pollIntervalMs, config.sentinelIntervalMs);
/** Set when something says the achievement set is out of date, right now. */
let gameSetWanted = false;
/**
 * Last counters the sentinel saw, to spot the moment they move.
 *
 * This and `pendingUnlocks` describe the loaded game, yet live here rather
 * than on `Session`: without the command interface there is never a session,
 * and the log tap still delivers instant unlocks. `beginSession` resets them.
 */
let lastCounters: GameCounters | null = null;
/** The loaded content's subsets: their web lists and schedule. */
const subsets = new Subsets();
/** The sentinel's last counters per subset game id. */
let lastSubsetCounters = new Map<number, GameCounters>();
let warnedAboutCommandInterface = false;

/** Presence is checked on its own cadence, so the answer has to survive ticks. */
let lastStatus: RetroArchStatus = { kind: "absent" };
let nextPresenceAt = 0;
/** Last read of retroarch.cfg, kept so a session start can act on it at once. */
let retroarchSettings: RetroarchSettings | null = null;

/** The local unlock tap. Entirely optional: null path = poll-only behaviour. */
const logTail = createLogTail();
let logPath: string | null = null;
let nextLogPathCheckAt = 0;
let loggedLogTapState = false;
/** Unlocks RetroArch announced but RA has not confirmed yet. */
let pendingUnlocks: PendingUnlock[] = [];

/**
 * Everything derived from emulated RAM: live rich presence, measured progress
 * trackers, leaderboard timers. Inert until a game is loaded and its definitions
 * have been fetched, and inert forever if RetroArch will not answer a memory
 * read -- the panel then shows exactly what it showed before this existed.
 */
/**
 * The session log, or null when it could not be opened.
 *
 * Deliberately not fatal. History is a convenience laid on top of a HUD that
 * worked without it; a read-only state directory or a corrupt file must cost the
 * player their attempt counters, not their panel.
 */
const history = openHistory();

function openHistory(): History | null {
  if (!config.history) return null;
  try {
    return History.open(config.historyPath);
  } catch (error) {
    log(`session history disabled: ${String(error)}`);
    return null;
  }
}

const live = new LiveLayer(config, undefined, history);
let nextMemoryAt = 0;
/** RetroArch's own RA credentials, needed for the Connect API. Never logged. */
let connectCredentials: { username: string; token: string } | null = null;
/**
 * Mirrors the paused flag inside the live layer's attempt tracker, which
 * survives `live.clear()`. On `Session` it would reset to false while that flag
 * stayed true, and the game loaded after one closed while paused would run its
 * leaderboard clocks frozen.
 */
let lastPausedState = false;
/**
 * Hardcore per retroarch.cfg, or null when the file could not be read. The log
 * outranks it while it describes the content on screen; see `sessionMode`.
 */
let hardcoreMode: boolean | null = null;
let running = true;

/**
 * The loaded content; null in the menus and with RetroArch closed. Without the
 * command interface no session ever starts.
 */
let session: Session | null = null;

/** How long after the live layer loads a game its standings are fetched. See `Session`. */
const STANDINGS_DELAY_MS = 10_000;
/** Placement is owed after the standings, so the two never share a burst. */
const PLACEMENT_DELAY_MS = 20_000;

/**
 * Your rank on this game and how its players' unlock counts are spread, for
 * the game it was fetched for. Near-static, so fetched once per game load.
 */
type Placement = { gameId: number; rank: UserGameRank | null; distribution: Map<number, number> };
let placement: Placement | null = null;

const owedContext: OwedContext = { current: () => session, clock: Date.now, log };

/**
 * RA's view of this game's leaderboards: the #1 on each, and the player's own
 * best and rank. Owed once per game and again after a submission. Standings
 * move on other people's schedules rather than the player's, so putting them
 * on a poll would be spending requests to watch paint dry. A game with no
 * leaderboards at all costs two small requests, once.
 */
const standingsJob: OwedJob<ReturnType<typeof mergeStandings>> = {
  key: "standingsDue",
  label: "leaderboard standings",
  fetch: async (gameId, signal) => {
    const [game, user] = await Promise.all([
      fetchGameLeaderboards(config, gameId, signal),
      fetchUserGameLeaderboards(config, gameId, signal),
    ]);
    return mergeStandings(game, user);
  },
  apply: (standings, gameId) => {
    live.setStandings(standings);
    if (standings.size > 0) log(`leaderboard standings: ${standings.size} board(s) for game ${gameId}`);
  },
};

/** Your rank and the spread of unlock counts, for "SUR CE JEU". */
const placementJob: OwedJob<Placement> = {
  key: "placementDue",
  label: "placement",
  fetch: async (gameId, signal) => {
    const rank = await fetchUserGameRank(config, gameId, signal);
    const distribution = await fetchAchievementDistribution(config, gameId, effectiveHardcore(), signal);
    return { gameId, rank, distribution };
  },
  apply: (result) => {
    placement = result;
  },
};

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * Fallback when RetroArch's command interface is off: treat a recent rich
 * presence as proof of play. RetroArch pushes it every ~2 min while a game runs
 * and stops in the menus, so a stale timestamp is a reliable "not playing" --
 * just far slower to react than the UDP answer.
 */
function richPresenceLooksLive(summary: UserSummary | null): boolean {
  if (!summary) return false;
  const at = parseRaDate(summary.RichPresenceMsgDate);
  if (!at) return false;
  return Date.now() - at.getTime() <= config.richPresenceFreshnessMs;
}

/**
 * The session's mode, and where it was read: RetroArch's log while its verdict
 * describes the content on screen -- it follows a mid-session switch within a
 * poll -- else retroarch.cfg, which RetroArch rewrites only on exit. The verdict
 * check is what keeps a log from the previous launch, still followed for up to
 * a path recheck, from speaking for this one. Null when neither says.
 */
function sessionMode(): { hardcore: boolean | null; source: "log" | "retroarch-config" } {
  const fromLog = logTail.hardcore();
  const verdict = logTail.verdict();
  if (
    fromLog !== null &&
    lastStatus.kind === "playing" &&
    verdict.kind !== "unknown" &&
    verdictMatchesContent(verdict, lastStatus.game)
  ) {
    return { hardcore: fromLog, source: "log" };
  }
  return { hardcore: hardcoreMode, source: "retroarch-config" };
}

function emptyState(retroarchRunning: boolean): HudState {
  const mode = sessionMode();
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    retroarchRunning,
    contentLoaded: false,
    detection: "none",
    session: null,
    syncing: false,
    suppressed: null,
    stale: false,
    hardcore: mode.hardcore ?? false,
    hardcoreSource: mode.hardcore === null ? "unlock-heuristic" : mode.source,
    profile: {
      user: config.username,
      totalPoints: 0,
      rank: null,
      rankTotal: null,
      topPct: null,
      avatarUrl: null,
      url: `https://retroachievements.org/user/${config.username}`,
    },
    game: null,
    progress: null,
    recent: [],
    achievements: [],
    consoles: lastConsoles,
    trackers: [],
    leaderboards: [],
    challenges: [],
    here: null,
    missables: NO_MISSABLES,
    memory: { available: false, reason: null },
    paused: false,
    richPresenceFallback: null,
    logTap: logTapActive(),
    latestCapture: null,
    recap: null,
    onThisGame: null,
    boards: [],
    subsets: [],
    weekly: weekly?.weekly ?? null,
  };
}

/**
 * The game's whole list: the core set's rows, then each subset's, when the
 * subsets in hand belong to the game the core list describes.
 */
function allAchievements(): HudGameAchievement[] {
  if (subsets.parent() !== lastAchievementsGameId) return lastAchievements;
  const extra = subsets.achievements();
  return extra.length === 0 ? lastAchievements : [...lastAchievements, ...extra];
}

/** This game across sittings and players; see `HudOnThisGame`. */
function onThisGame(
  gameId: number,
  achievements: HudGameAchievement[],
  missables: HudState["missables"],
  hardcore: boolean,
): HudOnThisGame {
  const totals = history?.gameTotals() ?? null;
  const here = placement && placement.gameId === gameId ? placement : null;
  // The core set's figures: RA's distribution and median clock know nothing of subsets.
  const core = achievements.filter((a) => a.set === null);
  const earned = core.filter((a) => a.unlocked && (!hardcore || a.hardcore)).length;
  return {
    evenings: totals?.evenings ?? null,
    pastMs: totals?.pastMs ?? null,
    rank: here?.rank?.rank ?? null,
    players: lastGameProgress?.ID === gameId ? (lastGameProgress.NumDistinctPlayers ?? null) : null,
    share: here ? shareAtLeast(here.distribution, earned) : null,
    remainingSeconds: remainingToMaster(
      lastProgression?.MedianTimeToMaster ?? null,
      missables.positionSeconds,
      core.length - earned,
    ),
    byEvening: history?.gameEvenings() ?? [],
  };
}

/** RetroArch's log is being followed; see `HudState.logTap`. */
function logTapActive(): boolean {
  return config.logTail && logPath !== null;
}

/**
 * RetroArch's picture of the latest unlock, looked up by achievement id; see
 * `src/captures.ts`. RetroArch writes the file at the moment of the unlock, a
 * beat after the log line, so a miss is retried briefly before giving up. The
 * directory is only read while a lookup is pending.
 */
let capture: { achievementId: number; url: string | null; nextCheckAt: number; giveUpAt: number } | null =
  null;
const CAPTURE_RETRY_MS = 2_000;
const CAPTURE_PATIENCE_MS = 15_000;

async function refreshCapture(latestId: number | null, now: number): Promise<void> {
  const settings = retroarchSettings;
  if (latestId === null || !settings?.autoScreenshot || !settings.screenshotDir) {
    capture = null;
    return;
  }
  if (!capture || capture.achievementId !== latestId) {
    capture = { achievementId: latestId, url: null, nextCheckAt: 0, giveUpAt: now + CAPTURE_PATIENCE_MS };
  }
  if (capture.url !== null || now < capture.nextCheckAt || now > capture.giveUpAt) return;
  capture.nextCheckAt = now + CAPTURE_RETRY_MS;

  const files = await listCaptures(settings.screenshotDir, settings.screenshotsByContent);
  const content = lastStatus.kind === "playing" ? lastStatus.game : null;
  const found = pickCapture(files, latestId, content);
  if (!found) return;
  const path = join(settings.screenshotDir, found);
  capture.url = pathToFileURL(path).href;
  // Kept for the end-of-session recap; a no-op when the unlock is not this session's.
  history?.noteScreenshot(latestId, path);
}

function hiddenState(retroarchRunning: boolean): HudState {
  if (lastPublished) {
    return {
      ...lastPublished,
      updatedAt: new Date().toISOString(),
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
      logTap: logTapActive(),
      recap: heldRecap(),
    };
  }
  return emptyState(retroarchRunning);
}

/**
 * A loaded game RetroAchievements has nothing for: hidden, as in the menus.
 *
 * Built on the hidden state so the profile and library breakdown survive, with
 * every game field cleared: whatever RA's summary says still describes the
 * previous game, and the state file must not claim otherwise.
 */
function suppressedState(
  status: Extract<RetroArchStatus, { kind: "playing" }>,
  reason: Suppression,
): HudState {
  return {
    ...hiddenState(true),
    contentLoaded: true,
    detection: "command-interface",
    session: session
      ? {
          system: status.system,
          game: status.game,
          startedAt: session.startedAt.toISOString(),
          stats: history?.sessionStats() ?? NO_SESSION_STATS,
        }
      : null,
    suppressed: reason,
    game: null,
    progress: null,
    recent: [],
    achievements: [],
  };
}

/**
 * Write whichever half of the contract actually moved.
 *
 * The two files have their own fingerprints and are written independently --
 * that separation is the whole point, see the "two files" block in
 * `src/state.ts`. Only the slow half is logged: `live.json` moves whenever the
 * player takes a hit, and a line per write would bury the journal.
 *
 * Order matters on a game change. The slow file carries the game identity the
 * panel checks `live.gameId` against, so writing the live half first would leave
 * a window where the panel sees new rows against the old identity and discards
 * them. Slow first means the worst case is one tick of missing rows, not wrong
 * ones.
 */
async function publish(state: HudState): Promise<void> {
  // Artwork the panel has not been given a local copy of yet. Deliberately not
  // awaited: a publish must never wait on a download. What lands is picked up by
  // `mediaArrived`, because the payload's URLs change without any *field* the
  // fingerprints watch having changed -- without that flag, a set's badges would
  // stay remote until the next unlock rewrote the file for other reasons.
  if (mediaCache) {
    void mediaCache.prefetch(mediaUrlsOf(state)).then(() => {
      if (mediaCache && mediaCache.size() !== lastMediaSize) mediaArrived = true;
    });
  }

  const slow = slowFingerprint(state);
  const live = liveFingerprint(state);
  const rewriteForMedia = mediaArrived;
  if (slow === lastSlowFingerprint && live === lastLiveFingerprint && !rewriteForMedia) return;

  mediaArrived = false;
  lastMediaSize = mediaCache ? mediaCache.size() : 0;
  const localise = mediaCache ? mediaCache.localise : undefined;

  if (slow !== lastSlowFingerprint || rewriteForMedia) {
    await writeSlowState(config.statePath, state, localise);
    lastSlowFingerprint = slow;
    log(
      `state: running=${state.retroarchRunning} content=${state.contentLoaded} ` +
        `(${state.detection}) game=${state.game?.title || "-"} ` +
        `progress=${state.progress ? `${state.progress.earned}/${state.progress.total}` : "-"} ` +
        `mode=${state.hardcore ? "hardcore" : "softcore"}(${state.hardcoreSource})` +
        (state.syncing ? " [syncing]" : "") +
        (state.stale ? " [stale]" : "") +
        (state.suppressed ? ` [suppressed: ${state.suppressed}]` : ""),
    );
  }

  if (live !== lastLiveFingerprint || rewriteForMedia) {
    await writeLiveState(config.livePath, state, localise);
    lastLiveFingerprint = live;
  }

  lastPublished = state;
}

function buildState(status: RetroArchStatus): HudState {
  const playing = status.kind === "playing";
  const contentLoaded = playing || richPresenceLooksLive(lastSummary);
  const detection: HudState["detection"] = playing
    ? "command-interface"
    : "rich-presence-freshness";

  if (!lastSummary) return emptyState(true);

  // RA lags a game change; see `syncVerdict` for how its catching up is judged.
  const { payload, syncing } = syncVerdict({
    summary: lastSummary,
    session,
    status,
    identifiedId: identifiedGameId(status),
    gameProgress: lastGameProgress,
    contentLoaded,
  });

  const mode = sessionMode();
  const fromSummary = toHudState(lastSummary, config, {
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
            stats: history?.sessionStats() ?? NO_SESSION_STATS,
          }
        : null,
    syncing,
    hardcore: mode.hardcore,
    hardcoreSource: mode.source,
  });
  const state = payload
    ? withGameFromProgress(fromSummary, payload, lastAchievements, config.recentCount)
    : fromSummary;

  // Only attach the achievement list when it belongs to the game on screen,
  // otherwise a game change would briefly show the previous game's list.
  const listIsCurrent = state.game !== null && state.game.id === lastAchievementsGameId;
  const achievements = listIsCurrent ? allAchievements() : [];

  // Overlay the unlocks RetroArch has announced but RA has not confirmed. The
  // pending entries describe the game whose list we are holding, so they only
  // apply when that list is the current one.
  const merged = listIsCurrent
    ? applyPendingUnlocks(
        achievements,
        state.recent,
        state.progress,
        pendingUnlocks,
        config.recentCount,
      )
    : { achievements, recent: state.recent, progress: state.progress };

  // Rooms, from the set's own place selector -- the web API knows nothing about
  // them. Only for the set the live layer has loaded, which `placesFor` checks.
  const places = live.placesFor(lastAchievementsGameId);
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
    ? toHudMissables(placed.filter((a) => a.set === null), lastProgression, state.hardcore)
    : NO_MISSABLES;

  const withList: HudState = {
    ...state,
    achievements: placed,
    recent: merged.recent,
    progress: merged.progress,
    consoles: lastConsoles,
    trackers: reading.trackers,
    leaderboards: reading.leaderboards,
    challenges: reading.challenges,
    here: reading.here,
    // Computed from the merged list, so an unlock RetroArch has announced but RA
    // has not confirmed already counts towards your position on the clock.
    missables,
    onThisGame:
      listIsCurrent && state.game?.id != null
        ? onThisGame(state.game.id, placed, missables, state.hardcore)
        : null,
    // The live layer's boards, only when it describes the game on screen.
    boards: session?.liveGameId != null && session.liveGameId === state.game?.id ? live.boardsTable() : [],
    subsets: listIsCurrent ? subsets.summary(placed, state.hardcore) : [],
    weekly: weekly?.weekly ?? null,
    memory: reading.memory,
    paused: status.kind === "playing" && status.paused,
    richPresenceFallback: reading.richPresenceFallback,
    logTap: logTapActive(),
    latestCapture:
      capture?.url != null ? { achievementId: capture.achievementId, url: capture.url } : null,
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
            richPresenceAt: new Date(reading.richPresenceAt ?? Date.now()).toISOString(),
            richPresenceSource: "local",
          }
        : state.game,
  };
  return api.apiFailing ? { ...withList, stale: true } : withList;
}

/** Push every polled RA call out by the shared backoff; see `ApiSchedule.failed`. */
function backOffAfterFailure(error: unknown, what: string): void {
  const throttled = error instanceof RaApiError && error.status === 429;
  api.failed(throttled, Date.now());
  const reason = error instanceof RaApiError ? error.message : String(error);
  log(`${what} failed (${api.consecutiveFailures}): ${reason}`);
}

/** Which log file to follow, re-resolved on its own slow cadence. */
async function refreshLogPath(settings: RetroarchSettings, now: number): Promise<void> {
  if (!config.logTail || now < nextLogPathCheckAt) return;
  nextLogPathCheckAt = now + LOG_PATH_RECHECK_MS;

  const resolved = await resolveLogPath(settings, config.logPath);
  if (resolved === logPath && loggedLogTapState) return;

  logPath = resolved;
  loggedLogTapState = true;
  if (resolved) {
    log(`instant unlock detection: following ${resolved}`);
  } else {
    log(
      "instant unlock detection unavailable: RetroArch is not logging to a " +
        'file. Set log_to_file = "true" and log_verbosity = "true" in ' +
        "RetroArch (Settings -> Logging) to enable it. Unlocks still appear " +
        `within ~${Math.round(config.sentinelIntervalMs / 1000)} s without it.`,
    );
  }
}

/**
 * Turn log lines into pending unlocks.
 *
 * The achievement row we already hold supplies title, points and badge, so an
 * id off the log is enough to paint the unlock -- no API round trip on the path
 * the player actually watches.
 */
async function drainLogTail(): Promise<void> {
  if (!config.logTail) return;

  let events;
  try {
    events = await logTail.poll(logPath);
  } catch {
    // The log tap is best-effort by design; polling carries on regardless.
    return;
  }
  if (events.leaderboards.length > 0) {
    // Exact brackets for a leaderboard attempt. Nothing else exposes these --
    // the value itself is a per-frame counter inside rcheevos.
    live.applyLeaderboardEvents(events.leaderboards);
    let submitted = false;
    for (const event of events.leaderboards) {
      if (event.kind === "submitted") {
        submitted = true;
        log(`leaderboard #${event.leaderboardId} submitted ${event.formatted}`);
      }
    }
    // A submission is the one moment the player's own rank can have moved, and
    // seeing it move is half the reward.
    if (submitted && session && session.liveGameId !== null) {
      session.standingsDue = { gameId: session.liveGameId, at: Date.now(), attempt: 0 };
    }
  }

  if (events.unlocks.length === 0) return;

  let detected = false;
  const list = allAchievements();
  for (const event of events.unlocks) {
    const known = list.find((a) => a.id === event.achievementId);
    if (!known) {
      // An id we do not hold: a different game, or a set we have yet to fetch.
      gameSetWanted = true;
      continue;
    }
    if (known.unlocked) continue;
    if (pendingUnlocks.some((p) => p.id === event.achievementId)) continue;

    pendingUnlocks.push(pendingUnlockFrom(known, sessionMode().hardcore ?? false, new Date()));
    history?.recordUnlock({
      achievementId: known.id,
      points: known.points,
      hardcore: sessionMode().hardcore ?? false,
    });
    log(`local unlock: ${known.title} (#${known.id}, ${known.points} pts${known.set ? `, ${known.set}` : ""})`);
    // A subset unlock is confirmed on the subset's own list; refetching the core
    // set for it would spend the heavy request on a list that cannot move.
    const subset = subsets.subsetOf(known.id);
    if (subset !== null) subsets.want(subset, Date.now());
    else detected = true;
  }

  if (detected) {
    // Confirm against the server, and expect neighbours to follow.
    gameSetWanted = true;
    api.burst(Date.now());
  }
}

/** Drop pending unlocks the server confirmed, or ones it never will. */
function reconcilePending(): void {
  if (pendingUnlocks.length === 0) return;
  const deadline = Date.now() - PENDING_TTL_MS;

  const list = allAchievements();
  pendingUnlocks = pendingUnlocks.filter((entry) => {
    const confirmed = list.some((a) => a.id === entry.id && a.unlocked);
    if (confirmed) return false;
    if (Date.parse(`${entry.at.replace(" ", "T")}Z`) < deadline) {
      log(`dropping unconfirmed local unlock #${entry.id} after ${PENDING_TTL_MS} ms`);
      return false;
    }
    return true;
  });
}

/**
 * The RA id rcheevos identified the loaded content as, or null.
 *
 * rcheevos asks RA about the ROM's hash a second or two after load and logs the
 * answer; the user summary names the game only once RA has registered the
 * session, ~4.6 s after load. Same server, same answer, earlier -- so wherever
 * this is known it outranks the summary and every heuristic built on it. Null
 * without the log tap, or while the log's verdict concerns other content.
 *
 * Latched on the session (see `Session.identifiedId`), so the "Unloading game"
 * line RetroArch logs on its way out does not take the answer back.
 */
function identifiedGameId(status: RetroArchStatus): number | null {
  if (status.kind !== "playing" || !session) return null;
  const verdict = logTail.verdict();
  if (verdict.kind === "identified" && verdictMatchesContent(verdict, status.game)) {
    session.identifiedId = verdict.gameId;
    session.identifiedHash = verdict.hash;
  }
  return session.identifiedId;
}

/**
 * The RAM-driven half: live rich presence, progress trackers, leaderboard clocks.
 *
 * Gated exactly like the sentinel -- nothing in emulated RAM can move while the
 * game is paused or absent, so asking is pure cost. The definitions are loaded
 * once per game (from a disk cache after the first time), and a failure to load
 * them leaves the layer inert rather than retrying on the poll loop: the usual
 * causes (no credentials, a game RA does not know) do not fix themselves.
 */
async function refreshLive(
  status: RetroArchStatus,
  now: number,
  signal: AbortSignal,
): Promise<void> {
  if (status.kind !== "playing" || !session) return;

  // Which game the definitions must describe. Without the log's id, the RA id
  // only becomes known once the summary has caught up with the session, which
  // is why this is not done at session start.
  const gameId = identifiedGameId(status) ?? caughtUpGameId(lastPublished, session);
  if (gameId !== null && gameId !== session.liveGameId) {
    session.liveGameId = gameId;
    history?.noteSessionGame(gameId);
    // The hash is the log's, so only for the game the log identified.
    const hash = session.identifiedId === gameId ? session.identifiedHash : null;
    await live.setGame(gameId, connectCredentials, signal, hash);
    subsets.reset(gameId, live.subsets(), now);
    lastSubsetCounters = new Map();
    if (live.subsets().length > 0) {
      log(`subsets: ${live.subsets().map((x) => `${x.title} (${x.gameId})`).join(", ")}`);
    }
    session.standingsDue = { gameId, at: now + STANDINGS_DELAY_MS, attempt: 0 };
    session.placementDue = { gameId, at: now + PLACEMENT_DELAY_MS, attempt: 0 };
    // The web set usually arrives first, at the same game change.
    if (lastAchievementsGameId === gameId) await checkSetRevision(gameId, signal);
  }

  // Not awaited: the timers must start the instant the log says so, and a
  // standing that lands a second later simply appears on the next publish.
  void runOwed(session, placementJob, now, signal, owedContext);
  if (config.leaderboards) void runOwed(session, standingsJob, now, signal, owedContext);

  if (status.paused !== lastPausedState) {
    lastPausedState = status.paused;
    live.setPaused(status.paused, now);
  }

  // Paused slows the read down; it does not stop it. Skipping entirely was a
  // bug: `pause_nonactive` is on by default, so RetroArch reports PAUSED
  // whenever its window loses focus, and the trackers then never appeared at
  // all for a player who alt-tabbed before the first read. A save state can
  // also rewrite memory while the emulator is stopped.
  if (now < nextMemoryAt) return;
  nextMemoryAt = now + (status.paused ? PAUSED_MEMORY_INTERVAL_MS : config.memoryIntervalMs);
  await live.poll(now);
}

/**
 * Log unlocks the server reports for the current session.
 *
 * The log tap is the fast path and normally gets there first, but it is optional
 * -- `RA_LOG_TAIL=false`, or RetroArch not logging to a file at all. Without this
 * backstop the session line would sit at zero for anyone in that configuration,
 * which is a broken feature rather than a degraded one. Duplicates are free: the
 * primary key on `unlock` makes the second report of the same unlock a no-op.
 */
function recordServerUnlocks(): void {
  if (!history || !session) return;

  // RA stamps unlocks to the second, in its own clock. A machine a few seconds
  // ahead of the server would drop an unlock earned in the first moments of a
  // session for being "before" it, so the boundary is deliberately soft. Being
  // generous costs nothing: the primary key on `unlock` makes a duplicate free,
  // and the previous session's rows live under a different session id.
  const floor = session.startedAt.getTime() - CLOCK_SKEW_TOLERANCE_MS;

  for (const achievement of allAchievements()) {
    if (!achievement.unlocked) continue;
    const at = parseRaDate(achievement.unlockedAt);
    // Earned in an earlier sitting: not this session's doing.
    if (!at || at.getTime() < floor) continue;
    history.recordUnlock(
      {
        achievementId: achievement.id,
        points: achievement.points,
        hardcore: achievement.hardcore,
      },
      at.getTime(),
    );
  }
}

/** The three RA calls, each on its own schedule. */
async function runApiTasks(status: RetroArchStatus, signal: AbortSignal): Promise<void> {
  const now = Date.now();

  if (now >= api.summaryAt) {
    try {
      // These three are independent, so issue them together: the panel's first
      // paint waits on the slowest, not on their sum.
      const wantIcons = now >= api.consoleIconsAt;
      const wantConsoles = now >= api.consolesAt;

      const [summary, icons, completion] = await Promise.all([
        fetchUserSummary(config, signal),
        wantIcons ? fetchConsoleIcons(config, signal) : Promise.resolve(null),
        wantConsoles ? fetchCompletionProgress(config, signal) : Promise.resolve(null),
      ]);

      lastSummary = summary;
      // RA is a free oracle for the local evaluator: it publishes the string
      // real rcheevos computed, a couple of minutes late. Persistent
      // disagreement means our address space is wrong for this console. Only
      // while the summary describes the loaded script's game, though: the live
      // layer starts on rcheevos' id, before RA has registered the session, and
      // the previous game's string would count against a correct evaluator.
      const liveGameId = session?.liveGameId ?? null;
      if (liveGameId !== null && summary.LastGameID === liveGameId) {
        live.noteServerRichPresence(summary.RichPresenceMsg);
      }

      if (icons) {
        consoleIcons = icons;
        api.consoleIconsAt = Date.now() + CONSOLE_ICONS_POLL_MS;
      }
      if (completion) {
        lastConsoles = toHudConsoles(completion, consoleIcons);
        api.consolesAt = Date.now() + CONSOLES_POLL_MS;
      }

      api.succeeded();
      api.summaryAt = Date.now() + config.pollIntervalMs;
    } catch (error) {
      backOffAfterFailure(error, "summary poll");
      return;
    }
  }

  const gameId = identifiedGameId(status) ?? lastSummary?.LastGameID;
  if (typeof gameId !== "number") return;

  // The sentinel only makes sense while a game is actually being played: paused
  // or menu-bound, nothing can move, and the request would be pure noise.
  const playing = status.kind === "playing" && !status.paused;
  if (playing && Date.now() >= api.sentinelAt) {
    try {
      // The subsets ride on the same request: the endpoint takes a list.
      const subsetIds = subsets.parent() === gameId ? subsets.ids() : [];
      const all = await fetchUserProgress(config, [gameId, ...subsetIds], signal);
      const counters = all.get(gameId) ?? null;
      api.succeeded();
      api.sentinelAt = Date.now() + api.sentinelInterval(Date.now());

      for (const id of subsetIds) {
        const current = all.get(id);
        const before = lastSubsetCounters.get(id);
        if (
          current &&
          before &&
          (current.NumAchieved !== before.NumAchieved || current.NumAchievedHardcore !== before.NumAchievedHardcore)
        ) {
          subsets.want(id, Date.now());
        }
        if (current) lastSubsetCounters.set(id, current);
      }

      const moved =
        counters !== null &&
        lastCounters !== null &&
        (counters.NumAchieved !== lastCounters.NumAchieved ||
          counters.NumAchievedHardcore !== lastCounters.NumAchievedHardcore);

      lastCounters = counters;
      if (moved) {
        gameSetWanted = true;
        api.burst(Date.now());
      }
    } catch (error) {
      backOffAfterFailure(error, "sentinel poll");
      return;
    }
  }

  // The expensive call: the full set, needed for the "still missing" list. Spent
  // only when something says it moved, or once per slow interval as a backstop.
  const gameChanged = gameId !== lastAchievementsGameId;
  if (gameSetWanted || gameChanged || Date.now() >= api.gameSetAt) {
    try {
      const progress: GameProgress = await fetchGameProgress(config, gameId, signal);
      lastAchievements = toHudAchievements(progress);
      lastAchievementsGameId = gameId;
      lastGameProgress = progress;
      recordServerUnlocks();
      gameSetWanted = false;
      api.succeeded();
      api.gameSetAt = Date.now() + config.pollIntervalMs;
      reconcilePending();
      await checkSetRevision(gameId, signal);
    } catch (error) {
      backOffAfterFailure(error, "game set poll");
    }
  }

  await refreshSubset(gameId, signal);

  await refreshProgression(gameId, signal);
}

/**
 * Reload the live layer's logic when the web set says the cached logic is out
 * of date. Judged once per game load and free in the normal case: both id lists
 * are already in hand. See src/set-revision.ts.
 */
async function checkSetRevision(gameId: number, signal: AbortSignal): Promise<void> {
  if (lastAchievementsGameId !== gameId) return;
  const web = new Map([[gameId, lastAchievements.map((a) => a.id)]]);
  if (subsets.parent() === gameId) for (const [id, ids] of subsets.webIds()) web.set(id, ids);
  const reloaded = await live.checkRevision(gameId, web, connectCredentials, signal);
  // Reloading dropped the standings; owe them again rather than wait for a submission.
  if (reloaded && session && session.liveGameId === gameId) {
    session.standingsDue = { gameId, at: Date.now() + STANDINGS_DELAY_MS, attempt: 0 };
  }
}

/**
 * One subset's web list, when its turn has come (see `Subsets`). Outside the
 * shared backoff, like the medians: a subset decorates the panel, and its
 * failure must not slow the polls the rest of the panel depends on.
 */
async function refreshSubset(gameId: number, signal: AbortSignal): Promise<void> {
  if (subsets.parent() !== gameId) return;
  const due = subsets.due(Date.now());
  if (due === null) return;
  try {
    const progress = await fetchGameProgress(config, due, signal);
    if (subsets.parent() !== gameId) return;
    subsets.fetched(due, toHudAchievements(progress), Date.now());
    recordServerUnlocks();
    reconcilePending();
    await checkSetRevision(gameId, signal);
  } catch (error) {
    const throttled = error instanceof RaApiError && error.status === 429;
    subsets.failed(due, throttled ? THROTTLED_BACKOFF_MS : 0, Date.now());
    log(`subset ${due} list unavailable: ${(error as Error).message}`);
  }
}

/** The achievement of the week as last fetched or read from disk; see `src/weekly.ts`. */
let weekly: { fetchedAt: number; weekly: HudWeekly } | null = null;
let weeklyLoaded = false;
let nextWeeklyAt = 0;
/** Kept out of the game-load burst, like the standings. */
const WEEKLY_DELAY_MS = 30_000;
/** After a failure; a 429 waits the throttle floor. */
const WEEKLY_RETRY_MS = 60 * 60_000;

/**
 * The achievement of the week: from the disk cache while it is current, else
 * one request, a day at most. Only while a game has been loaded for a while --
 * the panel only shows then, and the game-load burst is the moment RA answers
 * 429. Outside the shared backoff: a missing weekly line costs nothing else.
 */
async function refreshWeekly(now: number, signal: AbortSignal): Promise<void> {
  if (!session || now - session.startedAt.getTime() < WEEKLY_DELAY_MS || now < nextWeeklyAt) return;
  if (!weeklyLoaded) {
    weeklyLoaded = true;
    weekly = await readCachedWeekly(config.patchCacheDir);
  }
  if (now < weeklyDueAt(weekly)) {
    nextWeeklyAt = weeklyDueAt(weekly);
    return;
  }
  try {
    const fresh = toHudWeekly(await fetchAchievementOfTheWeek(config, signal), config.username);
    weekly = { fetchedAt: Date.now(), weekly: fresh };
    nextWeeklyAt = weeklyDueAt(weekly);
    log(`achievement of the week: ${fresh.title} (${fresh.gameTitle})`);
    try {
      await writeCachedWeekly(config.patchCacheDir, fresh, weekly.fetchedAt);
    } catch (error) {
      log(`achievement of the week not cached: ${String(error)}`);
    }
  } catch (error) {
    const throttled = error instanceof RaApiError && error.status === 429;
    nextWeeklyAt = Date.now() + Math.max(WEEKLY_RETRY_MS, throttled ? THROTTLED_BACKOFF_MS : 0);
    log(`achievement of the week unavailable: ${(error as Error).message}`);
  }
}

/**
 * The mode the medians must describe.
 *
 * `retroarch.cfg` answers this outright in the normal case; the unlock heuristic
 * only carries the first moments after a cold start, and mirrors what
 * `buildState` concludes so the radar never quotes the other population.
 */
function effectiveHardcore(): boolean {
  return sessionMode().hardcore ?? (lastCounters?.NumAchievedHardcore ?? 0) > 0;
}

/**
 * Median unlock times for the current game, for the missable radar.
 *
 * Deliberately outside the shared backoff: this is an optional embellishment on
 * one game, and a set RA has no progression data for must not slow down the
 * summary and sentinel polls the rest of the panel depends on. A failure costs
 * the radar and nothing else, and is retried on the next cadence.
 */
async function refreshProgression(gameId: number, signal: AbortSignal): Promise<void> {
  const hardcore = effectiveHardcore();
  const key = `${gameId}:${hardcore}`;
  if (key === lastProgressionKey || Date.now() < nextProgressionAllowedAt) return;

  const cached = await readCachedProgression(config.patchCacheDir, gameId, hardcore);
  if (cached) {
    lastProgression = cached;
    lastProgressionKey = key;
    return;
  }

  try {
    const progression = await fetchGameProgression(config, gameId, hardcore, signal);
    lastProgression = progression;
    lastProgressionKey = key;
    log(`progression: ${progression.Achievements?.length ?? 0} medians for game ${gameId}`);
    try {
      await writeCachedProgression(config.patchCacheDir, gameId, hardcore, progression);
    } catch (error) {
      // The radar works without the cache; only the next start pays for it.
      log(`progression cache not written: ${String(error)}`);
    }
  } catch (error) {
    nextProgressionAllowedAt = Date.now() + PROGRESSION_RETRY_MS;
    log(`progression unavailable for game ${gameId}: ${String(error)}`);
  }
}

/**
 * RA's set came back, for this session's game, and it is empty.
 *
 * Only RA can say so -- the log carries no such line -- which is why this lands
 * a few seconds after the log's verdicts, once `syncing` has cleared.
 */
function setKnownEmpty(state: HudState): boolean {
  return (
    !state.syncing &&
    !state.stale &&
    state.game !== null &&
    state.game.id === lastAchievementsGameId &&
    lastAchievements.length === 0
  );
}

/**
 * Hide the panel when RetroAchievements has nothing for this game, and say so.
 *
 * Returns true when it published the hidden state, in which case the tick must
 * stop there: no RA call, no memory read. An unknown ROM used to keep the panel
 * on "syncing" for the whole sitting while polling the summary every 3 s, and
 * ran the previous game's logic against its memory.
 */
async function suppressIfPointless(
  current: Session,
  status: Extract<RetroArchStatus, { kind: "playing" }>,
  now: number,
): Promise<boolean> {
  // An unknown ROM stays unknown while it is loaded, so the verdict is held for
  // the session. Otherwise the log moving on to the *next* ROM -- up to a
  // presence poll before GET_STATUS reports it, when switching from the quick
  // menu -- would bring the panel back on this one in between.
  const reason: Suppression | null =
    current.suppression === "unrecognized"
      ? "unrecognized"
      : suppressionFor({
          verdict: logTail.verdict(),
          statusGame: status.game,
          sessionAgeMs: now - current.startedAt.getTime(),
          cheevosEnabled: retroarchSettings?.cheevosEnabled ?? null,
          emptySet: current.setIsEmpty,
        });

  // The grace ran out with rcheevos still silent. Worth a line: the panel now
  // shows on a doubt, and a log format that changed would look exactly like this.
  const graceExpired =
    current.suppression === "identifying" &&
    reason === null &&
    logTail.verdict().kind === "identifying";
  if (graceExpired) {
    log(
      `rcheevos had not identified ${status.game} after ${IDENTIFY_GRACE_MS} ms; ` +
        "showing the panel rather than hiding it on a guess",
    );
  }
  // RA does not know this ROM: the sitting has no game, and no figure in the
  // session log could use it. Dropped the moment rcheevos says so.
  if (reason === "unrecognized" && current.suppression !== "unrecognized" && history) {
    history.discardSession();
    log(`session not recorded: RetroAchievements does not know ${status.game}`);
  }
  current.suppression = reason;

  if (reason === null) return false;
  if (current.liveGameId !== null) {
    live.clear();
    current.liveGameId = null;
  }
  await publish(suppressedState(status, reason));
  return true;
}

/** The finished sitting's recap, while it is still to be shown. */
let recap: HudRecap | null = null;

/** The recap, until its `until` passes; then nothing, which hides the panel. */
function heldRecap(): HudRecap | null {
  if (recap && Date.now() >= Date.parse(recap.until)) recap = null;
  return recap;
}

/** What the session that just ended produced; see `src/recap.ts`. */
function recapOf(ended: Session, now: number): HudRecap | null {
  const log = history;
  // A ROM RA does not know was hidden throughout; a recap would be its first appearance.
  if (!log || ended.suppression === "unrecognized") return null;
  const boards = log.sessionBoards().map((id) => {
    const info = live.leaderboardInfo(id);
    return { id, title: info?.title ?? `#${id}`, stats: log.statsFor(id, info?.lowerIsBetter ?? true) };
  });
  return assembleRecap({
    game: lastPublished?.game?.title || ended.key.slice(ended.key.indexOf("/") + 1),
    startedAt: ended.startedAt.getTime(),
    endedAt: now,
    unlocks: log.sessionUnlocks(),
    // A subset unlock is one of the evening's too.
    achievements: allAchievements(),
    boards,
  });
}

/**
 * Close the current session, if there is one. The single place a session ends:
 * leaving for the menu and loading different content both come through here, so
 * what a session held cannot outlive it by being forgotten in one of two lists.
 */
function endSession(): void {
  if (!session) return;
  // Before the log closes the session: it is what the recap reads.
  recap = recapOf(session, Date.now());
  history?.endSession();
  if (session.liveGameId !== null) live.clear();
  subsets.reset(null, [], Date.now());
  session = null;
}

/** New content loaded: note when, so we can tell RA is still a game behind. */
async function beginSession(
  key: string,
  status: Extract<RetroArchStatus, { kind: "playing" }>,
  now: number,
): Promise<void> {
  endSession();
  // New content straight away: the previous game's recap is moot.
  recap = null;
  session = newSession(key, new Date(), lastSummary?.LastGameID ?? null);
  log(`session started: ${key}`);
  // The RA game id is not known yet -- that is the whole reason `syncing`
  // exists -- so the row starts without one and `refreshLive` fills it in.
  // Before the counters reset below: `effectiveHardcore` may still need them.
  history?.startSession(
    { gameId: null, system: status.system, game: status.game, hardcore: effectiveHardcore() },
    session.startedAt.getTime(),
  );
  // Daemon-level state describing the previous game; see `lastCounters`.
  pendingUnlocks = [];
  lastCounters = null;
  // The previous game's definitions describe different memory entirely.
  live.clear();
  // A timestamped log is created fresh at every RetroArch launch. Waiting out
  // the recheck interval would leave the tap blind for up to 30 s at the exact
  // moment a session starts -- and rcheevos says whether RA knows this ROM
  // within a second or two of the load -- so re-resolve right now.
  nextLogPathCheckAt = 0;
  if (retroarchSettings) await refreshLogPath(retroarchSettings, now);
  // Refresh RA promptly rather than waiting out the current interval.
  api.newContent();
}

/** When to next ask whether the session log is due a copy; see `src/backup.ts`. */
let nextBackupCheckAt = 0;

/** A weekly copy of the session log, made through SQLite rather than by copying the file. */
async function backupHistory(now: number): Promise<void> {
  if (!history || now < nextBackupCheckAt) return;
  nextBackupCheckAt = now + BACKUP_CHECK_MS;
  const open = history;
  try {
    const path = await backupIfDue(join(dirname(config.historyPath), "backups"), (to) => open.backupTo(to));
    if (path) log(`session log backed up to ${path}`);
  } catch (error) {
    log(`session log backup failed: ${String(error)}`);
  }
}

async function tick(signal: AbortSignal): Promise<void> {
  const now = Date.now();
  await backupHistory(now);

  // Presence and the config file are checked on their own cadence: the loop
  // itself runs far faster than either needs.
  if (now >= nextPresenceAt) {
    nextPresenceAt = now + PRESENCE_POLL_MS;
    lastStatus = await getStatus(config.commandPort);
    // One stat() in the steady state; only re-parsed when the file moves.
    const settings = await readRetroarchSettings(config.retroarchConfigPaths);
    retroarchSettings = settings;
    hardcoreMode = settings.hardcore;
    connectCredentials =
      settings.cheevosUsername && settings.cheevosToken
        ? { username: settings.cheevosUsername, token: settings.cheevosToken }
        : null;
    await refreshLogPath(settings, now);
  }

  const status = lastStatus;

  // Not running, or sitting in the menus: hide immediately and never call RA.
  if (status.kind === "absent" || status.kind === "menu") {
    endSession();
    await publish(hiddenState(status.kind !== "absent"));
    return;
  }

  if (status.kind === "unknown" && !warnedAboutCommandInterface) {
    warnedAboutCommandInterface = true;
    log(
      "RetroArch's UDP command interface did not answer; falling back to rich " +
        'presence freshness. Set network_cmd_enable = "true" in retroarch.cfg ' +
        "for instant, exact menu/game detection.",
    );
  }

  if (status.kind === "playing") {
    const key = `${status.system}/${status.game}`;
    if (key !== session?.key) await beginSession(key, status, now);
  }

  // The local tap first: it is free, and it is the only source that can beat
  // the server to an unlock the player has already seen on screen.
  await drainLogTail();

  // Before any RA call: a game RA has nothing for must cost nothing.
  if (status.kind === "playing" && session && (await suppressIfPointless(session, status, now))) {
    return;
  }

  await runApiTasks(status, signal);
  if (status.kind === "playing") await refreshWeekly(now, signal);

  await refreshLive(status, now, signal);

  // Off the last publish: the latest unlock it showed is at most one tick old.
  await refreshCapture(lastPublished?.recent[0]?.id ?? null, now);

  const state = buildState(status);

  if (status.kind === "playing" && session && !session.setIsEmpty && setKnownEmpty(state)) {
    session.setIsEmpty = true;
    if (await suppressIfPointless(session, status, now)) return;
  }

  // Still waiting on RA to register the current game: come back in seconds, not
  // a minute. Without this the "syncing" placeholder lingered far too long.
  if (state.syncing && !api.apiFailing) {
    api.summaryAt = Math.min(api.summaryAt, Date.now() + SYNCING_POLL_MS);
  }

  // Publish every tick: the fingerprint check makes an unchanged state free,
  // while a local unlock reaches the panel within LOOP_MS.
  await publish(state);
}

async function main(): Promise<void> {
  let releaseLock: () => void;
  try {
    // One daemon per state file, which is what the lock protects: two writing
    // the same files would interleave, two writing different ones (the
    // integration tests beside the running service) never meet. Hashed, since
    // an abstract socket name stops at 107 bytes and a path need not.
    const key = createHash("sha256").update(config.statePath).digest("hex").slice(0, 16);
    releaseLock = await acquireSingleInstanceLock(`ra-hud:${key}`);
  } catch (error) {
    console.error(String(error instanceof Error ? error.message : error));
    process.exit(1);
  }

  const controller = new AbortController();
  const stop = (signalName: string) => {
    log(`received ${signalName}, shutting down`);
    running = false;
    controller.abort();
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  // Never fatal. The cache is an accelerator laid on top of a panel that worked
  // without it; an unusable cache directory must cost the player a few HTTPS
  // requests, not their HUD.
  if (config.mediaCache) {
    try {
      mediaCache = await openMediaCache(config.mediaCacheDir, log);
      lastMediaSize = mediaCache.size();
    } catch (error) {
      log(`media cache disabled: ${String(error)}`);
    }
  }

  log(
    `ra-hud started: user=${config.username} summaryInterval=${config.pollIntervalMs}ms ` +
      `sentinelInterval=${config.sentinelIntervalMs}ms ` +
      `presenceInterval=${PRESENCE_POLL_MS}ms cmdPort=${config.commandPort} ` +
      `logTail=${config.logTail} memoryInterval=${config.memoryIntervalMs}ms ` +
      `memoryConcurrency=${config.memoryConcurrency} ` +
      `localRichPresence=${config.localRichPresence} trackers=${config.trackers} ` +
      `leaderboards=${config.leaderboards} ` +
      `proximity=${config.proximity}${config.proximity ? `(<=${config.proximityMaxUnmet})` : ""} ` +
      `history=${history !== null} media=${mediaCache ? `${mediaCache.size()} cached` : "off"} ` +
      `state=${config.statePath} live=${config.livePath}`,
  );

  // One failing tick must not take the daemon down: systemd would restart it
  // ten seconds later and cut the session log in two. Every job re-derives its
  // state on its own cadence, so the next tick is a clean retry. The same error
  // repeating four times a second is logged once a minute, not each time.
  let lastTickError = "";
  let lastTickErrorAt = 0;
  while (running) {
    try {
      await tick(controller.signal);
    } catch (error) {
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      const now = Date.now();
      if (message !== lastTickError || now - lastTickErrorAt >= 60_000) {
        log(`tick failed: ${message}`);
        lastTickError = message;
        lastTickErrorAt = now;
      }
    }
    if (!running) break;
    await sleep(LOOP_MS, controller.signal);
  }

  live.close();
  history?.close();
  releaseLock();
  log("stopped");
}

await main();
