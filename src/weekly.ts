import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  achievementPageUrl,
  AOTW_UNLOCKS_CAP,
  type AchievementOfTheWeek,
  mediaUrl,
} from "./ra-api.ts";
import type { HudWeekly } from "./state.ts";

/**
 * The site's achievement of the week.
 *
 * One request a day at most: the event changes weekly, and the payload is the
 * heaviest RA sends this daemon (79 KB, almost all of it the list of the
 * latest 500 unlocks). It is cached on disk with the time it was fetched, and
 * fetched again after a day -- whether you have it may have changed -- or as
 * soon as the week it describes is over, whichever comes first.
 */

const DAY_MS = 24 * 60 * 60_000;
const WEEK_MS = 7 * DAY_MS;

/** What is kept of the payload: the projection, not the 500 unlocks behind it. */
export function toHudWeekly(raw: AchievementOfTheWeek, username: string): HudWeekly {
  const me = username.toLowerCase();
  const listed = raw.Unlocks.some((u) => (u.User ?? "").toLowerCase() === me);
  const full = raw.Unlocks.length >= AOTW_UNLOCKS_CAP;
  return {
    achievementId: raw.Achievement.ID,
    title: raw.Achievement.Title ?? "",
    description: raw.Achievement.Description ?? "",
    points: raw.Achievement.Points ?? 0,
    badgeUrl: raw.Achievement.BadgeName ? (mediaUrl(`/Badge/${raw.Achievement.BadgeName}.png`) ?? null) : null,
    url: achievementPageUrl(raw.Achievement.ID),
    gameId: raw.Game.ID,
    gameTitle: raw.Game.Title ?? "",
    console: raw.Console?.Title ?? "",
    startAt: new Date(raw.StartAt).toISOString(),
    // Absent from a full list proves nothing: it holds the latest 500 only.
    earned: listed ? true : full ? null : false,
  };
}

/** When the next fetch is due, given what is cached (or nothing). */
export function weeklyDueAt(cached: { fetchedAt: number; weekly: HudWeekly } | null): number {
  if (!cached) return 0;
  return Math.min(cached.fetchedAt + DAY_MS, Date.parse(cached.weekly.startAt) + WEEK_MS);
}

const cachedSchema = z.object({
  fetchedAt: z.number(),
  weekly: z.object({
    achievementId: z.number(),
    title: z.string(),
    description: z.string(),
    points: z.number(),
    badgeUrl: z.string().nullable(),
    url: z.string(),
    gameId: z.number(),
    gameTitle: z.string(),
    console: z.string(),
    startAt: z.string(),
    earned: z.boolean().nullable(),
  }),
});

function cacheFile(directory: string): string {
  return join(directory, "weekly.json");
}

export async function readCachedWeekly(directory: string): Promise<{ fetchedAt: number; weekly: HudWeekly } | null> {
  try {
    const parsed = cachedSchema.safeParse(JSON.parse(await readFile(cacheFile(directory), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Throws and lets the caller log, like the other caches. */
export async function writeCachedWeekly(directory: string, weekly: HudWeekly, now = Date.now()): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(cacheFile(directory), JSON.stringify({ fetchedAt: now, weekly }), "utf8");
}
