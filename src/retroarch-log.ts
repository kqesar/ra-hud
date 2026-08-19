import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { RetroarchSettings } from "./retroarch.ts";

/**
 * Instant unlock detection by following RetroArch's own log.
 *
 * The RA web API has no SSE, no websocket and no webhook: the only way to learn
 * about an unlock from the server is to ask, and the server itself only learns
 * about it after RetroArch uploads it. The unlock is *computed locally* by
 * rcheevos against emulated RAM, so RetroArch knows first -- and says so in its
 * log. Reading that log is the only sub-second source available.
 *
 * The trade-off is explicit: a log format is not an API contract and can change
 * without notice. Everything here is therefore best-effort. When the log is off,
 * missing or silent, the daemon simply falls back to its polling cadence.
 *
 * What the log does *not* carry is measured progress ("37/100"): that is an
 * `rc_client` event RetroArch consumes only to draw its on-screen widget, and it
 * is never logged nor exposed by the web API. `src/trackers.ts` recomputes it
 * from emulated RAM instead.
 *
 * It *does* carry leaderboard transitions, which nothing else exposes -- see
 * `LeaderboardEvent` below and `src/leaderboards.ts`.
 */
export type UnlockEvent = {
  achievementId: number;
  /** RetroArch logs the title alongside the id on the "Awarding" line. */
  title: string | null;
};

/**
 * Leaderboard attempts, which the log brackets exactly.
 *
 * This is the only exact source for them: a leaderboard's value is normally a
 * per-frame counter inside rcheevos, so it cannot be recomputed from sampled
 * RAM. The log gives the two ends -- when the attempt started, and the precise
 * value RetroArch submitted -- and the panel runs a clock in between.
 */
export type LeaderboardEvent =
  | { kind: "started"; leaderboardId: number; title: string | null }
  | { kind: "canceled"; leaderboardId: number; title: string | null }
  | { kind: "submitted"; leaderboardId: number; title: string | null;
      formatted: string; raw: number }
  | { kind: "disabled"; leaderboardId: number };

export type LogEvents = {
  unlocks: UnlockEvent[];
  leaderboards: LeaderboardEvent[];
};

/**
 * Two lines describe the same unlock, and either may appear first:
 *   [INFO] [RCHEEVOS] Awarding achievement 12345: Some Title
 *   [INFO] [RCHEEVOS] Achievement 12345 awarded, new score: 4200
 * Matching both is what makes detection robust to rcheevos reordering them.
 */
const AWARDING = /\bAwarding achievement (\d+)(?::\s*(.+?))?\s*$/;
const AWARDED = /\bAchievement (\d+) awarded\b/;

/**
 * Failure lines mention the same words in lower case ("Error awarding
 * achievement 12345: ..."), and an unlock that failed must never reach the
 * panel as a success.
 */
const FAILURE = /\bError\b/;

/**
 * Leaderboard lines, observed in a real RetroArch 1.22.2 log (they were first
 * derived from the binary's format strings, then confirmed against an actual
 * Moldorm Speedrun attempt):
 *
 *   Leaderboard 65174 started: Moldorm Speedrun
 *   Leaderboard 65174 canceled: Moldorm Speedrun
 *   Submitting 0:16.10 (966) for leaderboard 65174: Moldorm Speedrun
 *   Disabled leaderboard 65174. Invalid address 00f36d
 *
 * The submit line carries both the formatted value and the raw one, so the final
 * figure the panel settles on is RetroArch's own, not our approximation.
 */
const LB_STARTED = /\bLeaderboard (\d+) started:\s*(.*)$/;
const LB_CANCELED = /\bLeaderboard (\d+) canceled:\s*(.*)$/;
const LB_SUBMIT = /\bSubmitting (.+?) \((-?\d+)\) for leaderboard (\d+):\s*(.*)$/;
const LB_DISABLED = /\bDisabled leaderboard (\d+)\b/;

function validId(raw: string | undefined): number | null {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Extract unlock events from a block of complete log lines.
 *
 * Pure on purpose: this is the part most likely to break on a RetroArch update,
 * so it has to be testable without RetroArch, a log file or a game.
 */
export function parseUnlockLines(chunk: string): UnlockEvent[] {
  const byId = new Map<number, UnlockEvent>();

  for (const line of chunk.split("\n")) {
    if (!line.includes("[RCHEEVOS]") || FAILURE.test(line)) continue;

    const awarding = AWARDING.exec(line);
    const match = awarding ?? AWARDED.exec(line);
    if (!match) continue;

    const achievementId = Number(match[1]);
    if (!Number.isSafeInteger(achievementId) || achievementId <= 0) continue;

    const title = awarding ? (match[2]?.trim() || null) : null;
    const existing = byId.get(achievementId);
    // Both lines fire for one unlock; keep whichever carries the title.
    if (!existing || (existing.title === null && title !== null)) {
      byId.set(achievementId, { achievementId, title });
    }
  }

  return [...byId.values()];
}

/**
 * Extract leaderboard transitions from a block of complete log lines.
 *
 * Order is preserved: a start and a cancel can land in the same chunk when the
 * daemon was busy, and replaying them out of order would leave a phantom timer
 * running on screen.
 */
export function parseLeaderboardLines(chunk: string): LeaderboardEvent[] {
  const events: LeaderboardEvent[] = [];

  for (const line of chunk.split("\n")) {
    if (!line.includes("[RCHEEVOS]")) continue;

    const submitted = LB_SUBMIT.exec(line);
    if (submitted) {
      const leaderboardId = validId(submitted[3]);
      if (leaderboardId !== null) {
        events.push({
          kind: "submitted",
          leaderboardId,
          title: submitted[4]?.trim() || null,
          formatted: submitted[1]!.trim(),
          raw: Number(submitted[2]),
        });
      }
      continue;
    }

    // Only the submit line is allowed to coexist with an error; every other
    // shape here means the attempt did not do what the words say.
    if (FAILURE.test(line)) continue;

    const started = LB_STARTED.exec(line);
    if (started) {
      const leaderboardId = validId(started[1]);
      if (leaderboardId !== null) {
        events.push({ kind: "started", leaderboardId, title: started[2]?.trim() || null });
      }
      continue;
    }

    const canceled = LB_CANCELED.exec(line);
    if (canceled) {
      const leaderboardId = validId(canceled[1]);
      if (leaderboardId !== null) {
        events.push({ kind: "canceled", leaderboardId, title: canceled[2]?.trim() || null });
      }
      continue;
    }

    const disabled = LB_DISABLED.exec(line);
    if (disabled) {
      const leaderboardId = validId(disabled[1]);
      if (leaderboardId !== null) events.push({ kind: "disabled", leaderboardId });
    }
  }

  return events;
}

/** Both event kinds from one chunk, so the tail is read exactly once. */
export function parseRcheevosEvents(chunk: string): LogEvents {
  return { unlocks: parseUnlockLines(chunk), leaderboards: parseLeaderboardLines(chunk) };
}

/** Filename RetroArch uses when `log_to_file_timestamp` is off. */
const FIXED_LOG_NAME = "retroarch.log";
const TIMESTAMPED_LOG = /^retroarch__.*\.log$/;

/**
 * Which file to follow, or null when RetroArch is not logging to one.
 *
 * With timestamping on, RetroArch opens a new file per launch, so the newest
 * one wins -- which is why this is re-resolved periodically rather than once.
 */
export async function resolveLogPath(
  settings: RetroarchSettings,
  override?: string,
): Promise<string | null> {
  if (override) return override;
  if (!settings.logToFile || !settings.logDir) return null;
  if (!settings.logTimestamped) return join(settings.logDir, FIXED_LOG_NAME);

  let entries: string[];
  try {
    entries = await readdir(settings.logDir);
  } catch {
    return null;
  }

  let newest: { path: string; mtimeMs: number } | null = null;
  for (const entry of entries) {
    if (!TIMESTAMPED_LOG.test(entry)) continue;
    const path = join(settings.logDir, entry);
    try {
      const { mtimeMs } = await stat(path);
      if (!newest || mtimeMs > newest.mtimeMs) newest = { path, mtimeMs };
    } catch {
      continue;
    }
  }

  return newest?.path ?? null;
}

/**
 * Bytes read per poll. Verbose logging is chatty, and this bounds both the
 * memory used and the time spent parsing on a single core; a backlog larger
 * than this is simply caught up over the following polls.
 */
const MAX_CHUNK = 256 * 1024;
/** A line this long is not a log line; drop the carry rather than grow forever. */
const MAX_CARRY = 64 * 1024;

export type LogTail = {
  /**
   * Read whatever was appended since the last call. Pass the current path (it
   * changes when RetroArch rotates a timestamped log) or null to detach.
   */
  poll(path: string | null): Promise<LogEvents>;
};

const NO_EVENTS: LogEvents = { unlocks: [], leaderboards: [] };

export function createLogTail(): LogTail {
  let current: string | null = null;
  let offset = -1;
  let ino = -1;
  let carry = "";
  let decoder = new StringDecoder("utf8");

  function rewind(): void {
    offset = 0;
    carry = "";
    decoder = new StringDecoder("utf8");
  }

  return {
    async poll(path: string | null): Promise<LogEvents> {
      if (!path) {
        current = null;
        offset = -1;
        return NO_EVENTS;
      }

      if (path !== current) {
        current = path;
        offset = -1;
        ino = -1;
        carry = "";
        decoder = new StringDecoder("utf8");
      }

      let size: number;
      let inode: number;
      try {
        const info = await stat(path);
        size = info.size;
        inode = info.ino;
      } catch {
        // Not created yet, or removed. Re-attach from scratch when it returns.
        offset = -1;
        return NO_EVENTS;
      }

      // First sight of this file: start at the end. Replaying a session that
      // already happened would resurrect old unlocks as if they were fresh.
      if (offset < 0) {
        offset = size;
        ino = inode;
        return NO_EVENTS;
      }

      // RetroArch truncates the fixed-name log at every launch, and a rotated
      // file is a different inode. Either means "start over from the top".
      if (inode !== ino || size < offset) {
        ino = inode;
        rewind();
      }

      if (size <= offset) return NO_EVENTS;

      const length = Math.min(size - offset, MAX_CHUNK);
      const buffer = Buffer.allocUnsafe(length);
      let handle;
      try {
        handle = await open(path, "r");
        await handle.read(buffer, 0, length, offset);
      } catch {
        return NO_EVENTS;
      } finally {
        await handle?.close().catch(() => {});
      }
      offset += length;

      // The decoder holds back a multi-byte character split across two reads --
      // achievement titles are full of accented characters.
      const text = carry + decoder.write(buffer);
      const lastBreak = text.lastIndexOf("\n");
      if (lastBreak === -1) {
        carry = text.length > MAX_CARRY ? "" : text;
        return NO_EVENTS;
      }

      carry = text.slice(lastBreak + 1);
      if (carry.length > MAX_CARRY) carry = "";
      return parseRcheevosEvents(text.slice(0, lastBreak));
    },
  };
}
