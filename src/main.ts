import { loadConfig } from "./config.ts";
import {
  fetchCompletionProgress,
  fetchConsoleIcons,
  fetchGameProgress,
  fetchUserSummary,
  RaApiError,
  type GameProgress,
  type UserSummary,
} from "./ra-api.ts";
import { acquireSingleInstanceLock } from "./lock.ts";
import { getStatus, readHardcoreMode, type RetroArchStatus } from "./retroarch.ts";
import { titlesLikelyMatch } from "./titles.ts";
import {
  SCHEMA_VERSION,
  stateFingerprint,
  toHudAchievements,
  toHudConsoles,
  toHudState,
  writeState,
  type HudConsole,
  type HudGameAchievement,
  type HudState,
} from "./state.ts";

const config = loadConfig();

/**
 * Two independent cadences.
 *
 * Presence (is a game loaded?) is checked every couple of seconds, because the
 * panel must vanish promptly when the user drops back to the RetroArch menu or
 * quits. The RA API, whose data only changes every ~2 minutes, is polled on its
 * own much slower schedule. Coupling the two -- an earlier mistake -- left the
 * overlay on screen for up to a full minute after RetroArch closed.
 */
const PRESENCE_POLL_MS = 2_000;
const MAX_BACKOFF_MS = 10 * 60_000;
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
let nextApiAllowedAt = 0;
let consecutiveFailures = 0;
let apiFailing = false;
let warnedAboutCommandInterface = false;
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
  const achievements =
    state.game && state.game.id === lastAchievementsGameId ? lastAchievements : [];

  const withList: HudState = { ...state, achievements, consoles: lastConsoles };
  return apiFailing ? { ...withList, stale: true } : withList;
}

async function tick(signal: AbortSignal): Promise<void> {
  const status = await getStatus(config.commandPort);
  // One stat() in the steady state; only re-parsed when the file actually moves.
  hardcoreMode = await readHardcoreMode(config.retroarchConfigPaths);

  // Not running, or sitting in the menus: hide immediately and never call RA.
  if (status.kind === "absent" || status.kind === "menu") {
    sessionStartedAt = null;
    sessionKey = "";
    gameIdBeforeSession = null;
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
      // Refresh RA promptly rather than waiting out the current interval.
      nextApiAllowedAt = 0;
    }
  }

  if (Date.now() >= nextApiAllowedAt) {
    try {
      // These three are independent, so issue them together: the panel's first
      // paint waits on the slowest, not on their sum.
      const wantIcons = Date.now() >= nextConsoleIconsAllowedAt;
      const wantConsoles = Date.now() >= nextConsolesAllowedAt;

      const [summary, icons, completion] = await Promise.all([
        fetchUserSummary(config, signal),
        wantIcons ? fetchConsoleIcons(config, signal) : Promise.resolve(null),
        wantConsoles ? fetchCompletionProgress(config, signal) : Promise.resolve(null),
      ]);

      lastSummary = summary;

      if (icons) {
        consoleIcons = icons;
        nextConsoleIconsAllowedAt = Date.now() + CONSOLE_ICONS_POLL_MS;
      }
      if (completion) {
        lastConsoles = toHudConsoles(completion, consoleIcons);
        nextConsolesAllowedAt = Date.now() + CONSOLES_POLL_MS;
      }

      // The summary carries only counts and a handful of recent unlocks; the
      // full set (needed for the "still missing" list) needs the game id first.
      const gameId = summary.LastGameID;
      if (typeof gameId === "number") {
        const progress: GameProgress = await fetchGameProgress(config, gameId, signal);
        lastAchievements = toHudAchievements(progress);
        lastAchievementsGameId = gameId;
      }

      consecutiveFailures = 0;
      apiFailing = false;
      nextApiAllowedAt = Date.now() + config.pollIntervalMs;
    } catch (error) {
      consecutiveFailures += 1;
      apiFailing = true;
      const reason = error instanceof RaApiError ? error.message : String(error);
      log(`poll failed (${consecutiveFailures}): ${reason}`);
      nextApiAllowedAt =
        Date.now() +
        Math.min(
          config.pollIntervalMs * 2 ** (consecutiveFailures - 1),
          MAX_BACKOFF_MS,
        );
    }
  }

  const state = buildState(status);

  // Still waiting on RA to register the current game: come back in seconds, not
  // a minute. Without this the "syncing" placeholder lingered far too long.
  if (state.syncing && !apiFailing) {
    nextApiAllowedAt = Math.min(nextApiAllowedAt, Date.now() + SYNCING_POLL_MS);
  }

  // Publish every tick: the fingerprint check makes an unchanged state free,
  // while presence changes reach the panel within PRESENCE_POLL_MS.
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
    `ra-hud started: user=${config.username} apiInterval=${config.pollIntervalMs}ms ` +
      `presenceInterval=${PRESENCE_POLL_MS}ms cmdPort=${config.commandPort} ` +
      `state=${config.statePath}`,
  );

  while (running) {
    await tick(controller.signal);
    if (!running) break;
    await sleep(PRESENCE_POLL_MS, controller.signal);
  }

  releaseLock();
  log("stopped");
}

await main();
