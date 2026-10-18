/**
 * Boundary #3: RetroAchievements' Connect API.
 *
 * The public web API deliberately hashes the thing we need. `API_GetGameExtended`
 * returns `"MemAddr": "84899845eff12e3cab0d9ba51a905ffc"` and
 * `"RichPresencePatch": "aeac4200f817f2ebc381675087f10aa4"` -- MD5 digests, not
 * logic. That is a real anti-cheat measure and there is no web-API workaround.
 *
 * `dorequest.php?r=patch` is the call rcheevos itself makes at game load, and it
 * returns the real thing. It authenticates with the Connect token RetroArch
 * already stores in `retroarch.cfg`, so nothing new has to be provisioned.
 *
 * Three consequences are accepted deliberately:
 *
 * - **It is not a public contract.** This is the emulator-integration API; it can
 *   change without notice or deprecation. Every consumer of this module treats a
 *   failure as "feature off", never as an error worth retrying hard.
 * - **It is called once per game**, then cached on disk. RetroArch makes exactly
 *   the same request at the same moment; we must not be heavier than that.
 * - **The token is a credential.** It is sent in the POST *body* rather than the
 *   query string precisely so that no URL carrying it can ever reach a log.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { RA_SERVER } from "./ra-server.ts";
import { requestBudget } from "./request-budget.ts";

const ENDPOINT = `${RA_SERVER}/dorequest.php`;

/**
 * RA rejects Connect requests that do not identify their client, with a bare
 * HTTP 403 and no explanation. Every emulator integration sends a
 * `name/version` string; ours says plainly what it is, so the traffic is
 * attributable rather than anonymous.
 */
const USER_AGENT = "ra-hud/0.1.0";

/**
 * Loose and null-tolerant for the same reason as `src/ra-api.ts`: fields RA adds
 * must never break us, while a field that changes type still fails loudly.
 */
const achievementSchema = z
  .object({
    ID: z.coerce.number(),
    Title: z.string().default(""),
    Description: z.string().default(""),
    MemAddr: z.string().default(""),
    Points: z.coerce.number().default(0),
    BadgeName: z.string().nullish(),
    Flags: z.coerce.number().nullish(),
    Type: z.string().nullish(),
  })
  .loose();

const leaderboardSchema = z
  .object({
    ID: z.coerce.number(),
    Title: z.string().default(""),
    Description: z.string().nullish(),
    Format: z.string().default("VALUE"),
    Mem: z.string().default(""),
    LowerIsBetter: z.coerce.boolean().nullish(),
    Hidden: z.coerce.boolean().nullish(),
  })
  .loose();

const patchSchema = z
  .object({
    Success: z.boolean().optional(),
    PatchData: z
      .object({
        ID: z.coerce.number(),
        Title: z.string().default(""),
        RichPresencePatch: z.string().nullish(),
        Achievements: z.array(achievementSchema).default([]),
        Leaderboards: z.array(leaderboardSchema).default([]),
      })
      .loose(),
  })
  .loose();

export type PatchData = z.infer<typeof patchSchema>["PatchData"];

export type ConnectCredentials = { username: string; token: string };

export class ConnectError extends Error {}

/**
 * Fetch the real achievement logic and rich-presence script for one game.
 *
 * Never logs the request: the token is in the body, and even the endpoint is not
 * worth echoing on a failure path that already says which game id it was for.
 */
export async function fetchPatch(
  gameId: number,
  credentials: ConnectCredentials,
  signal?: AbortSignal,
): Promise<PatchData> {
  const body = new URLSearchParams({
    u: credentials.username,
    t: credentials.token,
    r: "patch",
    g: String(gameId),
  });

  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": USER_AGENT,
      },
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    requestBudget.note("connect:patch", 0);
    throw new ConnectError(
      `patch request for game ${gameId} failed: ${(error as Error).message}`,
    );
  }

  requestBudget.note("connect:patch", response.status);
  if (!response.ok) {
    throw new ConnectError(`patch request for game ${gameId}: HTTP ${response.status}`);
  }

  const parsed = patchSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new ConnectError(
      `patch response for game ${gameId} did not match the expected shape: ` +
        parsed.error.issues.map((issue) => issue.path.join(".")).join(", "),
    );
  }
  if (parsed.data.Success === false) {
    throw new ConnectError(`patch request for game ${gameId} was refused`);
  }

  return parsed.data.PatchData;
}

/**
 * Disk cache, one file per game.
 *
 * A set changes when its developers revise it -- rarely, and never mid-session.
 * Caching means a game relaunched ten times costs one request, which keeps this
 * strictly lighter than RetroArch's own behaviour.
 *
 * The cache holds no credential: only public achievement logic.
 */
export async function readCachedPatch(
  directory: string,
  gameId: number,
): Promise<PatchData | null> {
  try {
    const raw = await readFile(join(directory, `${gameId}.json`), "utf8");
    const parsed = patchSchema.shape.PatchData.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Throws rather than swallowing, and the caller logs the reason.
 *
 * A cache that cannot be written is a slower start, not a failure -- but it must
 * not be *invisible*. Swallowing here hid a stale systemd unit missing
 * `ReadWritePaths=%C/ra-hud` for several commits: the patch cache had been
 * unwritable the whole time and the daemon silently refetched the logic from the
 * Connect API on every restart. One line of output would have ended that.
 * `writeCachedProgression` in `src/missables.ts` already works this way.
 */
export async function writeCachedPatch(
  directory: string,
  gameId: number,
  patch: PatchData,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${gameId}.json`), JSON.stringify(patch), "utf8");
}

/**
 * Every set the loaded content runs, from its RA hash: `r=achievementsets`, the
 * call rcheevos itself makes at game load since 1.22.
 *
 * Shape observed 2026-10-18 for A Link to the Past (hash 608c22b8...):
 * `{Success, GameId, Title, RichPresencePatch, Sets: [{Title, Type,
 * AchievementSetId, GameId, Achievements, Leaderboards}]}`. The core set has
 * `Type: "core"` and a null title; each bonus set ("Low%", `Type: "bonus"`) has
 * its own `GameId` on the web API (38565), which is how its progress is read.
 * Achievements and leaderboards have the same shape as `r=patch`.
 */
const achievementSetSchema = z
  .object({
    Title: z.string().nullish(),
    Type: z.string().default("core"),
    AchievementSetId: z.coerce.number(),
    GameId: z.coerce.number(),
    Achievements: z.array(achievementSchema).default([]),
    Leaderboards: z.array(leaderboardSchema).default([]),
  })
  .loose();

const achievementSetsSchema = z
  .object({
    Success: z.boolean().optional(),
    GameId: z.coerce.number(),
    Sets: z.array(achievementSetSchema).default([]),
  })
  .loose();

/** A set the content loads beside its core set: a bonus set, or another kind RA adds. */
export type Subset = {
  /** The web API's id for this set, distinct from the core game's. */
  gameId: number;
  title: string;
  type: string;
  achievements: PatchData["Achievements"];
  leaderboards: PatchData["Leaderboards"];
};

/**
 * The subsets of the content with this hash -- every set but the core one, which
 * keeps coming from `r=patch` and its cache. Empty for the many games with none.
 */
export async function fetchSubsets(
  hash: string,
  credentials: ConnectCredentials,
  signal?: AbortSignal,
): Promise<Subset[]> {
  const body = new URLSearchParams({
    u: credentials.username,
    t: credentials.token,
    r: "achievementsets",
    m: hash,
  });

  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": USER_AGENT,
      },
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    requestBudget.note("connect:achievementsets", 0);
    throw new ConnectError(`set list request failed: ${(error as Error).message}`);
  }
  requestBudget.note("connect:achievementsets", response.status);
  if (!response.ok) throw new ConnectError(`set list request: HTTP ${response.status}`);

  const parsed = achievementSetsSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new ConnectError(
      "set list response did not match the expected shape: " +
        parsed.error.issues.map((issue) => issue.path.join(".")).join(", "),
    );
  }
  if (parsed.data.Success === false) throw new ConnectError("set list request was refused");

  return parsed.data.Sets.filter((set) => set.Type !== "core").map((set) => ({
    gameId: set.GameId,
    title: set.Title || `Set ${set.AchievementSetId}`,
    type: set.Type,
    achievements: set.Achievements,
    leaderboards: set.Leaderboards,
  }));
}

/**
 * A week, like the code notes. Unlike the core logic, a new subset leaves no
 * trace in anything else the daemon reads -- the core set's web list does not
 * move -- so the revision check cannot catch it, and an expiry has to.
 */
const SUBSETS_TTL_MS = 7 * 24 * 60 * 60_000;

const cachedSubsetsSchema = z.object({
  fetchedAt: z.number(),
  subsets: z.array(
    z.object({
      gameId: z.number(),
      title: z.string(),
      type: z.string(),
      achievements: z.array(achievementSchema),
      leaderboards: z.array(leaderboardSchema),
    }),
  ),
});

function subsetsFile(directory: string, hash: string): string {
  return join(directory, "sets", `${hash}.json`);
}

/**
 * The cached subsets of a hash, with whether they are within their week. A
 * stale entry is still returned: when RA cannot be reached, last week's subsets
 * beat none. Null when nothing usable is cached.
 */
export async function readCachedSubsets(
  directory: string,
  hash: string,
  now = Date.now(),
): Promise<{ subsets: Subset[]; fresh: boolean } | null> {
  try {
    const parsed = cachedSubsetsSchema.safeParse(JSON.parse(await readFile(subsetsFile(directory, hash), "utf8")));
    if (!parsed.success) return null;
    return { subsets: parsed.data.subsets, fresh: now - parsed.data.fetchedAt <= SUBSETS_TTL_MS };
  } catch {
    return null;
  }
}

/** Throws and lets the caller log, like `writeCachedPatch`. An empty list is cached too. */
export async function writeCachedSubsets(
  directory: string,
  hash: string,
  subsets: Subset[],
  now = Date.now(),
): Promise<void> {
  await mkdir(join(directory, "sets"), { recursive: true });
  await writeFile(subsetsFile(directory, hash), JSON.stringify({ fetchedAt: now, subsets }), "utf8");
}
