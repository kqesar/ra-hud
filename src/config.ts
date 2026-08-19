import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { retroarchConfigCandidates } from "./retroarch.ts";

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
  /** How many trackers the bar has room for. */
  RA_TRACKER_MAX: z.coerce.number().int().min(1).max(10).default(3),
  /** Where the achievement logic fetched from the Connect API is cached. */
  RA_PATCH_CACHE_DIR: z.string().min(1).optional(),
});

function defaultStatePath(): string {
  const stateHome = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return join(stateHome, "ra-hud", "state.json");
}

function defaultPatchCacheDir(): string {
  const cacheHome = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return join(cacheHome, "ra-hud", "patch");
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
};

export function loadConfig(): Config {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    // Print the failing keys, never the values -- one of them is the API key.
    const problems = result.error.issues
      .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    console.error(`Invalid configuration:\n${problems}\n\nSee .env.example.`);
    process.exit(1);
  }

  const env = result.data;
  return {
    username: env.RA_USERNAME,
    apiKey: env.RA_API_KEY,
    pollIntervalMs: env.RA_POLL_INTERVAL_MS,
    sentinelIntervalMs: env.RA_SENTINEL_INTERVAL_MS,
    logTail: env.RA_LOG_TAIL,
    ...(env.RA_RETROARCH_LOG ? { logPath: env.RA_RETROARCH_LOG } : {}),
    recentCount: env.RA_RECENT_COUNT,
    statePath: env.RA_STATE_PATH ?? defaultStatePath(),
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
  };
}
