import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { retroarchConfigCandidates } from "./retroarch.ts";
import { parseRaServer } from "./ra-server.ts";

/**
 * Boundary #1: the process environment.
 *
 * TypeScript says nothing about what is actually in process.env at runtime --
 * every value is `string | undefined` and the compiler is gone by then. Parsing
 * here means an invalid or missing key fails loudly at boot, instead of the
 * daemon starting happily and producing an empty panel two hours into a session.
 */
const envSchema = z.object({
  RA_USERNAME: z.string().min(1, "RA_USERNAME is required"),
  RA_API_KEY: z.string().min(8, "RA_API_KEY looks too short to be a web API key"),
  RA_POLL_INTERVAL_MS: z.coerce.number().int().min(30_000).default(60_000),
  /**
   * Cadence of the cheap "did anything move?" call, while a game is actually
   * being played. The floor is deliberate: RA publishes no rate limit and sends
   * no Retry-After, so the config must not allow something aggressive by
   * accident.
   */
  RA_SENTINEL_INTERVAL_MS: z.coerce.number().int().min(5_000).default(15_000),
  /** Follow RetroArch's log for instant unlocks. Off = poll-only behaviour. */
  RA_LOG_TAIL: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /** Explicit log file, when RetroArch's own settings cannot be trusted. */
  RA_RETROARCH_LOG: z.string().min(1).optional(),
  RA_RECENT_COUNT: z.coerce.number().int().min(0).max(50).default(5),
  RA_STATE_PATH: z.string().min(1).optional(),
  /**
   * The fast half of the state contract -- see the "two files" block in
   * `src/state.ts`. Defaults to `live.json` beside `RA_STATE_PATH`, which is
   * what you want in every layout; the override exists for the same reason
   * `RA_STATE_PATH` does.
   */
  RA_LIVE_PATH: z.string().min(1).optional(),
  // RetroArch's UDP command interface (network_cmd_port in retroarch.cfg).
  RA_COMMAND_PORT: z.coerce.number().int().min(1).max(65535).default(55355),
  // Fallback only: how recent RichPresenceMsgDate must be for us to believe a
  // game is actually loaded, when the command interface is unavailable.
  RA_RP_FRESHNESS_MS: z.coerce.number().int().min(60_000).default(300_000),
  // Where retroarch.cfg lives, when it is not one of the standard layouts.
  // Read for the hardcore flag, the log settings and RetroArch's RA credentials.
  RA_RETROARCH_CONFIG: z.string().min(1).optional(),
  /**
   * Cadence of the emulated-RAM read that drives rich presence and the progress
   * trackers. This is the resolution of "live" for a chest counter.
   *
   * The floor is deliberate. Every read is serviced on RetroArch's own main
   * loop, so an aggressive value trades the player's frame timing for a HUD
   * refresh nobody can perceive.
   */
  RA_MEMORY_INTERVAL_MS: z.coerce.number().int().min(100).default(250),
  /** Compute rich presence locally instead of reading it back from the API. */
  RA_LOCAL_RICH_PRESENCE: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /** Measured-achievement progress trackers. */
  RA_TRACKERS: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /**
   * Challenge indicators: achievements you are in the middle of and can still
   * win. Best-effort, unlike the measured trackers -- see src/trigger.ts.
   */
  RA_CHALLENGES: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /** Leaderboard attempt timers. */
  RA_LEADERBOARDS: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /**
   * How many trackers the bar has room for -- also the cap on challenge
   * indicators. Six rather than three: the pillarbox has the vertical space, and
   * three was cutting the dungeon you are standing in as soon as a whole-run
   * counter appeared.
   */
  RA_TRACKER_MAX: z.coerce.number().int().min(1).max(10).default(6),
  /** Where the achievement logic fetched from the Connect API is cached. */
  RA_PATCH_CACHE_DIR: z.string().min(1).optional(),
  /**
   * Cache RA artwork on disk and hand the panel `file://` URLs.
   *
   * On by default. Quickshell keeps no HTTP disk cache, so without this the
   * ~110 badges of a set are refetched on every panel start and the list cannot
   * draw at all while RA's CDN is unreachable. Off is for debugging what the
   * panel does with remote URLs -- see `src/media-cache.ts`.
   */
  RA_MEDIA_CACHE: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /** Where that artwork lives. Holds no secret and is safe to delete. */
  RA_MEDIA_CACHE_DIR: z.string().min(1).optional(),
  /**
   * Proximity radar: achievements you are one condition away from.
   *
   * Off by default, and deliberately so. It compiles *every* trigger in a set
   * rather than the handful carrying a `Trigger` condition, which raises the
   * address count past what the span planner's figures were measured on, and its
   * two noise filters are heuristics that want tuning against a real session.
   * The daemon logs the span count and bytes per poll for the set you are
   * playing (`RA_LIVE_STATS_MS`), so this is a switch to flip once you have
   * looked at your own numbers rather than a default to inherit.
   */
  RA_PROXIMITY: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  /**
   * The noise dial. 1 means "one condition away" and nothing else; every step up
   * admits a great deal more of the game you are not currently standing in.
   */
  RA_PROXIMITY_MAX_UNMET: z.coerce.number().int().min(1).max(5).default(1),
  /**
   * "What is playable here": the achievements this set ties to the place you are
   * standing in. Reads one address the poll already carries and makes no API
   * call, so unlike the proximity radar there is nothing to measure before
   * enabling it. A set whose place selector cannot be identified simply shows
   * nothing -- see `src/here.ts`.
   */
  RA_HERE: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /** How many rows of it the bar has room for. */
  RA_HERE_MAX: z.coerce.number().int().min(1).max(12).default(5),
  /**
   * Ceiling on the bytes read from emulated RAM per poll. A safety valve on a
   * pathological set, not a target -- see `src/core-memory.ts`.
   */
  RA_MEMORY_BUDGET_BYTES: z.coerce.number().int().min(1024).default(16 * 1024),
  /**
   * Memory requests in flight at once. Bounded because the transport is UDP with
   * no flow control and RetroArch services every request on its main loop.
   */
  RA_MEMORY_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(8),
  /**
   * How often the live layer reports what it costs (span count, bytes per poll,
   * evaluation time). 0 turns it off. Values below 10 s are raised to 10 s: this
   * is a measurement aid, not a trace.
   */
  RA_LIVE_STATS_MS: z.coerce.number().int().min(0).default(60_000),
  /** Local session history: attempts per boss, unlocks and points tonight. */
  RA_HISTORY: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /** Where that history lives. Holds no secret. */
  RA_HISTORY_PATH: z.string().min(1).optional(),
  /**
   * The RetroAchievements server, for the integration tests' local stand-in;
   * unset in production. https only, or http to the loopback interface, so the
   * Connect token cannot leave in clear text. See `src/ra-server.ts`.
   */
  RA_SERVER: z
    .string()
    .optional()
    .superRefine((value, ctx) => {
      const parsed = parseRaServer(value);
      if (parsed instanceof Error) ctx.addIssue({ code: "custom", message: parsed.message });
    }),
  /**
   * Where running processes are listed, to tell a tool's test launch of
   * RetroArch from the player's (`src/retroarch-process.ts`). For the
   * integration tests only: the machine's own RetroArch must not decide theirs.
   */
  RA_PROC_DIR: z.string().min(1).default("/proc"),
});

function defaultStatePath(): string {
  const stateHome = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return join(stateHome, "ra-hud", "state.json");
}

function defaultHistoryPath(): string {
  const stateHome = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return join(stateHome, "ra-hud", "history.db");
}

function defaultPatchCacheDir(): string {
  const cacheHome = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return join(cacheHome, "ra-hud", "patch");
}

function defaultMediaCacheDir(): string {
  const cacheHome = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return join(cacheHome, "ra-hud", "media");
}

export type Config = {
  username: string;
  apiKey: string;
  pollIntervalMs: number;
  sentinelIntervalMs: number;
  logTail: boolean;
  logPath?: string;
  recentCount: number;
  statePath: string;
  livePath: string;
  commandPort: number;
  richPresenceFreshnessMs: number;
  /** Probe order for retroarch.cfg; an explicit setting collapses it to one. */
  retroarchConfigPaths: string[];
  memoryIntervalMs: number;
  localRichPresence: boolean;
  trackers: boolean;
  challenges: boolean;
  leaderboards: boolean;
  trackerMax: number;
  patchCacheDir: string;
  mediaCache: boolean;
  mediaCacheDir: string;
  proximity: boolean;
  proximityMaxUnmet: number;
  here: boolean;
  hereMax: number;
  memoryBudgetBytes: number;
  memoryConcurrency: number;
  /** 0 disables the live-layer cost report entirely. */
  liveStatsMs: number;
  history: boolean;
  historyPath: string;
  procDir: string;
};

/**
 * What is wrong with an environment, one line per failing key, or [] if
 * nothing is. Names the keys, never the values -- one of them is the API key.
 */
export function envProblems(env: Record<string, string | undefined>): string[] {
  const result = envSchema.safeParse(env);
  if (result.success) return [];
  return result.error.issues.map(
    (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
  );
}

export function loadConfig(): Config {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    const problems = envProblems(process.env).map((line) => `  ${line}`).join("\n");
    console.error(`Invalid configuration:\n${problems}\n\nSee .env.example.`);
    process.exit(1);
  }

  const env = result.data;
  const statePath = env.RA_STATE_PATH ?? defaultStatePath();

  return {
    username: env.RA_USERNAME,
    apiKey: env.RA_API_KEY,
    pollIntervalMs: env.RA_POLL_INTERVAL_MS,
    sentinelIntervalMs: env.RA_SENTINEL_INTERVAL_MS,
    logTail: env.RA_LOG_TAIL,
    ...(env.RA_RETROARCH_LOG ? { logPath: env.RA_RETROARCH_LOG } : {}),
    recentCount: env.RA_RECENT_COUNT,
    statePath,
    livePath: env.RA_LIVE_PATH ?? join(dirname(statePath), "live.json"),
    commandPort: env.RA_COMMAND_PORT,
    richPresenceFreshnessMs: env.RA_RP_FRESHNESS_MS,
    retroarchConfigPaths: env.RA_RETROARCH_CONFIG
      ? [env.RA_RETROARCH_CONFIG]
      : retroarchConfigCandidates(homedir()),
    memoryIntervalMs: env.RA_MEMORY_INTERVAL_MS,
    localRichPresence: env.RA_LOCAL_RICH_PRESENCE,
    trackers: env.RA_TRACKERS,
    challenges: env.RA_CHALLENGES,
    leaderboards: env.RA_LEADERBOARDS,
    trackerMax: env.RA_TRACKER_MAX,
    patchCacheDir: env.RA_PATCH_CACHE_DIR ?? defaultPatchCacheDir(),
    mediaCache: env.RA_MEDIA_CACHE,
    mediaCacheDir: env.RA_MEDIA_CACHE_DIR ?? defaultMediaCacheDir(),
    proximity: env.RA_PROXIMITY,
    proximityMaxUnmet: env.RA_PROXIMITY_MAX_UNMET,
    here: env.RA_HERE,
    hereMax: env.RA_HERE_MAX,
    memoryBudgetBytes: env.RA_MEMORY_BUDGET_BYTES,
    memoryConcurrency: env.RA_MEMORY_CONCURRENCY,
    liveStatsMs: env.RA_LIVE_STATS_MS === 0 ? 0 : Math.max(env.RA_LIVE_STATS_MS, 10_000),
    history: env.RA_HISTORY,
    historyPath: env.RA_HISTORY_PATH ?? defaultHistoryPath(),
    procDir: env.RA_PROC_DIR,
  };
}
