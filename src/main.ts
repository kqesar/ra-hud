import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { log } from "./log.ts";
import { loadConfig } from "./config.ts";
import { acquireSingleInstanceLock } from "./lock.ts";
import {
  getStatus,
  readRetroarchSettings,
  type RetroarchSettings,
  type RetroArchStatus,
} from "./retroarch.ts";
import { createLogTail, resolveLogPath, verdictMatchesContent } from "./retroarch-log.ts";
import { LiveLayer } from "./live.ts";
import { History } from "./history.ts";
import { caughtUpGameId, newSession, type Session } from "./session.ts";
import { runOwed } from "./owed.ts";
import { GameData, PENDING_TTL_MS } from "./game-data.ts";
import {
  buildState,
  hiddenState,
  suppressedState,
  type StateInputs,
} from "./build-state.ts";
import { ApiTasks, PLACEMENT_DELAY_MS, STANDINGS_DELAY_MS } from "./api-tasks.ts";
import { BACKUP_CHECK_MS, backupIfDue } from "./backup.ts";
import { familyOf, keepSitting, UNKNOWN_SITTING_MIN_MS } from "./family.ts";
import { retroarchIsTestLaunch } from "./retroarch-process.ts";
import { createNotifier, WATCHDOG_PING_MS } from "./notify.ts";
import { nextStep, StepGate, stepInputOf } from "./next-step.ts";
import { PanelPrefs } from "./panel-prefs.ts";
import { budgetLine, requestBudget, type BudgetSnapshot } from "./request-budget.ts";
import { listCaptures, pickCapture } from "./captures.ts";
import { assembleRecap } from "./recap.ts";
import { IDENTIFY_GRACE_MS, suppressionFor, type Suppression } from "./suppression.ts";
import { openMediaCache, type MediaCache } from "./media-cache.ts";
import {
  liveFingerprint,
  mediaUrlsOf,
  pendingUnlockFrom,
  slowFingerprint,
  writeLiveState,
  writeSlowState,
  type HudRecap,
  type HudState,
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
/** A timestamped log rotates per RetroArch launch; re-resolve occasionally. */
const LOG_PATH_RECHECK_MS = 30_000;
/**
 * While RA is still describing the previous game, poll hard instead of waiting
 * out the normal interval: the panel is showing a "syncing" placeholder and the
 * whole point is to replace it as soon as RA catches up.
 */
const SYNCING_POLL_MS = 3_000;

/** The game being played: its lists, counters, subsets and pending unlocks. */
const game = new GameData();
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
    log.warn("history.failed", `session history disabled: ${String(error)}`);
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

/** Every RetroAchievements call, on its own schedules; see `src/api-tasks.ts`. */
const tasks = new ApiTasks({
  config,
  game,
  live,
  history,
  log,
  session: () => session,
  credentials: () => connectCredentials,
  mode: () => sessionMode().hardcore,
  identified: (status) => identifiedGameId(status),
  reconcilePending: () => reconcilePending(),
});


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

/**
 * Everything the state assembly reads, gathered at the moment of publishing;
 * see `src/build-state.ts`. Identifying the content latches its id on the
 * session, which is why it happens here and not in the assembly.
 */
function stateInputs(status: RetroArchStatus): StateInputs {
  return {
    config,
    now: Date.now(),
    status,
    summary: tasks.summary,
    session,
    identifiedId: identifiedGameId(status),
    mode: sessionMode(),
    game,
    history,
    live,
    consoles: tasks.consoles,
    weekly: tasks.weekly?.weekly ?? null,
    capture: capture?.url != null ? { achievementId: capture.achievementId, url: capture.url } : null,
    logTap: logTapActive(),
    apiFailing: tasks.schedule.apiFailing,
    previous: lastPublished,
    recap: heldRecap(),
    requests: budget,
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
/** The achievements pinned in the panel, for "À faire maintenant"; see src/panel-prefs.ts. */
const panelPrefs = new PanelPrefs(join(dirname(config.statePath), "panel-prefs.json"), (message) =>
  log.warn("prefs.invalid", message),
);
const stepGate = new StepGate();

/**
 * "À faire maintenant" for the state about to be published, through the
 * three-second gate; what it shows is what the session log records.
 */
function withNextStep(state: HudState, now: number): HudState {
  const pins = state.game?.id != null ? panelPrefs.pinnedFor(state.game.id) : [];
  const change = stepGate.update(nextStep(stepInputOf(state, pins)), now);
  if (change.disappeared) {
    history?.suggestionHidden(now);
    log.info("next.hidden", `"à faire maintenant" gone: ${change.disappeared.title}`, {
      achievementId: change.disappeared.id,
    });
  }
  if (change.appeared) {
    history?.suggestionShown(change.appeared.id, now);
    log.info("next.shown", `"à faire maintenant": ${change.appeared.title} (${change.appeared.missing.join(", ")})`, {
      achievementId: change.appeared.id,
      reason: change.appeared.reason,
    });
  }
  return change.shown === state.next ? state : { ...state, next: change.shown };
}

async function publish(state: HudState): Promise<void> {
  state = withNextStep(state, Date.now());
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
    log.info(
      "state",
      `state: running=${state.retroarchRunning} content=${state.contentLoaded} ` +
        `(${state.detection}) game=${state.game?.title || "-"} ` +
        `progress=${state.progress ? `${state.progress.earned}/${state.progress.total}` : "-"} ` +
        `mode=${state.hardcore ? "hardcore" : "softcore"}(${state.hardcoreSource})` +
        (state.syncing ? " [syncing]" : "") +
        (state.stale ? " [stale]" : "") +
        (state.suppressed ? ` [suppressed: ${state.suppressed}]` : ""),
      {
        gameId: state.game?.id ?? null,
        contentLoaded: state.contentLoaded,
        earned: state.progress?.earned ?? null,
        hardcore: state.hardcore,
        suppressed: state.suppressed,
      },
    );
  }

  if (live !== lastLiveFingerprint || rewriteForMedia) {
    await writeLiveState(config.livePath, state, localise);
    lastLiveFingerprint = live;
  }

  lastPublished = state;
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
    log.info("logtap", `instant unlock detection: following ${resolved}`);
  } else {
    log.warn(
      "logtap.unavailable",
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
        log.info("leaderboard.submitted", `leaderboard #${event.leaderboardId} submitted ${event.formatted}`, {
          leaderboardId: event.leaderboardId,
        });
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
  const list = game.all();
  for (const event of events.unlocks) {
    const known = list.find((a) => a.id === event.achievementId);
    if (!known) {
      // An id we do not hold: a different game, or a set we have yet to fetch.
      game.setWanted = true;
      continue;
    }
    if (known.unlocked) continue;
    if (game.pending.some((p) => p.id === event.achievementId)) continue;

    game.pending.push(pendingUnlockFrom(known, sessionMode().hardcore ?? false, new Date()));
    const followedSuggestion = history?.recordUnlock({
      achievementId: known.id,
      points: known.points,
      hardcore: sessionMode().hardcore ?? false,
    });
    if (followedSuggestion) {
      log.info("next.hit", `"à faire maintenant" followed: ${known.title}`, { achievementId: known.id });
    }
    log.info("unlock.local", `local unlock: ${known.title} (#${known.id}, ${known.points} pts${known.set ? `, ${known.set}` : ""})`, {
      achievementId: known.id,
      points: known.points,
      set: known.set,
    });
    // A subset unlock is confirmed on the subset's own list; refetching the core
    // set for it would spend the heavy request on a list that cannot move.
    const subset = game.subsets.subsetOf(known.id);
    if (subset !== null) game.subsets.want(subset, Date.now());
    else detected = true;
  }

  if (detected) {
    // Confirm against the server, and expect neighbours to follow.
    game.setWanted = true;
    tasks.schedule.burst(Date.now());
  }
}

/** Drop pending unlocks the server confirmed, or ones it never will. */
function reconcilePending(): void {
  for (const id of game.reconcilePending(Date.now())) {
    log.warn("unlock.expired", `dropping unconfirmed local unlock #${id} after ${PENDING_TTL_MS} ms`, { achievementId: id });
  }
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
    game.newLiveGame(gameId, live.subsets(), now);
    if (live.subsets().length > 0) {
      log.info("subsets", `subsets: ${live.subsets().map((x) => `${x.title} (${x.gameId})`).join(", ")}`, { gameId });
    }
    session.standingsDue = { gameId, at: now + STANDINGS_DELAY_MS, attempt: 0 };
    session.placementDue = { gameId, at: now + PLACEMENT_DELAY_MS, attempt: 0 };
    // The web set usually arrives first, at the same game change.
    if (game.achievementsGameId === gameId) await tasks.checkSetRevision(gameId, signal);
  }

  // Not awaited: the timers must start the instant the log says so, and a
  // standing that lands a second later simply appears on the next publish.
  void runOwed(session, tasks.placementJob, now, signal, tasks.owedContext);
  if (config.leaderboards) void runOwed(session, tasks.standingsJob, now, signal, tasks.owedContext);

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
    state.game.id === game.achievementsGameId &&
    game.achievements.length === 0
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
    log.warn(
      "verdict.timeout",
      `rcheevos had not identified ${status.game} after ${IDENTIFY_GRACE_MS} ms; ` +
        "showing the panel rather than hiding it on a guess",
    );
  }
  // RA does not know this ROM: a randomizer seed, a hack. No game id, so no
  // per-game figure uses it, but it is an evening of play: filed under its
  // family for the overview, and dropped at closing if it was only a test.
  if (reason === "unrecognized" && current.suppression !== "unrecognized" && history) {
    const verdict = logTail.verdict();
    const family = familyOf(verdict.kind === "unrecognized" ? verdict.content : null, status.game);
    history.noteSessionFamily(family);
    const kept = current.testLaunch ? "not kept: test launch" : `kept under "${family}" if it lasts`;
    log.info("content.unknown", `unknown to RetroAchievements: ${status.game}, ${kept}`, { family });
  }
  current.suppression = reason;

  if (reason === null) return false;
  if (current.liveGameId !== null) {
    live.clear();
    current.liveGameId = null;
  }
  await publish(suppressedState(stateInputs(status), status, reason));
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
  const sessions = history;
  // A ROM RA does not know was hidden throughout; a recap would be its first appearance.
  if (!sessions || ended.suppression === "unrecognized") return null;
  const boards = sessions.sessionBoards().map((id) => {
    const info = live.leaderboardInfo(id);
    return { id, title: info?.title ?? `#${id}`, stats: sessions.statsFor(id, info?.lowerIsBetter ?? true) };
  });
  return assembleRecap({
    game: lastPublished?.game?.title || ended.key.slice(ended.key.indexOf("/") + 1),
    startedAt: ended.startedAt.getTime(),
    endedAt: now,
    unlocks: sessions.sessionUnlocks(),
    // A subset unlock is one of the evening's too.
    achievements: game.all(),
    boards,
  });
}

/**
 * Close the current session, if there is one. The single place a session ends:
 * leaving for the menu and loading different content both come through here, so
 * what a session held cannot outlive it by being forgotten in one of two lists.
 */
/**
 * The rich presence the session last showed, for the next sitting's "last
 * time" -- only when the last state published describes this session's game,
 * since a session that never got past syncing still shows the previous one.
 */
function lastPresence(ended: Session): string | null {
  const shown = lastPublished?.game;
  if (!shown || ended.liveGameId === null || shown.id !== ended.liveGameId) return null;
  return shown.richPresence || null;
}

/**
 * Close the session's row in the log: kept with where it ended, or, for content
 * RA does not know, dropped when it was too short to be anything but a test.
 */
function closeHistorySession(ended: Session, now: number): void {
  if (!history) return;
  if (ended.testLaunch) {
    history.discardSession();
    log.info("session.discarded", `session not recorded: ${ended.key} ran in a test launch (--appendconfig)`, {
      reason: "test-launch",
    });
    return;
  }
  if (!keepSitting(ended.suppression === "unrecognized", now - ended.startedAt.getTime())) {
    history.discardSession();
    log.info(
      "session.discarded",
      `session not recorded: ${ended.key} lasted under ${UNKNOWN_SITTING_MIN_MS / 60_000} min, unknown to RetroAchievements`,
      { reason: "short-unknown" },
    );
    return;
  }
  history.endSession(now, lastPresence(ended));
}

function endSession(): void {
  if (!session) return;
  // Before the log closes the session: it is what the recap reads.
  recap = recapOf(session, Date.now());
  closeHistorySession(session, Date.now());
  if (session.liveGameId !== null) live.clear();
  game.endSession(Date.now());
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
  session = newSession(key, new Date(), tasks.summary?.LastGameID ?? null);
  session.testLaunch = await retroarchIsTestLaunch(config.procDir);
  log.info("session.start", `session started: ${key}${session.testLaunch ? " (test launch, not recorded)" : ""}`, {
    key,
    testLaunch: session.testLaunch,
  });
  // The RA game id is not known yet -- that is the whole reason `syncing`
  // exists -- so the row starts without one and `refreshLive` fills it in.
  // Before the counters reset below: `effectiveHardcore` may still need them.
  history?.startSession(
    { gameId: null, system: status.system, game: status.game, hardcore: tasks.effectiveHardcore() },
    session.startedAt.getTime(),
  );
  // What described the previous content's play; see `GameData.newContent`.
  game.newContent();
  // The previous game's definitions describe different memory entirely.
  live.clear();
  // A timestamped log is created fresh at every RetroArch launch. Waiting out
  // the recheck interval would leave the tap blind for up to 30 s at the exact
  // moment a session starts -- and rcheevos says whether RA knows this ROM
  // within a second or two of the load -- so re-resolve right now.
  nextLogPathCheckAt = 0;
  if (retroarchSettings) await refreshLogPath(retroarchSettings, now);
  // Refresh RA promptly rather than waiting out the current interval.
  tasks.schedule.newContent();
}

/**
 * The request budget's last snapshot, refreshed every five minutes for the
 * dashboard, and a line in the journal every hour. See `src/request-budget.ts`.
 */
let budget: BudgetSnapshot | null = null;
let nextBudgetAt = 0;
let nextBudgetLogAt = Date.now() + 60 * 60_000;

function refreshBudget(now: number): void {
  if (now >= nextBudgetAt) {
    budget = requestBudget.snapshot(now);
    nextBudgetAt = now + 5 * 60_000;
  }
  if (now >= nextBudgetLogAt) {
    const snapshot = requestBudget.snapshot(now);
    log.info("budget", budgetLine(snapshot), { requests: snapshot.total, throttled: snapshot.throttled });
    nextBudgetLogAt = now + 60 * 60_000;
  }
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
    if (path) log.info("backup", `session log backed up to ${path}`);
  } catch (error) {
    log.warn("backup.failed", `session log backup failed: ${String(error)}`);
  }
}

async function tick(signal: AbortSignal): Promise<void> {
  const now = Date.now();
  await backupHistory(now);
  refreshBudget(now);

  // Presence and the config file are checked on their own cadence: the loop
  // itself runs far faster than either needs.
  if (now >= nextPresenceAt) {
    nextPresenceAt = now + PRESENCE_POLL_MS;
    lastStatus = await getStatus(config.commandPort);
    // One stat() in the steady state; only re-parsed when the file moves.
    await panelPrefs.refresh();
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
    await publish(hiddenState(stateInputs(status), status.kind !== "absent"));
    return;
  }

  if (status.kind === "unknown" && !warnedAboutCommandInterface) {
    warnedAboutCommandInterface = true;
    log.warn(
      "detection.fallback",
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

  await tasks.run(status, signal);
  if (status.kind === "playing") await tasks.refreshWeekly(now, signal);

  await refreshLive(status, now, signal);

  // Off the last publish: the latest unlock it showed is at most one tick old.
  await refreshCapture(lastPublished?.recent[0]?.id ?? null, now);

  const state = buildState(stateInputs(status));
  // The RA title, once the state describes the session's game: the session row
  // only has the content's file name.
  if (session && state.game && state.game.id === session.liveGameId) history?.noteSessionTitle(state.game.title);

  if (status.kind === "playing" && session && !session.setIsEmpty && setKnownEmpty(state)) {
    session.setIsEmpty = true;
    if (await suppressIfPointless(session, status, now)) return;
  }

  // Still waiting on RA to register the current game: come back in seconds, not
  // a minute. Without this the "syncing" placeholder lingered far too long.
  if (state.syncing && !tasks.schedule.apiFailing) {
    tasks.schedule.summaryAt = Math.min(tasks.schedule.summaryAt, Date.now() + SYNCING_POLL_MS);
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
    log.info("shutdown", `received ${signalName}, shutting down`);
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
      mediaCache = await openMediaCache(config.mediaCacheDir, (message) => log.info("media", message));
      lastMediaSize = mediaCache.size();
    } catch (error) {
      log.warn("media.failed", `media cache disabled: ${String(error)}`);
    }
  }

  log.info(
    "start",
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
  // systemd's watchdog: pinged on a timer, so a blocked event loop goes
  // silent; and only while ticks keep finishing, so a hung one does too. The
  // monotonic clock, since a suspended laptop's wall clock jumps. See src/notify.ts.
  const notifier = createNotifier(process.env, undefined, (message) => log.warn("notify.failed", message));
  let lastTickEndedAt = performance.now();
  const watchdog = setInterval(() => notifier.alive(performance.now() - lastTickEndedAt), WATCHDOG_PING_MS);
  while (running) {
    try {
      await tick(controller.signal);
    } catch (error) {
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      const now = Date.now();
      if (message !== lastTickError || now - lastTickErrorAt >= 60_000) {
        log.error("tick.failed", `tick failed: ${message}`);
        lastTickError = message;
        lastTickErrorAt = now;
      }
    }
    lastTickEndedAt = performance.now();
    // Up once a whole tick has run, failed or not: a failing tick is retried, not fatal.
    notifier.ready();
    if (!running) break;
    await sleep(LOOP_MS, controller.signal);
  }

  clearInterval(watchdog);
  live.close();
  if (session) closeHistorySession(session, Date.now());
  history?.close();
  releaseLock();
  log.info("stop", "stopped");
}

await main();
