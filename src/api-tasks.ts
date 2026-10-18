import {
  ApiSchedule,
  CONSOLE_ICONS_POLL_MS,
  CONSOLES_POLL_MS,
  THROTTLED_BACKOFF_MS,
} from "./api-schedule.ts";
import type { Config } from "./config.ts";
import type { GameData, Placement } from "./game-data.ts";
import type { History } from "./history.ts";
import { mergeStandings } from "./leaderboards.ts";
import type { LiveLayer } from "./live.ts";
import type { Log } from "./log.ts";
import { readCachedProgression, writeCachedProgression } from "./missables.ts";
import type { OwedContext, OwedJob } from "./owed.ts";
import {
  fetchAchievementDistribution,
  fetchAchievementOfTheWeek,
  fetchCompletionProgress,
  fetchConsoleIcons,
  fetchGameLeaderboards,
  fetchGameProgress,
  fetchGameProgression,
  fetchUserGameLeaderboards,
  fetchUserGameRank,
  fetchUserProgress,
  fetchUserSummary,
  parseRaDate,
  RaApiError,
  type UserSummary,
} from "./ra-api.ts";
import type { ConnectCredentials } from "./ra-connect.ts";
import type { RetroArchStatus } from "./retroarch.ts";
import type { Session } from "./session.ts";
import { toHudAchievements, toHudConsoles, type HudConsole, type HudWeekly } from "./state.ts";
import { readCachedWeekly, toHudWeekly, weeklyDueAt, writeCachedWeekly } from "./weekly.ts";

/**
 * Every call the daemon makes to RetroAchievements, each on its own schedule.
 *
 * The polled calls (summary, sentinel, the game's set) share one backoff in
 * `ApiSchedule`. The decorations -- subsets, medians, the achievement of the
 * week, standings, placement -- each keep their own retry, so a failure there
 * never slows the polls the panel depends on. Moved out of `main.ts` with its
 * state; what it needs from the rest of the daemon is passed in.
 */

/** How long after the live layer loads a game its standings are fetched. See `Session`. */
export const STANDINGS_DELAY_MS = 10_000;
/** Placement is owed after the standings, so the two never share a burst. */
export const PLACEMENT_DELAY_MS = 20_000;
/** A set with no progression data will not grow one this session. Ask rarely. */
const PROGRESSION_RETRY_MS = 10 * 60_000;
/** Kept out of the game-load burst, like the standings. */
const WEEKLY_DELAY_MS = 30_000;
/** After a failure; a 429 waits the throttle floor. */
const WEEKLY_RETRY_MS = 60 * 60_000;
/** How far before a session's start an RA-stamped unlock may still belong to it. */
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

export type ApiDeps = {
  config: Config;
  game: GameData;
  live: LiveLayer;
  history: History | null;
  log: Log;
  /** The session in force, if any. */
  session: () => Session | null;
  /** RetroArch's RA credentials, for Connect. */
  credentials: () => ConnectCredentials | null;
  /** The session's mode as the log or retroarch.cfg says, null when neither does. */
  mode: () => boolean | null;
  /** The RA id the log identified the content as; latches it on the session. */
  identified: (status: RetroArchStatus) => number | null;
  /** Drop pending unlocks the server confirmed; logs the ones that expired. */
  reconcilePending: () => void;
};

export class ApiTasks {
  /** When each polled call may next go out, and the shared backoff. */
  readonly schedule: ApiSchedule;
  /** RA's latest user summary; null before the first one. */
  summary: UserSummary | null = null;
  /** The library breakdown, RA's "Progression Status". */
  consoles: HudConsole[] = [];
  private consoleIcons = new Map<number, string>();
  /** The achievement of the week as last fetched or read from disk; see `src/weekly.ts`. */
  weekly: { fetchedAt: number; weekly: HudWeekly } | null = null;
  private weeklyLoaded = false;
  private nextWeeklyAt = 0;
  private readonly deps: ApiDeps;

  constructor(deps: ApiDeps) {
    this.deps = deps;
    this.schedule = new ApiSchedule(deps.config.pollIntervalMs, deps.config.sentinelIntervalMs);
  }

  /** For `runOwed`: who is in force, which clock, where to say why it failed. */
  readonly owedContext: OwedContext = {
    current: () => this.deps.session(),
    clock: Date.now,
    log: (message) => this.deps.log.warn("owed.failed", message),
  };

  /**
   * RA's view of this game's leaderboards: the #1 on each, and the player's own
   * best and rank. Owed once per game and again after a submission. Standings
   * move on other people's schedules rather than the player's, so putting them
   * on a poll would be spending requests to watch paint dry. A game with no
   * leaderboards at all costs two small requests, once.
   */
  readonly standingsJob: OwedJob<ReturnType<typeof mergeStandings>> = {
    key: "standingsDue",
    label: "leaderboard standings",
    fetch: async (gameId, signal) => {
      const [game, user] = await Promise.all([
        fetchGameLeaderboards(this.deps.config, gameId, signal),
        fetchUserGameLeaderboards(this.deps.config, gameId, signal),
      ]);
      return mergeStandings(game, user);
    },
    apply: (standings, gameId) => {
      this.deps.live.setStandings(standings);
      if (standings.size > 0) {
        this.deps.log.info("standings", `leaderboard standings: ${standings.size} board(s) for game ${gameId}`, { gameId });
      }
    },
  };

  /** Your rank and the spread of unlock counts, for "SUR CE JEU". */
  readonly placementJob: OwedJob<Placement> = {
    key: "placementDue",
    label: "placement",
    fetch: async (gameId, signal) => {
      const rank = await fetchUserGameRank(this.deps.config, gameId, signal);
      const distribution = await fetchAchievementDistribution(this.deps.config, gameId, this.effectiveHardcore(), signal);
      return { gameId, rank, distribution };
    },
    apply: (result) => {
      this.deps.game.placement = result;
    },
  };

  /**
   * The mode the medians must describe.
   *
   * The log or `retroarch.cfg` answers this outright in the normal case; the
   * unlock heuristic only carries the first moments after a cold start, and
   * mirrors what the state assembly concludes so the radar never quotes the
   * other population.
   */
  effectiveHardcore(): boolean {
    return this.deps.mode() ?? (this.deps.game.counters?.NumAchievedHardcore ?? 0) > 0;
  }

  /** Push every polled RA call out by the shared backoff; see `ApiSchedule.failed`. */
  private backOff(error: unknown, what: string): void {
    const throttled = error instanceof RaApiError && error.status === 429;
    const delay = this.schedule.failed(throttled, Date.now());
    const reason = error instanceof RaApiError ? error.message : String(error);
    // The delay chosen, so a throttle's floor is visible next to its cause.
    this.deps.log.warn(
      "ra.failed",
      `${what} failed (${this.schedule.consecutiveFailures}): ${reason}; next try in ${Math.round(delay / 1000)} s`,
      { what, failures: this.schedule.consecutiveFailures, throttled, retryInS: Math.round(delay / 1000) },
    );
  }

  /**
   * Log unlocks the server reports for the current session.
   *
   * The log tap is the fast path and normally gets there first, but it is
   * optional -- `RA_LOG_TAIL=false`, or RetroArch not logging to a file at all.
   * Without this backstop the session line would sit at zero for anyone in that
   * configuration, which is a broken feature rather than a degraded one.
   * Duplicates are free: the primary key on `unlock` makes the second report of
   * the same unlock a no-op.
   */
  private recordServerUnlocks(): void {
    const { history, game } = this.deps;
    const session = this.deps.session();
    if (!history || !session) return;

    // RA stamps unlocks to the second, in its own clock. A machine a few seconds
    // ahead of the server would drop an unlock earned in the first moments of a
    // session for being "before" it, so the boundary is deliberately soft. Being
    // generous costs nothing: the primary key on `unlock` makes a duplicate free,
    // and the previous session's rows live under a different session id.
    const floor = session.startedAt.getTime() - CLOCK_SKEW_TOLERANCE_MS;

    for (const achievement of game.all()) {
      if (!achievement.unlocked) continue;
      const at = parseRaDate(achievement.unlockedAt);
      // Earned in an earlier sitting: not this session's doing.
      if (!at || at.getTime() < floor) continue;
      const followedSuggestion = history.recordUnlock(
        { achievementId: achievement.id, points: achievement.points, hardcore: achievement.hardcore },
        at.getTime(),
      );
      // The log tap missed it; the server's word credits the suggestion all the same.
      if (followedSuggestion) {
        this.deps.log.info("next.hit", `"à faire maintenant" followed: ${achievement.title}`, { achievementId: achievement.id });
      }
    }
  }

  /** The three polled RA calls, each on its own schedule, then the decorations. */
  async run(status: RetroArchStatus, signal: AbortSignal): Promise<void> {
    const { config, game, live } = this.deps;
    const api = this.schedule;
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

        this.summary = summary;
        // RA is a free oracle for the local evaluator: it publishes the string
        // real rcheevos computed, a couple of minutes late. Persistent
        // disagreement means our address space is wrong for this console. Only
        // while the summary describes the loaded script's game, though: the live
        // layer starts on rcheevos' id, before RA has registered the session, and
        // the previous game's string would count against a correct evaluator.
        const liveGameId = this.deps.session()?.liveGameId ?? null;
        if (liveGameId !== null && summary.LastGameID === liveGameId) {
          live.noteServerRichPresence(summary.RichPresenceMsg);
        }

        if (icons) {
          this.consoleIcons = icons;
          api.consoleIconsAt = Date.now() + CONSOLE_ICONS_POLL_MS;
        }
        if (completion) {
          this.consoles = toHudConsoles(completion, this.consoleIcons);
          api.consolesAt = Date.now() + CONSOLES_POLL_MS;
        }

        api.succeeded();
        api.summaryAt = Date.now() + config.pollIntervalMs;
      } catch (error) {
        this.backOff(error, "summary poll");
        return;
      }
    }

    const gameId = this.deps.identified(status) ?? this.summary?.LastGameID;
    if (typeof gameId !== "number") return;

    // The sentinel only makes sense while a game is actually being played: paused
    // or menu-bound, nothing can move, and the request would be pure noise.
    const playing = status.kind === "playing" && !status.paused;
    if (playing && Date.now() >= api.sentinelAt) {
      try {
        // The subsets ride on the same request: the endpoint takes a list.
        const subsetIds = game.subsets.parent() === gameId ? game.subsets.ids() : [];
        const all = await fetchUserProgress(config, [gameId, ...subsetIds], signal);
        const counters = all.get(gameId) ?? null;
        api.succeeded();
        api.sentinelAt = Date.now() + api.sentinelInterval(Date.now());

        for (const id of subsetIds) {
          const current = all.get(id);
          const before = game.subsetCounters.get(id);
          if (
            current &&
            before &&
            (current.NumAchieved !== before.NumAchieved || current.NumAchievedHardcore !== before.NumAchievedHardcore)
          ) {
            game.subsets.want(id, Date.now());
          }
          if (current) game.subsetCounters.set(id, current);
        }

        const moved =
          counters !== null &&
          game.counters !== null &&
          (counters.NumAchieved !== game.counters.NumAchieved ||
            counters.NumAchievedHardcore !== game.counters.NumAchievedHardcore);

        game.counters = counters;
        if (moved) {
          game.setWanted = true;
          api.burst(Date.now());
        }
      } catch (error) {
        this.backOff(error, "sentinel poll");
        return;
      }
    }

    // The expensive call: the full set, needed for the "still missing" list. Spent
    // only when something says it moved, or once per slow interval as a backstop.
    const gameChanged = gameId !== game.achievementsGameId;
    if (game.setWanted || gameChanged || Date.now() >= api.gameSetAt) {
      try {
        const progress = await fetchGameProgress(config, gameId, signal);
        game.achievements = toHudAchievements(progress);
        game.achievementsGameId = gameId;
        game.progress = progress;
        this.recordServerUnlocks();
        game.setWanted = false;
        api.succeeded();
        api.gameSetAt = Date.now() + config.pollIntervalMs;
        this.deps.reconcilePending();
        await this.checkSetRevision(gameId, signal);
      } catch (error) {
        this.backOff(error, "game set poll");
      }
    }

    await this.refreshSubset(gameId, signal);
    await this.refreshProgression(gameId, signal);
  }

  /**
   * Reload the live layer's logic when the web set says the cached logic is out
   * of date. Judged once per game load and free in the normal case: both id lists
   * are already in hand. See src/set-revision.ts.
   */
  async checkSetRevision(gameId: number, signal: AbortSignal): Promise<void> {
    const { game, live } = this.deps;
    if (game.achievementsGameId !== gameId) return;
    const web = new Map([[gameId, game.achievements.map((a) => a.id)]]);
    if (game.subsets.parent() === gameId) for (const [id, ids] of game.subsets.webIds()) web.set(id, ids);
    const reloaded = await live.checkRevision(gameId, web, this.deps.credentials(), signal);
    // Reloading dropped the standings; owe them again rather than wait for a submission.
    const session = this.deps.session();
    if (reloaded && session && session.liveGameId === gameId) {
      session.standingsDue = { gameId, at: Date.now() + STANDINGS_DELAY_MS, attempt: 0 };
    }
  }

  /**
   * One subset's web list, when its turn has come (see `Subsets`). Outside the
   * shared backoff, like the medians: a subset decorates the panel, and its
   * failure must not slow the polls the rest of the panel depends on.
   */
  private async refreshSubset(gameId: number, signal: AbortSignal): Promise<void> {
    const { game } = this.deps;
    if (game.subsets.parent() !== gameId) return;
    const due = game.subsets.due(Date.now());
    if (due === null) return;
    try {
      const progress = await fetchGameProgress(this.deps.config, due, signal);
      if (game.subsets.parent() !== gameId) return;
      game.subsets.fetched(due, toHudAchievements(progress), Date.now());
      this.recordServerUnlocks();
      this.deps.reconcilePending();
      await this.checkSetRevision(gameId, signal);
    } catch (error) {
      const throttled = error instanceof RaApiError && error.status === 429;
      game.subsets.failed(due, throttled ? THROTTLED_BACKOFF_MS : 0, Date.now());
      this.deps.log.warn("subset.failed", `subset ${due} list unavailable: ${(error as Error).message}`, { gameId: due });
    }
  }

  /**
   * The achievement of the week: from the disk cache while it is current, else
   * one request, a day at most. Only while a game has been loaded for a while --
   * the panel only shows then, and the game-load burst is the moment RA answers
   * 429. Outside the shared backoff: a missing weekly line costs nothing else.
   */
  async refreshWeekly(now: number, signal: AbortSignal): Promise<void> {
    const { config, log } = this.deps;
    const session = this.deps.session();
    if (!session || now - session.startedAt.getTime() < WEEKLY_DELAY_MS || now < this.nextWeeklyAt) return;
    if (!this.weeklyLoaded) {
      this.weeklyLoaded = true;
      this.weekly = await readCachedWeekly(config.patchCacheDir);
    }
    if (now < weeklyDueAt(this.weekly)) {
      this.nextWeeklyAt = weeklyDueAt(this.weekly);
      return;
    }
    try {
      const fresh = toHudWeekly(await fetchAchievementOfTheWeek(config, signal), config.username);
      this.weekly = { fetchedAt: Date.now(), weekly: fresh };
      this.nextWeeklyAt = weeklyDueAt(this.weekly);
      log.info("weekly", `achievement of the week: ${fresh.title} (${fresh.gameTitle})`, { achievementId: fresh.achievementId });
      try {
        await writeCachedWeekly(config.patchCacheDir, fresh, this.weekly.fetchedAt);
      } catch (error) {
        log.warn("cache.failed", `achievement of the week not cached: ${String(error)}`);
      }
    } catch (error) {
      const throttled = error instanceof RaApiError && error.status === 429;
      this.nextWeeklyAt = Date.now() + Math.max(WEEKLY_RETRY_MS, throttled ? THROTTLED_BACKOFF_MS : 0);
      log.warn("weekly.failed", `achievement of the week unavailable: ${(error as Error).message}`);
    }
  }

  /**
   * Median unlock times for the current game, for the missable radar.
   *
   * Deliberately outside the shared backoff: this is an optional embellishment on
   * one game, and a set RA has no progression data for must not slow down the
   * summary and sentinel polls the rest of the panel depends on. A failure costs
   * the radar and nothing else, and is retried on the next cadence.
   */
  private async refreshProgression(gameId: number, signal: AbortSignal): Promise<void> {
    const { config, game, log } = this.deps;
    const hardcore = this.effectiveHardcore();
    const key = `${gameId}:${hardcore}`;
    if (key === game.progressionKey || Date.now() < game.nextProgressionAt) return;

    const cached = await readCachedProgression(config.patchCacheDir, gameId, hardcore);
    if (cached) {
      game.progression = cached;
      game.progressionKey = key;
      return;
    }

    try {
      const progression = await fetchGameProgression(config, gameId, hardcore, signal);
      game.progression = progression;
      game.progressionKey = key;
      log.info("progression", `progression: ${progression.Achievements?.length ?? 0} medians for game ${gameId}`, { gameId });
      try {
        await writeCachedProgression(config.patchCacheDir, gameId, hardcore, progression);
      } catch (error) {
        // The radar works without the cache; only the next start pays for it.
        log.warn("cache.failed", `progression cache not written: ${String(error)}`);
      }
    } catch (error) {
      game.nextProgressionAt = Date.now() + PROGRESSION_RETRY_MS;
      log.warn("progression.failed", `progression unavailable for game ${gameId}: ${String(error)}`, { gameId });
    }
  }
}
