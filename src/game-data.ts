import type { GameCounters, GameProgress, GameProgression, UserGameRank } from "./ra-api.ts";
import type { HudGameAchievement, PendingUnlock } from "./state.ts";
import { Subsets } from "./subsets.ts";

/**
 * What the daemon holds about the game being played, in one place.
 *
 * These used to be a dozen module variables in `main.ts`, reset by hand in
 * three different functions -- the shape that already let the previous game's
 * state leak into the next one once (the live layer ran the previous game's
 * logic against the new game's memory). `Session` fixed that for the content's
 * lifetime; this does it for what RA said about the game. Each reset is a
 * method, so what a moment forgets is written down once.
 *
 * Not on `Session`: without the command interface there is never a session,
 * and the log tap and the polls still describe a game.
 */

/** Your rank on this game and how its players' unlock counts are spread. */
export type Placement = { gameId: number; rank: UserGameRank | null; distribution: Map<number, number> };

/**
 * Give up on a locally-detected unlock the server never confirms. Without this,
 * a single mis-parsed log line would leave a phantom achievement on the panel
 * until the daemon restarts.
 */
export const PENDING_TTL_MS = 10 * 60_000;

export class GameData {
  /** The core set's web list; a subset's rows live in `subsets`. See `all`. */
  achievements: HudGameAchievement[] = [];
  /** The game `achievements` describes. */
  achievementsGameId: number | null = null;
  /** The payload `achievements` came from: the game's header, before the summary has it. */
  progress: GameProgress | null = null;
  /**
   * Median unlock times, and the game and mode they describe. Keyed by mode
   * because RA computes a different median for the hardcore population --
   * flipping the emulator's mode must invalidate them, not reuse the other
   * population's figures.
   */
  progression: GameProgression | null = null;
  progressionKey: string | null = null;
  nextProgressionAt = 0;
  /** For the game it was fetched for; near-static, so once per game load. */
  placement: Placement | null = null;
  /** The loaded content's subsets: their web lists and schedule. */
  readonly subsets = new Subsets();
  /** Last counters the sentinel saw, to spot the moment they move. */
  counters: GameCounters | null = null;
  /** The same, per subset game id. */
  subsetCounters = new Map<number, GameCounters>();
  /** Unlocks RetroArch announced but RA has not confirmed yet. */
  pending: PendingUnlock[] = [];
  /** Something says the core set's list is out of date, right now. */
  setWanted = false;

  /**
   * The game's whole list: the core set's rows, then each subset's, when the
   * subsets in hand belong to the game the core list describes.
   */
  all(): HudGameAchievement[] {
    if (this.subsets.parent() !== this.achievementsGameId) return this.achievements;
    const extra = this.subsets.achievements();
    return extra.length === 0 ? this.achievements : [...this.achievements, ...extra];
  }

  /** New content loaded: what described the previous content's play goes. */
  newContent(): void {
    this.pending = [];
    this.counters = null;
  }

  /** The live layer now runs `gameId`, with these subsets. */
  newLiveGame(gameId: number, subsets: { gameId: number; title: string }[], now: number): void {
    this.subsets.reset(gameId, subsets, now);
    this.subsetCounters = new Map();
  }

  /** The content closed: its subsets no longer describe anything loaded. */
  endSession(now: number): void {
    this.subsets.reset(null, [], now);
  }

  /** Drop pending unlocks the server confirmed, or ones it never will. Returns the dropped ids. */
  reconcilePending(now: number): number[] {
    if (this.pending.length === 0) return [];
    const deadline = now - PENDING_TTL_MS;
    const list = this.all();
    const expired: number[] = [];
    this.pending = this.pending.filter((entry) => {
      if (list.some((a) => a.id === entry.id && a.unlocked)) return false;
      if (Date.parse(`${entry.at.replace(" ", "T")}Z`) < deadline) {
        expired.push(entry.id);
        return false;
      }
      return true;
    });
    return expired;
  }
}
