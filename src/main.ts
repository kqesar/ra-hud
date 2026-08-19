import { loadConfig } from "./config.ts";
import {
  fetchCompletionProgress,
  fetchConsoleIcons,
  fetchGameProgress,
  fetchUserGameProgress,
  fetchUserSummary,
  RaApiError,
  type GameCounters,
  type GameProgress,
  type UserSummary,
} from "./ra-api.ts";
import { acquireSingleInstanceLock } from "./lock.ts";
import {
  getStatus,
  readRetroarchSettings,
  type RetroarchSettings,
  type RetroArchStatus,
} from "./retroarch.ts";
import { createLogTail, resolveLogPath } from "./retroarch-log.ts";
import { LiveLayer } from "./live.ts";
import { titlesLikelyMatch } from "./titles.ts";
import {
  applyPendingUnlocks,
  pendingUnlockFrom,
  SCHEMA_VERSION,
  stateFingerprint,
  toHudAchievements,
  toHudConsoles,
  toHudState,
  writeState,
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
let lastConsoles: HudConsole[] = [];
let nextConsolesAllowedAt = 0;
let consoleIcons = new Map<number, string>();
let nextConsoleIconsAllowedAt = 0;
let lastPublished: HudState | null = null;
let lastFingerprint = "";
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
const live = new LiveLayer(config);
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
      // Everything below is read from emulated RAM that no longer exists.
      // Carrying it over would leave the state file asserting a chest counter
      // and a running boss timer for a game that has been closed.
      trackers: [],
      leaderboards: [],
      challenges: [],
      memory: { available: false, reason: "no game loaded" },
    };
  }
  return emptyState(retroarchRunning);
}

async function publish(state: HudState): Promise<void> {
  const fingerprint = stateFingerprint(state);
  if (fingerprint === lastFingerprint) return;
  await writeState(config.statePath, state);
  lastFingerprint = fingerprint;
  lastPublished = state;
  log(
    `state: running=${state.retroarchRunning} content=${state.contentLoaded} ` +
      `(${state.detection}) game=${state.game?.title || "-"} ` +
      `progress=${state.progress ? `${state.progress.earned}/${state.progress.total}` : "-"} ` +
      `mode=${state.hardcore ? "hardcore" : "softcore"}(${state.hardcoreSource})` +
      (state.syncing ? " [syncing]" : "") +
      (state.stale ? " [stale]" : ""),
  );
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

  const raIsCaughtUp = titleMatches || idMovedOn || presenceIsForThisSession;
  const syncing = contentLoaded && sessionStartedAt !== null && !raIsCaughtUp;

  const state = toHudState(lastSummary, config, {
    retroarchRunning: true,
    contentLoaded,
    detection,
    session:
      playing && sessionStartedAt
        ? {
            system: status.system,
            game: status.game,
            startedAt: sessionStartedAt.toISOString(),
          }
        : null,
    syncing,
    hardcore: hardcoreMode,
  });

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
    memory: reading.memory,
    game:
      state.game && reading.richPresence !== null
        ? {
            ...state.game,
            richPresence: reading.richPresence,
            // When the string changed, not when it was last recomputed: this
            // field is fingerprinted, and a moving timestamp would republish
            // the whole state four times a second.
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

  const delay = Math.min(
    config.pollIntervalMs * 2 ** (consecutiveFailures - 1),
    MAX_BACKOFF_MS,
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
    for (const event of events.leaderboards) {
      if (event.kind === "submitted") {
        log(`leaderboard #${event.leaderboardId} submitted ${event.formatted}`);
      }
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

  // Which game the definitions must describe. The RA id only becomes known once
  // the summary has caught up with the session, which is why this is not done at
  // session start.
  const gameId = lastPublished?.syncing === false ? (lastSummary?.LastGameID ?? null) : null;
  if (gameId !== null && gameId !== liveGameId) {
    liveGameId = gameId;
    await live.setGame(gameId, connectCredentials, signal);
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
      // disagreement means our address space is wrong for this console.
      live.noteServerRichPresence(summary.RichPresenceMsg);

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

  const gameId = lastSummary?.LastGameID;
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
      gameSetWanted = false;
      noteApiSuccess();
      nextGameSetAllowedAt = Date.now() + config.pollIntervalMs;
      reconcilePending();
    } catch (error) {
      backOffAfterFailure(error, "game set poll");
    }
  }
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
    sessionStartedAt = null;
    sessionKey = "";
    gameIdBeforeSession = null;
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
      // A new game invalidates everything we were holding about the last one.
      pendingUnlocks = [];
      lastCounters = null;
      burstUntil = 0;
      // The previous game's definitions describe different memory entirely.
      live.clear();
      liveGameId = null;
      // A timestamped log is created fresh at every RetroArch launch. Waiting
      // out the recheck interval would leave the tap blind for up to 30 s at the
      // exact moment a session starts, so re-resolve on the next tick.
      nextLogPathCheckAt = 0;
      // Refresh RA promptly rather than waiting out the current interval.
      nextSummaryAllowedAt = 0;
      nextSentinelAllowedAt = 0;
      nextGameSetAllowedAt = 0;
    }
  }

  // The local tap first: it is free, and it is the only source that can beat
  // the server to an unlock the player has already seen on screen.
  await drainLogTail();

  await runApiTasks(status, signal);

  await refreshLive(status, now, signal);

  const state = buildState(status);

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

  log(
    `ra-hud started: user=${config.username} summaryInterval=${config.pollIntervalMs}ms ` +
      `sentinelInterval=${config.sentinelIntervalMs}ms ` +
      `presenceInterval=${PRESENCE_POLL_MS}ms cmdPort=${config.commandPort} ` +
      `logTail=${config.logTail} memoryInterval=${config.memoryIntervalMs}ms ` +
      `localRichPresence=${config.localRichPresence} trackers=${config.trackers} ` +
      `leaderboards=${config.leaderboards} state=${config.statePath}`,
  );

  while (running) {
    await tick(controller.signal);
    if (!running) break;
    await sleep(LOOP_MS, controller.signal);
  }

  live.close();
  releaseLock();
  log("stopped");
}

await main();
