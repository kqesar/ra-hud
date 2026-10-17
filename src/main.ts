import { loadConfig } from "./config.ts";
import {
  fetchCompletionProgress,
  fetchConsoleIcons,
  fetchGameLeaderboards,
  fetchGameProgress,
  fetchGameProgression,
  fetchUserGameLeaderboards,
  fetchUserGameProgress,
  fetchUserSummary,
  RaApiError,
  type GameCounters,
  type GameProgress,
  type GameProgression,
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
import { titlesLikelyMatch } from "./titles.ts";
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
  type HudState,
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
const MAX_BACKOFF_MS = 10 * 60_000;
/** Floor applied when RA answers 429, regardless of how few failures preceded it. */
const THROTTLED_BACKOFF_MS = 5 * 60_000;
/** How far before a session's start an RA-stamped unlock may still belong to it. */
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
/**
 * Unlocks arrive in clusters: one trigger often cascades into two or three.
 * After any unlock, run the sentinel hard for a while so the follow-ups land
 * without waiting out a full interval.
 */
const BURST_SENTINEL_MS = 5_000;
const BURST_DURATION_MS = 60_000;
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
/** The library breakdown barely moves; refresh it far more lazily. */
const CONSOLES_POLL_MS = 5 * 60_000;
/** The console list is effectively static. */
const CONSOLE_ICONS_POLL_MS = 24 * 60 * 60_000;

let lastSummary: UserSummary | null = null;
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
let nextConsolesAllowedAt = 0;
let consoleIcons = new Map<number, string>();
let nextConsoleIconsAllowedAt = 0;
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
let nextSummaryAllowedAt = 0;
let nextSentinelAllowedAt = 0;
let nextGameSetAllowedAt = 0;
/** Set when something says the achievement set is out of date, right now. */
let gameSetWanted = false;
/** Last counters the sentinel saw, to spot the moment they move. */
let lastCounters: GameCounters | null = null;
let burstUntil = 0;
let consecutiveFailures = 0;
let apiFailing = false;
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
let liveGameId: number | null = null;
let lastPausedState = false;
/**
 * Hardcore per retroarch.cfg, or null when the file could not be read -- the
 * signal `toHudState` needs to decide whether to fall back to the heuristic.
 */
let hardcoreMode: boolean | null = null;
let running = true;

/** Current content session, so we can spot RA still describing the last game. */
let sessionStartedAt: Date | null = null;
let sessionKey = "";
/**
 * Which game RA was reporting when this session began. While RA still reports
 * that same id, it has not registered the new game yet and everything it says
 * describes the *previous* one.
 */
let gameIdBeforeSession: number | null = null;
/**
 * RA answered for this session's game with an empty set. Latched until the
 * content changes: a set does not grow mid-session, and rcheevos would not load
 * one that did.
 */
let setIsEmpty = false;
/**
 * Last suppression decided for this session: holds an unknown-ROM verdict until
 * the content changes, and notices the identification grace running out.
 */
let lastSuppression: Suppression | null = null;

/**
 * Leaderboard standings owed for the loaded game: when, and how many tries in.
 *
 * Deferred rather than fetched with the game. A game load already fires the
 * summary, the counters, the set and the medians at once, and the standings'
 * two requests on top were the ones RA answered 429 to -- three times in a week,
 * each at a session start. Nothing needs them that early: they decorate a
 * leaderboard clock, and an attempt rarely starts in a game's first seconds.
 */
let standingsDue: { gameId: number; at: number; attempt: number } | null = null;
const STANDINGS_DELAY_MS = 10_000;
/** One entry per retry after a failure; past the last, the game goes without. */
const STANDINGS_RETRY_MS = [30_000, 120_000];

/**
 * Fetch RA's view of this game's leaderboards: the #1 on each, and the player's
 * own best and rank.
 *
 * Two calls, once per game and again after a submission. Standings move on other
 * people's schedules rather than the player's, so putting them on a poll would
 * be spending requests to watch paint dry.
 *
 * Never fatal: the timers worked before this existed and work without it. A
 * failure is retried a bounded number of times, a 429 no sooner than the
 * throttle floor the rest of the daemon observes. A game with no leaderboards at
 * all costs two small requests, once.
 */
async function refreshStandings(
  due: { gameId: number; attempt: number },
  signal?: AbortSignal,
): Promise<void> {
  if (!config.leaderboards) return;
  const { gameId, attempt } = due;
  try {
    const [game, user] = await Promise.all([
      fetchGameLeaderboards(config, gameId, signal),
      fetchUserGameLeaderboards(config, gameId, signal),
    ]);
    // The requests were out for a while; another game may have loaded since.
    if (liveGameId !== gameId) return;
    const standings = mergeStandings(game, user);
    live.setStandings(standings);
    if (standings.size > 0) log(`leaderboard standings: ${standings.size} board(s) for game ${gameId}`);
  } catch (error) {
    const throttled = error instanceof RaApiError && error.status === 429;
    const retryIn = STANDINGS_RETRY_MS[attempt];
    // Not when a submission has asked for a fresh fetch in the meantime.
    const retry = retryIn !== undefined && liveGameId === gameId && standingsDue === null;
    const delay = Math.max(retryIn ?? 0, throttled ? THROTTLED_BACKOFF_MS : 0);
    if (retry) standingsDue = { gameId, at: Date.now() + delay, attempt: attempt + 1 };
    log(
      `leaderboard standings unavailable for game ${gameId}: ${(error as Error).message}` +
        (retry ? `; retrying in ${delay / 1000} s` : ""),
    );
  }
}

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

/** RA sends "YYYY-MM-DD HH:MM:SS" in UTC, with no timezone marker. */
function parseRaDate(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const parsed = Date.parse(`${raw.replace(" ", "T")}Z`);
  return Number.isNaN(parsed) ? null : new Date(parsed);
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

function emptyState(retroarchRunning: boolean): HudState {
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
    hardcore: hardcoreMode ?? false,
    hardcoreSource: hardcoreMode === null ? "unlock-heuristic" : "retroarch-config",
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
    nearby: [],
    here: null,
    missables: NO_MISSABLES,
    memory: { available: false, reason: null },
  };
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
      // Same reasoning: "one condition away" describes emulated RAM that is no
      // longer being emulated.
      nearby: [],
      // The radar describes a run in progress. With no game loaded there is no
      // run, and a warning about a door you may already have walked past is
      // exactly the kind of stale claim the rest of this block exists to avoid.
      missables: NO_MISSABLES,
      memory: { available: false, reason: "no game loaded" },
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
    session: sessionStartedAt
      ? {
          system: status.system,
          game: status.game,
          startedAt: sessionStartedAt.toISOString(),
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

  // RA lags a game change. Two independent signals say it has caught up:
  //   - LastGameID moved off the game it reported when this session began, or
  //   - its rich presence timestamp is newer than the session start.
  // Either one is enough. When the daemon starts with no prior data there is no
  // id baseline at all, so the timestamp carries the decision on its own --
  // getting that case wrong left the panel showing the *previous* game as if it
  // were current, with no retry until the next full interval.
  const richPresenceAt = parseRaDate(lastSummary.RichPresenceMsgDate);
  const idMovedOn =
    gameIdBeforeSession !== null &&
    (lastSummary.LastGameID ?? null) !== gameIdBeforeSession;
  const presenceIsForThisSession =
    richPresenceAt !== null &&
    sessionStartedAt !== null &&
    richPresenceAt >= sessionStartedAt;
  // The decisive signal: RA's title matches the ROM RetroArch has loaded.
  const titleMatches =
    status.kind === "playing" &&
    titlesLikelyMatch(lastSummary.LastGame?.Title, status.game);

  // rcheevos' id, when the log has one for this content, settles it outright:
  // the summary is current exactly when it names that game. Until it does, the
  // game's own payload -- fetched by that id -- describes it instead, so the
  // placeholder lasts as long as that one request rather than until RA has
  // registered the session.
  const identified = identifiedGameId(status);
  const raIsCaughtUp =
    identified !== null
      ? lastSummary.LastGameID === identified
      : titleMatches || idMovedOn || presenceIsForThisSession;
  const payload =
    identified !== null && !raIsCaughtUp && lastGameProgress?.ID === identified
      ? lastGameProgress
      : null;
  const syncing = contentLoaded && sessionStartedAt !== null && !raIsCaughtUp && payload === null;

  const fromSummary = toHudState(lastSummary, config, {
    retroarchRunning: true,
    contentLoaded,
    detection,
    session:
      playing && sessionStartedAt
        ? {
            system: status.system,
            game: status.game,
            startedAt: sessionStartedAt.toISOString(),
            // Memoised in `src/history.ts`; only the elapsed figure is computed
            // here, and it is one subtraction.
            stats: history?.sessionStats() ?? NO_SESSION_STATS,
          }
        : null,
    syncing,
    hardcore: hardcoreMode,
  });
  const state = payload
    ? withGameFromProgress(fromSummary, payload, lastAchievements, config.recentCount)
    : fromSummary;

  // Only attach the achievement list when it belongs to the game on screen,
  // otherwise a game change would briefly show the previous game's list.
  const listIsCurrent = state.game !== null && state.game.id === lastAchievementsGameId;
  const achievements = listIsCurrent ? lastAchievements : [];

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

  // Everything computed from emulated RAM. Rich presence only replaces the
  // server's copy when the local evaluator actually produced one, so a game with
  // no script, an unreadable core or a distrusted address space all degrade to
  // exactly the behaviour that existed before this layer.
  const reading = live.reading(merged.achievements, state.hardcore);

  const withList: HudState = {
    ...state,
    achievements: merged.achievements,
    recent: merged.recent,
    progress: merged.progress,
    consoles: lastConsoles,
    trackers: reading.trackers,
    leaderboards: reading.leaderboards,
    challenges: reading.challenges,
    nearby: reading.nearby,
    here: reading.here,
    // Computed from the merged list, so an unlock RetroArch has announced but RA
    // has not confirmed already counts towards your position on the clock.
    missables: listIsCurrent
      ? toHudMissables(merged.achievements, lastProgression, state.hardcore)
      : NO_MISSABLES,
    memory: reading.memory,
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
  return apiFailing ? { ...withList, stale: true } : withList;
}

/**
 * Push every API task out by the same backoff.
 *
 * A failure means RA is unreachable, not that one endpoint is unhappy, so all
 * three schedules move together rather than each retrying on its own and
 * multiplying the traffic against a server that is already struggling.
 */
function backOffAfterFailure(error: unknown, what: string): void {
  consecutiveFailures += 1;
  apiFailing = true;
  const reason = error instanceof RaApiError ? error.message : String(error);
  log(`${what} failed (${consecutiveFailures}): ${reason}`);

  // A 429 is not a blip. RA publishes no rate limit and sends no `Retry-After`,
  // and it throttles readily -- a handful of daemon restarts inside a few
  // minutes is enough to earn one. Retrying that on the ordinary curve is what
  // turns a brief throttle into a sustained one, so it gets its own floor.
  const throttled = error instanceof RaApiError && error.status === 429;
  const delay = Math.max(
    throttled ? THROTTLED_BACKOFF_MS : 0,
    Math.min(config.pollIntervalMs * 2 ** (consecutiveFailures - 1), MAX_BACKOFF_MS),
  );
  const until = Date.now() + delay;
  nextSummaryAllowedAt = Math.max(nextSummaryAllowedAt, until);
  nextSentinelAllowedAt = Math.max(nextSentinelAllowedAt, until);
  nextGameSetAllowedAt = Math.max(nextGameSetAllowedAt, until);
}

function noteApiSuccess(): void {
  consecutiveFailures = 0;
  apiFailing = false;
}

/** Interval between sentinel calls, tightened while unlocks are cascading. */
function sentinelInterval(): number {
  return Date.now() < burstUntil
    ? Math.min(BURST_SENTINEL_MS, config.sentinelIntervalMs)
    : config.sentinelIntervalMs;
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
    if (submitted && liveGameId !== null) {
      standingsDue = { gameId: liveGameId, at: Date.now(), attempt: 0 };
    }
  }

  if (events.unlocks.length === 0) return;

  let detected = false;
  for (const event of events.unlocks) {
    const known = lastAchievements.find((a) => a.id === event.achievementId);
    if (!known) {
      // An id we do not hold: a different game, or a set we have yet to fetch.
      gameSetWanted = true;
      continue;
    }
    if (known.unlocked) continue;
    if (pendingUnlocks.some((p) => p.id === event.achievementId)) continue;

    pendingUnlocks.push(pendingUnlockFrom(known, hardcoreMode ?? false, new Date()));
    history?.recordUnlock({
      achievementId: known.id,
      points: known.points,
      hardcore: hardcoreMode ?? false,
    });
    detected = true;
    log(`local unlock: ${known.title} (#${known.id}, ${known.points} pts)`);
  }

  if (detected) {
    // Confirm against the server, and expect neighbours to follow.
    gameSetWanted = true;
    burstUntil = Date.now() + BURST_DURATION_MS;
  }
}

/** Drop pending unlocks the server confirmed, or ones it never will. */
function reconcilePending(): void {
  if (pendingUnlocks.length === 0) return;
  const deadline = Date.now() - PENDING_TTL_MS;

  pendingUnlocks = pendingUnlocks.filter((entry) => {
    const confirmed = lastAchievements.some((a) => a.id === entry.id && a.unlocked);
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
 */
function identifiedGameId(status: RetroArchStatus): number | null {
  if (status.kind !== "playing") return null;
  const verdict = logTail.verdict();
  if (verdict.kind !== "identified") return null;
  return verdictMatchesContent(verdict, status.game) ? verdict.gameId : null;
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
function caughtUpGameId(): number | null {
  const published = lastPublished;
  if (!published || published.syncing || published.suppressed || !published.session) return null;
  if (!sessionStartedAt) return null;
  if (published.session.startedAt !== sessionStartedAt.toISOString()) return null;
  // The game that state describes, not `LastGameID`: a state built from the
  // game's own payload is not syncing while the summary still names the
  // previous game.
  return published.game?.id ?? null;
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
  if (status.kind !== "playing") return;

  // Which game the definitions must describe. Without the log's id, the RA id
  // only becomes known once the summary has caught up with the session, which
  // is why this is not done at session start.
  const gameId = identifiedGameId(status) ?? caughtUpGameId();
  if (gameId !== null && gameId !== liveGameId) {
    liveGameId = gameId;
    history?.noteSessionGame(gameId);
    await live.setGame(gameId, connectCredentials, signal);
    standingsDue = { gameId, at: now + STANDINGS_DELAY_MS, attempt: 0 };
  }

  if (standingsDue !== null && standingsDue.gameId === liveGameId && now >= standingsDue.at) {
    const due = standingsDue;
    standingsDue = null;
    // Not awaited: the timers must start the instant the log says so, and a
    // standing that lands a second later simply appears on the next publish.
    void refreshStandings(due, signal);
  }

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
  if (!history || sessionStartedAt === null) return;

  // RA stamps unlocks to the second, in its own clock. A machine a few seconds
  // ahead of the server would drop an unlock earned in the first moments of a
  // session for being "before" it, so the boundary is deliberately soft. Being
  // generous costs nothing: the primary key on `unlock` makes a duplicate free,
  // and the previous session's rows live under a different session id.
  const floor = sessionStartedAt.getTime() - CLOCK_SKEW_TOLERANCE_MS;

  for (const achievement of lastAchievements) {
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

  if (now >= nextSummaryAllowedAt) {
    try {
      // These three are independent, so issue them together: the panel's first
      // paint waits on the slowest, not on their sum.
      const wantIcons = now >= nextConsoleIconsAllowedAt;
      const wantConsoles = now >= nextConsolesAllowedAt;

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
      if (liveGameId !== null && summary.LastGameID === liveGameId) {
        live.noteServerRichPresence(summary.RichPresenceMsg);
      }

      if (icons) {
        consoleIcons = icons;
        nextConsoleIconsAllowedAt = Date.now() + CONSOLE_ICONS_POLL_MS;
      }
      if (completion) {
        lastConsoles = toHudConsoles(completion, consoleIcons);
        nextConsolesAllowedAt = Date.now() + CONSOLES_POLL_MS;
      }

      noteApiSuccess();
      nextSummaryAllowedAt = Date.now() + config.pollIntervalMs;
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
  if (playing && Date.now() >= nextSentinelAllowedAt) {
    try {
      const counters = await fetchUserGameProgress(config, gameId, signal);
      noteApiSuccess();
      nextSentinelAllowedAt = Date.now() + sentinelInterval();

      const moved =
        counters !== null &&
        lastCounters !== null &&
        (counters.NumAchieved !== lastCounters.NumAchieved ||
          counters.NumAchievedHardcore !== lastCounters.NumAchievedHardcore);

      lastCounters = counters;
      if (moved) {
        gameSetWanted = true;
        burstUntil = Date.now() + BURST_DURATION_MS;
      }
    } catch (error) {
      backOffAfterFailure(error, "sentinel poll");
      return;
    }
  }

  // The expensive call: the full set, needed for the "still missing" list. Spent
  // only when something says it moved, or once per slow interval as a backstop.
  const gameChanged = gameId !== lastAchievementsGameId;
  if (gameSetWanted || gameChanged || Date.now() >= nextGameSetAllowedAt) {
    try {
      const progress: GameProgress = await fetchGameProgress(config, gameId, signal);
      lastAchievements = toHudAchievements(progress);
      lastAchievementsGameId = gameId;
      lastGameProgress = progress;
      recordServerUnlocks();
      gameSetWanted = false;
      noteApiSuccess();
      nextGameSetAllowedAt = Date.now() + config.pollIntervalMs;
      reconcilePending();
    } catch (error) {
      backOffAfterFailure(error, "game set poll");
    }
  }

  await refreshProgression(gameId, signal);
}

/**
 * The mode the medians must describe.
 *
 * `retroarch.cfg` answers this outright in the normal case; the unlock heuristic
 * only carries the first moments after a cold start, and mirrors what
 * `buildState` concludes so the radar never quotes the other population.
 */
function effectiveHardcore(): boolean {
  return hardcoreMode ?? (lastCounters?.NumAchievedHardcore ?? 0) > 0;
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
  status: Extract<RetroArchStatus, { kind: "playing" }>,
  now: number,
): Promise<boolean> {
  // An unknown ROM stays unknown while it is loaded, so the verdict is held for
  // the session. Otherwise the log moving on to the *next* ROM -- up to a
  // presence poll before GET_STATUS reports it, when switching from the quick
  // menu -- would bring the panel back on this one in between.
  const reason: Suppression | null =
    lastSuppression === "unrecognized"
      ? "unrecognized"
      : suppressionFor({
          verdict: logTail.verdict(),
          statusGame: status.game,
          sessionAgeMs: sessionStartedAt ? now - sessionStartedAt.getTime() : 0,
          cheevosEnabled: retroarchSettings?.cheevosEnabled ?? null,
          emptySet: setIsEmpty,
        });

  // The grace ran out with rcheevos still silent. Worth a line: the panel now
  // shows on a doubt, and a log format that changed would look exactly like this.
  const graceExpired =
    lastSuppression === "identifying" &&
    reason === null &&
    logTail.verdict().kind === "identifying";
  if (graceExpired) {
    log(
      `rcheevos had not identified ${status.game} after ${IDENTIFY_GRACE_MS} ms; ` +
        "showing the panel rather than hiding it on a guess",
    );
  }
  lastSuppression = reason;

  if (reason === null) return false;
  if (liveGameId !== null) {
    live.clear();
    liveGameId = null;
  }
  await publish(suppressedState(status, reason));
  return true;
}

async function tick(signal: AbortSignal): Promise<void> {
  const now = Date.now();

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
    if (sessionKey !== "") history?.endSession();
    sessionStartedAt = null;
    sessionKey = "";
    gameIdBeforeSession = null;
    setIsEmpty = false;
    lastSuppression = null;
    if (liveGameId !== null) {
      live.clear();
      liveGameId = null;
    }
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

  // New content loaded? Note when, so we can tell RA is still a game behind.
  if (status.kind === "playing") {
    const key = `${status.system}/${status.game}`;
    if (key !== sessionKey) {
      sessionKey = key;
      sessionStartedAt = new Date();
      gameIdBeforeSession = lastSummary?.LastGameID ?? null;
      log(`session started: ${key}`);
      // The RA game id is not known yet -- that is the whole reason `syncing`
      // exists -- so the row starts without one and `refreshLive` fills it in.
      history?.startSession(
        { gameId: null, system: status.system, game: status.game, hardcore: effectiveHardcore() },
        sessionStartedAt.getTime(),
      );
      // A new game invalidates everything we were holding about the last one.
      pendingUnlocks = [];
      lastCounters = null;
      burstUntil = 0;
      setIsEmpty = false;
      lastSuppression = null;
      // The previous game's definitions describe different memory entirely.
      live.clear();
      liveGameId = null;
      // A timestamped log is created fresh at every RetroArch launch. Waiting
      // out the recheck interval would leave the tap blind for up to 30 s at the
      // exact moment a session starts -- and rcheevos says whether RA knows this
      // ROM within a second or two of the load -- so re-resolve right now.
      nextLogPathCheckAt = 0;
      if (retroarchSettings) await refreshLogPath(retroarchSettings, now);
      // Refresh RA promptly rather than waiting out the current interval.
      nextSummaryAllowedAt = 0;
      nextSentinelAllowedAt = 0;
      nextGameSetAllowedAt = 0;
    }
  }

  // The local tap first: it is free, and it is the only source that can beat
  // the server to an unlock the player has already seen on screen.
  await drainLogTail();

  // Before any RA call: a game RA has nothing for must cost nothing.
  if (status.kind === "playing" && (await suppressIfPointless(status, now))) return;

  await runApiTasks(status, signal);

  await refreshLive(status, now, signal);

  const state = buildState(status);

  if (status.kind === "playing" && !setIsEmpty && setKnownEmpty(state)) {
    setIsEmpty = true;
    if (await suppressIfPointless(status, now)) return;
  }

  // Still waiting on RA to register the current game: come back in seconds, not
  // a minute. Without this the "syncing" placeholder lingered far too long.
  if (state.syncing && !apiFailing) {
    nextSummaryAllowedAt = Math.min(nextSummaryAllowedAt, Date.now() + SYNCING_POLL_MS);
  }

  // Publish every tick: the fingerprint check makes an unchanged state free,
  // while a local unlock reaches the panel within LOOP_MS.
  await publish(state);
}

async function main(): Promise<void> {
  let releaseLock: () => void;
  try {
    releaseLock = await acquireSingleInstanceLock("ra-hud");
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

  while (running) {
    await tick(controller.signal);
    if (!running) break;
    await sleep(LOOP_MS, controller.signal);
  }

  live.close();
  history?.close();
  releaseLock();
  log("stopped");
}

await main();
