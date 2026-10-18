/**
 * The end-of-session recap: what the sitting produced, held on screen for a
 * moment after the game closes.
 *
 * The panel used to vanish the instant RetroArch closed -- exactly when the
 * evening's tally becomes interesting. This assembles it from the session log at
 * the moment the session ends, before the log closes it, and the daemon keeps
 * publishing it until `until`. Pure: everything it needs is passed in, so what
 * the recap claims is under test.
 */

import { pathToFileURL } from "node:url";
import type { LeaderboardStats, SessionUnlock } from "./history.ts";
import type { HudGameAchievement, HudRecap } from "./state.ts";

/** How long the recap stays up once the game has closed. */
export const RECAP_HOLD_MS = 20_000;
/** A sitting shorter than this, with nothing earned or attempted, is not worth a recap. */
const RECAP_MIN_SESSION_MS = 60_000;

export type RecapInput = {
  game: string;
  startedAt: number;
  endedAt: number;
  unlocks: SessionUnlock[];
  /** Achievement rows for titles and badges; an unknown id keeps its number. */
  achievements: HudGameAchievement[];
  /** Per leaderboard attempted: its title and this session's aggregates. */
  boards: { id: number; title: string; stats: LeaderboardStats }[];
};

export function assembleRecap(input: RecapInput): HudRecap | null {
  const elapsedMs = Math.max(0, input.endedAt - input.startedAt);
  const boards = input.boards.filter((board) => board.stats.attempts > 0);
  // Nothing to tell: a game opened and closed, or a menu visit.
  if (input.unlocks.length === 0 && boards.length === 0 && elapsedMs < RECAP_MIN_SESSION_MS) {
    return null;
  }

  const byId = new Map(input.achievements.map((a) => [a.id, a]));
  const unlocks = input.unlocks.map((unlock) => {
    const row = byId.get(unlock.achievementId);
    return {
      id: unlock.achievementId,
      title: row?.title ?? `#${unlock.achievementId}`,
      badgeUrl: row?.badgeUrl ?? null,
      points: unlock.points,
      hardcore: unlock.hardcore,
      capture: unlock.screenshot ? pathToFileURL(unlock.screenshot).href : null,
    };
  });

  return {
    game: input.game,
    elapsedMs,
    points: unlocks.reduce((sum, unlock) => sum + unlock.points, 0),
    unlocks,
    boards: boards.map((board) => ({
      id: board.id,
      title: board.title,
      attempts: board.stats.attempts,
      bestMs: board.stats.bestMs,
    })),
    until: new Date(input.endedAt + RECAP_HOLD_MS).toISOString(),
  };
}
