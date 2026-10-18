import { THROTTLED_BACKOFF_MS } from "./api-schedule.ts";
import { RaApiError } from "./ra-api.ts";
import type { Owed, Session } from "./session.ts";

/**
 * Per-game fetches a session owes and runs later, off the game-load burst.
 *
 * A game load already fires the summary, the counters, the set and the medians
 * at once; what merely decorates the panel (leaderboard standings, your
 * placement among the game's players) is owed for a few seconds later instead,
 * because RA answers a burst with 429. Each kind keeps its due time on the
 * `Session` (`standingsDue`, `placementDue`), and this runs one when its time
 * has come, with the policy they all share:
 *
 *   - the answer is applied only if the same session still has the same game
 *     loaded -- the requests are out for a while;
 *   - a failure is retried a bounded number of times, a 429 no sooner than the
 *     throttle floor the rest of the daemon observes;
 *   - nothing is retried over a fresh request made in the meantime (a
 *     leaderboard submission re-owes the standings at once).
 *
 * Never fatal: everything owed this way decorates a panel that works without it.
 */

/** One entry per retry after a failure; past the last, the game goes without. */
export const OWED_RETRY_MS = [30_000, 120_000];

export type OwedKey = "standingsDue" | "placementDue";

export type OwedJob<T> = {
  key: OwedKey;
  /** How the log names it: "leaderboard standings unavailable for game 355". */
  label: string;
  fetch: (gameId: number, signal: AbortSignal) => Promise<T>;
  /** Called only when the session that asked still has that game loaded. */
  apply: (result: T, gameId: number) => void;
};

export type OwedContext = {
  /** The session in force when the answer lands, which may no longer be the owner. */
  current: () => Session | null;
  clock: () => number;
  log: (message: string) => void;
};

/**
 * Run `job` if `owner` owes it for its loaded game and `now` has reached its
 * due time; do nothing otherwise. The debt is cleared before the request goes
 * out, so a slow answer is never fetched twice.
 */
export async function runOwed<T>(
  owner: Session,
  job: OwedJob<T>,
  now: number,
  signal: AbortSignal,
  context: OwedContext,
): Promise<void> {
  const due: Owed | null = owner[job.key];
  if (due === null || due.gameId !== owner.liveGameId || now < due.at) return;
  owner[job.key] = null;

  const { gameId, attempt } = due;
  const stillWanted = () => context.current() === owner && owner.liveGameId === gameId;
  try {
    const result = await job.fetch(gameId, signal);
    if (stillWanted()) job.apply(result, gameId);
  } catch (error) {
    const throttled = error instanceof RaApiError && error.status === 429;
    const retryIn = OWED_RETRY_MS[attempt];
    const retry = retryIn !== undefined && stillWanted() && owner[job.key] === null;
    const delay = Math.max(retryIn ?? 0, throttled ? THROTTLED_BACKOFF_MS : 0);
    if (retry) owner[job.key] = { gameId, at: context.clock() + delay, attempt: attempt + 1 };
    context.log(
      `${job.label} unavailable for game ${gameId}: ${(error as Error).message}` +
        (retry ? `; retrying in ${delay / 1000} s` : ""),
    );
  }
}
