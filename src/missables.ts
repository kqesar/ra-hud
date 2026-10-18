/**
 * Missable radar: which one-shot achievements you have probably already walked past.
 *
 * RA marks an achievement `missable` when a single playthrough can put it out of
 * reach -- the chest you did not open before the door locked, the NPC whose quest
 * only advances at one point in the story. The panel already carries that type on
 * every row, but a flat list of 38 missables does not answer the only question
 * that matters mid-run: *is it too late for this one?*
 *
 * ## The estimator, and what it can honestly claim
 *
 * `API_GetGameProgression` gives the median time each achievement takes to
 * unlock, counted from when a player first touched the set. That is the one
 * clock RA publishes, and it is enough to place you on it: your position is a
 * high percentile of the medians of the achievements you have **already** earned.
 * A missable you have not earned whose median sits below that position is one
 * most players had by the time they were where you are.
 *
 * That is a **pace** signal, not proof of a lockout. RA does not publish, and
 * cannot publish, "this is now impossible" -- that lives in game state no API
 * exposes. So the panel says "probably behind", never "lost", and this module
 * refuses to sharpen the claim beyond what the data carries.
 *
 * ## Why p90 and not the maximum
 *
 * The maximum is the obvious estimator and it is fragile: one lucky early unlock
 * of a normally-late achievement drags your apparent position hours forward and
 * flags most of the set. p90 discards that tail. Both were run against a real
 * session (game 355, 46 of 109 earned) and agreed exactly -- one flag out of 23
 * un-earned missables -- so the robust one is kept and the sharp one is not
 * missed.
 *
 * ## Sample sizes are small, and travel with the answer
 *
 * The medians behind ALttP's set rest on 11 to 53 players each, against 46,416
 * distinct players overall. A median drawn from a dozen runs is noise, so below
 * `MIN_SAMPLE` the achievement is reported `unknown` rather than judged, and the
 * sample size is published so the panel can show what the claim rests on.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gameProgressionSchema, type GameProgression } from "./ra-api.ts";
import type { HudGameAchievement } from "./state.ts";

/**
 * Below this many players behind a median, the figure is not evidence.
 *
 * Deliberately low: the *whole* set tops out at 53 samples, so a threshold tuned
 * for a well-populated statistic would discard every late achievement and leave
 * the radar blind exactly where a run is most expensive to redo.
 */
const MIN_SAMPLE = 15;

/** Percentile of earned medians taken as "how far into the run you are". */
const POSITION_PERCENTILE = 0.9;

export type MissableStatus = "behind" | "ahead" | "unknown";

export type HudMissable = {
  id: number;
  title: string;
  description: string;
  badgeUrl: string | null;
  url: string;
  /** Median seconds-into-the-run at which players unlock it. */
  medianSeconds: number;
  /** Players behind that median. Small numbers mean a weak claim. */
  sampleSize: number;
  status: MissableStatus;
  /**
   * Where it is won, when the set names its places: a probable loss is only
   * half an answer without the room it happened in, which is what decides
   * whether reloading a save is worth it.
   */
  places: string[];
};

export type HudMissables = {
  /** Un-earned missables most players already had by your position. */
  behind: HudMissable[];
  /** Un-earned missables in total, however they are judged. */
  remaining: number;
  /** Where the estimator puts you, in seconds. Null when nothing is earned yet. */
  positionSeconds: number | null;
};

export const NO_MISSABLES: HudMissables = {
  behind: [],
  remaining: 0,
  positionSeconds: null,
};

/** Nearest-rank percentile. `xs` must be non-empty. */
function percentile(xs: number[], q: number): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.round((sorted.length - 1) * q)]!;
}

type Median = { seconds: number; sample: number };

/**
 * Index the medians for the mode being played.
 *
 * Hardcore and softcore populations are not the same players and RA computes the
 * two medians separately, so quoting one at the other describes a run nobody is
 * doing -- the same reasoning that keeps two rarity figures on every row.
 */
function medianIndex(progression: GameProgression, hardcore: boolean): Map<number, Median> {
  const index = new Map<number, Median>();

  for (const entry of progression.Achievements ?? []) {
    if (typeof entry.ID !== "number") continue;
    const seconds = hardcore ? entry.MedianTimeToUnlockHardcore : entry.MedianTimeToUnlock;
    const sample = hardcore
      ? entry.TimesUsedInHardcoreUnlockMedian
      : entry.TimesUsedInUnlockMedian;
    // A set with no unlocks in this mode has medians of 0, which is not a time.
    if (typeof seconds !== "number" || seconds <= 0) continue;
    index.set(entry.ID, { seconds, sample: typeof sample === "number" ? sample : 0 });
  }

  return index;
}

export function toHudMissables(
  achievements: HudGameAchievement[],
  progression: GameProgression | null,
  hardcore: boolean,
): HudMissables {
  if (!progression || achievements.length === 0) return NO_MISSABLES;

  const medians = medianIndex(progression, hardcore);
  const missing = achievements.filter((a) => a.type === "missable" && !a.unlocked);

  // Every earned achievement places you on the clock, not just the missable
  // ones: throwing away 80 % of the evidence would make the position jumpier
  // than the thing it is estimating.
  const earnedMedians = achievements
    .filter((a) => a.unlocked)
    .map((a) => medians.get(a.id)?.seconds)
    .filter((seconds): seconds is number => seconds !== undefined);

  // Nothing earned yet, so there is no position and nothing can be behind it.
  // Saying so is the point -- an unknown position must not read as "you are at
  // zero hours", which would mark the entire set as still ahead of you.
  if (earnedMedians.length === 0) {
    return { behind: [], remaining: missing.length, positionSeconds: null };
  }

  const position = percentile(earnedMedians, POSITION_PERCENTILE);

  const behind: HudMissable[] = [];
  for (const achievement of missing) {
    const median = medians.get(achievement.id);
    if (!median) continue;
    const status: MissableStatus =
      median.sample < MIN_SAMPLE
        ? "unknown"
        : median.seconds < position
          ? "behind"
          : "ahead";
    if (status !== "behind") continue;

    behind.push({
      id: achievement.id,
      title: achievement.title,
      description: achievement.description,
      badgeUrl: achievement.badgeUrl,
      url: achievement.url,
      medianSeconds: median.seconds,
      sampleSize: median.sample,
      status,
      places: achievement.places,
    });
  }

  // Furthest behind first: that is the one a single playthrough is least likely
  // to still be able to reach.
  behind.sort((a, b) => a.medianSeconds - b.medianSeconds);

  return { behind, remaining: missing.length, positionSeconds: position };
}

/**
 * Disk cache, one file per game and mode.
 *
 * These medians move only as the player base grows -- over a week, not over a
 * session -- so fetching them once per game and keeping them is the difference
 * between one request per ROM launch and one per restart of the daemon. Mode is
 * part of the key because `h=1` selects a different population, not a different
 * view of the same one.
 *
 * The cache holds no credential: public set statistics and nothing else.
 */
const CACHE_TTL_MS = 7 * 24 * 60 * 60_000;

function cacheFile(directory: string, gameId: number, hardcore: boolean): string {
  return join(directory, "progression", `${gameId}${hardcore ? "-hc" : ""}.json`);
}

export async function readCachedProgression(
  directory: string,
  gameId: number,
  hardcore: boolean,
  now = Date.now(),
): Promise<GameProgression | null> {
  try {
    const raw = JSON.parse(await readFile(cacheFile(directory, gameId, hardcore), "utf8"));
    if (typeof raw?.fetchedAt !== "number" || now - raw.fetchedAt > CACHE_TTL_MS) return null;
    const parsed = gameProgressionSchema.safeParse(raw.data);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Throws rather than swallowing, unlike the Connect patch cache.
 *
 * A cache that cannot be written is one extra request per restart, so it must
 * not take the daemon down -- but it must not be invisible either. The caller
 * catches and logs the reason; a silent failure here cost a debugging session
 * that a single line of output would have ended.
 */
export async function writeCachedProgression(
  directory: string,
  gameId: number,
  hardcore: boolean,
  data: GameProgression,
  now = Date.now(),
): Promise<void> {
  await mkdir(join(directory, "progression"), { recursive: true });
  await writeFile(
    cacheFile(directory, gameId, hardcore),
    JSON.stringify({ fetchedAt: now, data }),
    "utf8",
  );
}
