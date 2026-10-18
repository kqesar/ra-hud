import { z } from "zod";
import { RA_SERVER } from "./ra-server.ts";
import { endpointOf, requestBudget } from "./request-budget.ts";
import type { Config } from "./config.ts";

const API_BASE = `${RA_SERVER}/API`;
export const MEDIA_BASE = "https://media.retroachievements.org";

/**
 * The API key travels as the `y` query parameter. Any log line that echoes a
 * request URL would leak it into journalctl, so every URL must go through this
 * before being printed.
 */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    // `y` is the web API key; `t` and `p` are the Connect token and password,
    // which `src/ra-connect.ts` keeps out of URLs entirely -- this is the second
    // line of defence for anything that ever builds one by hand.
    for (const secret of ["y", "t", "p"]) {
      if (parsed.searchParams.has(secret)) parsed.searchParams.set(secret, "REDACTED");
    }
    return parsed.toString();
  } catch {
    return "<unparseable url>";
  }
}

/**
 * Boundary #2: a third-party HTTP API.
 *
 * RA can rename or retype a field without warning, and TypeScript would never
 * notice -- an `as UserSummary` cast is an assertion, not a check. Without this
 * schema a renamed `NumAchieved` silently becomes `undefined` and the panel
 * renders "NaN/40". With it, we get a precise error and keep the last good state.
 *
 * Everything is `.loose()` so that *added* fields never break us, and numeric
 * fields are coerced because RA returns some of them as strings.
 */
// RA returns some numbers as strings, and freely sends `null` for fields it has
// no value for (achievement `Type`, `Motto`, ...). Being permissive about null
// while still checking *shape* is the point: a renamed field still fails loudly.
const numeric = z.coerce.number().nullish();
const text = z.string().nullish();

/**
 * RA's backend is PHP, and `json_encode` serialises an empty associative array
 * as `[]`, not `{}`. So `Awarded` and `RecentAchievements` are objects keyed by
 * id when populated and an empty *array* when not. Accept both, normalising to
 * an object -- this bit the daemon the first time a game had no unlocks.
 */
function phpMap<T extends z.ZodTypeAny>(value: T) {
  return z.preprocess(
    (input) => (Array.isArray(input) && input.length === 0 ? {} : input),
    z.record(z.string(), value),
  );
}

const awardedEntrySchema = z
  .object({
    NumPossibleAchievements: numeric,
    PossibleScore: numeric,
    NumAchieved: numeric,
    ScoreAchieved: numeric,
    NumAchievedHardcore: numeric,
    ScoreAchievedHardcore: numeric,
  })
  .loose();

/**
 * `API_GetUserProgress` returns exactly these counters, keyed by game id as a
 * string. Same shape as the summary's `Awarded` entries, so the schema is shared
 * rather than duplicated -- one place to fix if RA ever retypes a field.
 */
export const userProgressSchema = phpMap(awardedEntrySchema);
export type GameCounters = z.infer<typeof awardedEntrySchema>;

const recentAchievementSchema = z
  .object({
    ID: numeric,
    Title: text,
    Description: text,
    Points: numeric,
    BadgeName: text,
    DateAwarded: text,
    // Confirmed against a live payload: the field is HardcoreAchieved (0|1).
    // The docs' "HardcoreMode" does not exist here.
    HardcoreAchieved: numeric,
    Type: text,
  })
  .loose();

const lastGameSchema = z
  .object({
    ID: numeric,
    Title: text,
    ConsoleID: numeric,
    ConsoleName: text,
    ImageIcon: text,
    ImageBoxArt: text,
  })
  .loose();

export const userSummarySchema = z
  .object({
    User: text,
    TotalPoints: numeric,
    TotalTruePoints: numeric,
    Rank: numeric,
    UserPic: text,
    RichPresenceMsg: text,
    RichPresenceMsgDate: text,
    /** Number of ranked users, for the "#153,970 of 159,033" line. */
    TotalRanked: numeric,
    LastGameID: numeric,
    LastGame: lastGameSchema.nullish(),
    Awarded: phpMap(awardedEntrySchema).nullish(),
    RecentAchievements: phpMap(phpMap(recentAchievementSchema)).nullish(),
  })
  .loose();

export type UserSummary = z.infer<typeof userSummarySchema>;

/**
 * Full achievement set for one game, with this user's unlock state.
 *
 * The summary endpoint only carries counts and the few most recent unlocks;
 * this one is what makes a "what am I still missing?" list possible.
 */
const gameAchievementSchema = z
  .object({
    ID: numeric,
    Title: text,
    Description: text,
    Points: numeric,
    TrueRatio: numeric,
    // "missable" | "progression" | "win_condition" | null
    Type: text,
    BadgeName: text,
    NumAwarded: numeric,
    NumAwardedHardcore: numeric,
    DisplayOrder: numeric,
    DateEarned: text,
    DateEarnedHardcore: text,
  })
  .loose();

export const gameProgressSchema = z
  .object({
    ID: numeric,
    Title: text,
    ConsoleName: text,
    ImageBoxArt: text,
    ImageIcon: text,
    NumAchievements: numeric,
    NumAwardedToUser: numeric,
    NumAwardedToUserHardcore: numeric,
    NumDistinctPlayers: numeric,
    UserCompletion: text,
    UserCompletionHardcore: text,
    Achievements: phpMap(gameAchievementSchema).nullish(),
  })
  .loose();

export type GameProgress = z.infer<typeof gameProgressSchema>;

/**
 * Median unlock times, in seconds since a player first touched the set.
 *
 * Two shape traps, both confirmed against a live response for game 355 rather
 * than taken on trust: `Achievements` is an **array** here, not the id-keyed map
 * `API_GetGameInfoAndUserProgress` returns, and the type key is `Type` with a
 * capital T where that endpoint spells it lowercase.
 *
 * `TimesUsedIn*Median` is the sample size behind each median and it is small --
 * 11 to 53 across ALttP's 109 achievements, against 46,416 distinct players.
 * Anything built on these numbers has to carry the sample size with it; see
 * `src/missables.ts`.
 */
const progressionAchievementSchema = z
  .object({
    ID: numeric,
    Title: text,
    Description: text,
    Points: numeric,
    Type: text,
    BadgeName: text,
    TimesUsedInUnlockMedian: numeric,
    TimesUsedInHardcoreUnlockMedian: numeric,
    MedianTimeToUnlock: numeric,
    MedianTimeToUnlockHardcore: numeric,
  })
  .loose();

export const gameProgressionSchema = z
  .object({
    ID: numeric,
    Title: text,
    NumAchievements: numeric,
    NumDistinctPlayers: numeric,
    MedianTimeToBeat: numeric,
    MedianTimeToBeatHardcore: numeric,
    MedianTimeToMaster: numeric,
    Achievements: z.array(progressionAchievementSchema).nullish(),
  })
  .loose();

export type GameProgression = z.infer<typeof gameProgressionSchema>;

/**
 * A leaderboard of the current game, with whoever holds the top entry.
 *
 * `Score` is a **string** here and a number on `API_GetLeaderboardEntries`,
 * which is exactly the kind of retype `numeric` exists to absorb. The panel
 * renders `FormattedScore` regardless: RA formats per board (`TIME` is frames,
 * `MILLISECS` is not, `VALUE` is a plain count), and reimplementing that
 * formatter to disagree with the site in some corner is a bug waiting to be
 * written.
 */
const topEntrySchema = z
  .object({
    User: text,
    Score: numeric,
    FormattedScore: text,
  })
  .loose();

const gameLeaderboardSchema = z
  .object({
    ID: numeric,
    /** true = the lowest score wins, i.e. every speedrun board. */
    RankAsc: z.boolean().nullish(),
    Title: text,
    Format: text,
    TopEntry: topEntrySchema.nullish(),
  })
  .loose();

export const gameLeaderboardsSchema = z
  .object({
    Count: numeric,
    Total: numeric,
    Results: z.array(gameLeaderboardSchema).nullish(),
  })
  .loose();

export type GameLeaderboards = z.infer<typeof gameLeaderboardsSchema>;

const userEntrySchema = z
  .object({
    Score: numeric,
    FormattedScore: text,
    Rank: numeric,
    DateUpdated: text,
  })
  .loose();

const userLeaderboardSchema = z
  .object({
    ID: numeric,
    RankAsc: z.boolean().nullish(),
    Title: text,
    Format: text,
    UserEntry: userEntrySchema.nullish(),
  })
  .loose();

export const userGameLeaderboardsSchema = z
  .object({
    Count: numeric,
    Total: numeric,
    Results: z.array(userLeaderboardSchema).nullish(),
  })
  .loose();

export type UserGameLeaderboards = z.infer<typeof userGameLeaderboardsSchema>;

/**
 * Per-game completion across the whole library, used to build the per-console
 * "Progression Status" breakdown that RA shows on a user profile.
 */
const completionEntrySchema = z
  .object({
    GameID: numeric,
    Title: text,
    ConsoleID: numeric,
    ConsoleName: text,
    MaxPossible: numeric,
    NumAwarded: numeric,
    NumAwardedHardcore: numeric,
    /** null | "beaten-softcore" | "beaten-hardcore" | "completed" | "mastered" */
    HighestAwardKind: text,
  })
  .loose();

export const completionProgressSchema = z
  .object({
    Count: numeric,
    Total: numeric,
    Results: z.array(completionEntrySchema).nullish(),
  })
  .loose();

export type CompletionProgress = z.infer<typeof completionProgressSchema>;

const consoleSchema = z
  .object({
    ID: numeric,
    Name: text,
    IconURL: text,
  })
  .loose();

export const consoleListSchema = z.array(consoleSchema);

/**
 * A call to the web API that did not produce a payload.
 *
 * `status` carries the HTTP code when there was one, because not every failure
 * deserves the same retry. RA publishes no rate limit and sends no
 * `Retry-After`, but it does answer 429 readily -- a handful of daemon restarts
 * in a few minutes is enough. Retrying that on the ordinary schedule is what
 * turns a brief throttle into a sustained one, so the caller needs to be able
 * to tell 429 apart from "the network blinked".
 */
export class RaApiError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "RaApiError";
    this.status = status;
  }
}

export function buildSummaryUrl(config: Config): string {
  const url = new URL(`${API_BASE}/API_GetUserSummary.php`);
  url.searchParams.set("u", config.username);
  url.searchParams.set("y", config.apiKey);
  url.searchParams.set("g", "1");
  url.searchParams.set("a", String(Math.max(config.recentCount, 1)));
  return url.toString();
}

export function buildGameProgressUrl(config: Config, gameId: number): string {
  const url = new URL(`${API_BASE}/API_GetGameInfoAndUserProgress.php`);
  url.searchParams.set("u", config.username);
  url.searchParams.set("y", config.apiKey);
  url.searchParams.set("g", String(gameId));
  url.searchParams.set("a", "1");
  return url.toString();
}

async function getJson(url: string, signal?: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "User-Agent": "ra-hud/0.1 (personal pillarbox HUD)" },
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    requestBudget.note(endpointOf(url), 0);
    throw error;
  }
  requestBudget.note(endpointOf(url), response.status);

  if (!response.ok) {
    throw new RaApiError(
      `HTTP ${response.status} ${response.statusText} for ${redactUrl(url)}`,
      response.status,
    );
  }

  return response.json();
}

function parseOrThrow<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new RaApiError(`Unexpected ${what} payload shape: ${problems}`);
  }
  return parsed.data;
}

export async function fetchGameProgress(
  config: Config,
  gameId: number,
  signal?: AbortSignal,
): Promise<GameProgress> {
  const body = await getJson(buildGameProgressUrl(config, gameId), signal);
  return parseOrThrow(gameProgressSchema, body, "game progress");
}

/**
 * How long the median player takes to unlock each achievement of a set.
 *
 * Near-static: it moves only as the player base grows, so it is fetched once per
 * game and cached on disk. `h=1` asks RA to compute the medians from players who
 * are mostly hardcore, which is the population a hardcore session competes with.
 */
/**
 * Every leaderboard of a game, each with its current #1.
 *
 * One call for the whole game, which is why the standings are worth having at
 * all: the alternative is `API_GetLeaderboardEntries` per board, and a set like
 * A Link to the Past publishes sixteen of them.
 *
 * Spent once when a game loads and again after a submission. Standings move on
 * other people's schedules, not the player's, so polling them would be spending
 * a request to watch paint dry.
 */
export async function fetchGameLeaderboards(
  config: Config,
  gameId: number,
  signal?: AbortSignal,
): Promise<GameLeaderboards> {
  const url = new URL(`${API_BASE}/API_GetGameLeaderboards.php`);
  url.searchParams.set("i", String(gameId));
  url.searchParams.set("c", "500");
  url.searchParams.set("y", config.apiKey);

  const body = await getJson(url.toString(), signal);
  return parseOrThrow(gameLeaderboardsSchema, body, "game leaderboards");
}

/**
 * The player's own entry on each board of a game: their best, and their rank.
 *
 * Boards they have never submitted to simply carry no `UserEntry`.
 */
export async function fetchUserGameLeaderboards(
  config: Config,
  gameId: number,
  signal?: AbortSignal,
): Promise<UserGameLeaderboards> {
  const url = new URL(`${API_BASE}/API_GetUserGameLeaderboards.php`);
  url.searchParams.set("i", String(gameId));
  url.searchParams.set("u", config.username);
  url.searchParams.set("c", "500");
  url.searchParams.set("y", config.apiKey);

  const body = await getJson(url.toString(), signal);
  return parseOrThrow(userGameLeaderboardsSchema, body, "user game leaderboards");
}

/**
 * Your rank among everyone who has played this game, and your score on it.
 * RA answers an empty array, not an error, when you have no progress there.
 */
const userGameRankSchema = z.array(
  z.object({ UserRank: numeric, TotalScore: numeric }).loose(),
);

export type UserGameRank = { rank: number | null; score: number | null };

export async function fetchUserGameRank(
  config: Config,
  gameId: number,
  signal?: AbortSignal,
): Promise<UserGameRank | null> {
  const url = new URL(`${API_BASE}/API_GetUserGameRankAndScore.php`);
  url.searchParams.set("u", config.username);
  url.searchParams.set("g", String(gameId));
  url.searchParams.set("y", config.apiKey);
  const [row] = parseOrThrow(userGameRankSchema, await getJson(url.toString(), signal), "user game rank");
  return row ? { rank: row.UserRank ?? null, score: row.TotalScore ?? null } : null;
}

/**
 * How many players earned exactly N achievements, for every N. Players with
 * none are absent. `hardcore` counts hardcore unlocks only (`h=1`), which is
 * the population a hardcore player is measured against.
 */
const distributionSchema = phpMap(numeric);

export async function fetchAchievementDistribution(
  config: Config,
  gameId: number,
  hardcore: boolean,
  signal?: AbortSignal,
): Promise<Map<number, number>> {
  const url = new URL(`${API_BASE}/API_GetAchievementDistribution.php`);
  url.searchParams.set("i", String(gameId));
  url.searchParams.set("h", hardcore ? "1" : "0");
  url.searchParams.set("f", "3");
  url.searchParams.set("y", config.apiKey);
  const body = parseOrThrow(distributionSchema, await getJson(url.toString(), signal), "achievement distribution");
  const out = new Map<number, number>();
  for (const [earned, players] of Object.entries(body)) {
    const n = Number(earned);
    if (Number.isInteger(n) && n > 0 && typeof players === "number") out.set(n, players);
  }
  return out;
}

export async function fetchGameProgression(
  config: Config,
  gameId: number,
  hardcore: boolean,
  signal?: AbortSignal,
): Promise<GameProgression> {
  const url = new URL(`${API_BASE}/API_GetGameProgression.php`);
  url.searchParams.set("i", String(gameId));
  url.searchParams.set("y", config.apiKey);
  if (hardcore) url.searchParams.set("h", "1");

  const body = await getJson(url.toString(), signal);
  return parseOrThrow(gameProgressionSchema, body, "game progression");
}

/**
 * Counters per game, and nothing else -- the cheapest question RA answers.
 *
 * This is the sentinel of the polling layer: a few hundred bytes asking "did
 * anything move?", so that the heavy `API_GetGameInfoAndUserProgress` is only
 * spent when the answer is yes. Polling the cheap call often and the expensive
 * one on demand is what lets the panel react in seconds while making *fewer*
 * large requests than a flat one-minute cadence did.
 *
 * The response is a map keyed by game id as a string, and its entries have the
 * exact shape of the `Awarded` map in the user summary -- hence the schema reuse.
 */
export async function fetchUserProgress(
  config: Config,
  gameIds: number[],
  signal?: AbortSignal,
): Promise<Map<number, GameCounters>> {
  const url = new URL(`${API_BASE}/API_GetUserProgress.php`);
  url.searchParams.set("u", config.username);
  url.searchParams.set("y", config.apiKey);
  // A CSV: the loaded game and its subsets in one request (observed
  // 2026-10-18, "355,38565" answered both), so subsets cost the sentinel nothing.
  url.searchParams.set("i", gameIds.join(","));

  const body = await getJson(url.toString(), signal);
  const map = parseOrThrow(userProgressSchema, body, "user game progress");
  // A game RA has no record of yields an entry-less map rather than an error.
  const out = new Map<number, GameCounters>();
  for (const id of gameIds) {
    const counters = map[String(id)];
    if (counters) out.set(id, counters);
  }
  return out;
}

/**
 * One page of the user's whole library. 500 is the API maximum; beyond that the
 * breakdown would under-count, which is called out in the docs rather than
 * silently paginated -- this is a HUD, not a library browser.
 */
export async function fetchCompletionProgress(
  config: Config,
  signal?: AbortSignal,
): Promise<CompletionProgress> {
  const url = new URL(`${API_BASE}/API_GetUserCompletionProgress.php`);
  url.searchParams.set("u", config.username);
  url.searchParams.set("y", config.apiKey);
  url.searchParams.set("c", "500");
  const body = await getJson(url.toString(), signal);
  return parseOrThrow(completionProgressSchema, body, "completion progress");
}

/**
 * Console id -> icon URL. RA serves these itself, so the icons match the site
 * exactly instead of us guessing a slug-based URL pattern.
 *
 * Effectively static data: fetched once and cached for a day.
 */
export async function fetchConsoleIcons(
  config: Config,
  signal?: AbortSignal,
): Promise<Map<number, string>> {
  const url = new URL(`${API_BASE}/API_GetConsoleIDs.php`);
  url.searchParams.set("y", config.apiKey);
  url.searchParams.set("g", "1");
  url.searchParams.set("a", "1");

  const body = await getJson(url.toString(), signal);
  const list = parseOrThrow(consoleListSchema, body, "console list");

  const icons = new Map<number, string>();
  for (const entry of list) {
    if (typeof entry.ID === "number" && entry.IconURL) icons.set(entry.ID, entry.IconURL);
  }
  return icons;
}

export async function fetchUserSummary(
  config: Config,
  signal?: AbortSignal,
): Promise<UserSummary> {
  const body = await getJson(buildSummaryUrl(config), signal);
  return parseOrThrow(userSummarySchema, body, "user summary");
}

/** RA sends "YYYY-MM-DD HH:MM:SS" in UTC, with no timezone marker. */
export function parseRaDate(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const parsed = Date.parse(`${raw.replace(" ", "T")}Z`);
  return Number.isNaN(parsed) ? null : new Date(parsed);
}

/** Public RA pages, for the panel's click targets. */
export function gamePageUrl(gameId: number): string {
  return `https://retroachievements.org/game/${gameId}`;
}

export function achievementPageUrl(achievementId: number): string {
  return `https://retroachievements.org/achievement/${achievementId}`;
}

/** Turn a relative RA media path ("/Images/012345.png") into an absolute URL. */
export function mediaUrl(path: string | null | undefined): string | undefined {
  if (!path) return undefined;
  if (path.startsWith("http://") || path.startsWith("https://")) return path;
  return `${MEDIA_BASE}${path.startsWith("/") ? "" : "/"}${path}`;
}

/**
 * The achievement of the week, the site's weekly event.
 *
 * Observed 2026-10-18: `{Achievement: {ID, Title, Description, Points, Type,
 * BadgeName, BadgeURL, …}, Console: {ID, Title}, Game: {ID, Title}, StartAt:
 * "2026-10-12T00:00:00.000000Z", TotalPlayers, Unlocks: [{User, ULID,
 * HardcoreMode, DateAwarded, …}], UnlocksCount, UnlocksHardcoreCount}`, 79 KB.
 * `Unlocks` is the 500 most recent, newest first -- not every player (4 855
 * that week) -- so a name missing from it proves nothing once it is full.
 */
const achievementOfTheWeekSchema = z
  .object({
    Achievement: z
      .object({
        ID: z.coerce.number(),
        Title: text,
        Description: text,
        Points: numeric,
        BadgeName: text,
      })
      .loose(),
    Game: z.object({ ID: z.coerce.number(), Title: text }).loose(),
    Console: z.object({ Title: text }).loose().nullish(),
    StartAt: z.string(),
    Unlocks: z.array(z.object({ User: text }).loose()).default([]),
  })
  .loose();

export type AchievementOfTheWeek = z.infer<typeof achievementOfTheWeekSchema>;

/** The size RA caps `Unlocks` at; a list this long may be missing anyone. */
export const AOTW_UNLOCKS_CAP = 500;

export async function fetchAchievementOfTheWeek(config: Config, signal?: AbortSignal): Promise<AchievementOfTheWeek> {
  const url = new URL(`${API_BASE}/API_GetAchievementOfTheWeek.php`);
  url.searchParams.set("y", config.apiKey);
  const body = await getJson(url.toString(), signal);
  return parseOrThrow(achievementOfTheWeekSchema, body, "achievement of the week");
}
