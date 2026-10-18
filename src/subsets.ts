import { gamePageUrl } from "./ra-api.ts";
import type { HudGameAchievement, HudSubset } from "./state.ts";

/**
 * The web side of the loaded content's subsets: their achievement lists, and
 * when each is next fetched.
 *
 * A subset ("Low%" on A Link to the Past) is a set of its own on RA, with its
 * own game id on the web API (38565 beside 355), so its rows, unlock states and
 * rarities come from its own `API_GetGameInfoAndUserProgress`. The live layer
 * learns which subsets the content runs from the Connect API
 * (`fetchSubsets`); this keeps their web lists current without adding to the
 * game-load burst:
 *
 *   - the first fetch waits past the burst, and subsets go one at a time;
 *   - after that, a list is refetched when something points at it -- its
 *     counter moved on the sentinel, or the log announced one of its unlocks --
 *     and otherwise every five minutes at most;
 *   - a failure retries after a minute, a 429 after the daemon's throttle floor.
 *
 * Kept out of `main.ts`, with the clock passed in, so the schedule is tested
 * rather than trusted.
 */

/** A list with nothing pointing at it is refetched this often, as a backstop. */
export const SUBSET_BACKSTOP_MS = 5 * 60_000;
/** The first fetch waits past the game-load burst. */
export const SUBSET_FIRST_DELAY_MS = 5_000;
/** Two subset fetches never go out closer than this. */
export const SUBSET_SPACING_MS = 2_000;
/** After an ordinary failure. */
export const SUBSET_RETRY_MS = 60_000;

/**
 * Display orders of the n-th subset's rows start at n times this, so a list in
 * RA's order shows the whole core set first, then each subset in turn. RA's own
 * orders within a set stay well below it (A Link to the Past: under 200).
 */
const ORDER_STRIDE = 100_000;

export class Subsets {
  private parentId: number | null = null;
  private sets: { gameId: number; title: string }[] = [];
  private lists = new Map<number, HudGameAchievement[]>();
  private dueAt = new Map<number, number>();
  private nextAnyAt = 0;
  /** Achievement id -> the subset game id it belongs to. */
  private owner = new Map<number, number>();

  /** Start over for a game load: forget the last game's lists, schedule the new ones. */
  reset(parentId: number | null, sets: { gameId: number; title: string }[], now: number): void {
    this.parentId = parentId;
    this.sets = sets;
    this.lists.clear();
    this.owner.clear();
    this.dueAt.clear();
    this.nextAnyAt = now + SUBSET_FIRST_DELAY_MS;
    for (const set of sets) this.dueAt.set(set.gameId, now + SUBSET_FIRST_DELAY_MS);
  }

  /** The core game these subsets belong to; null when none is loaded. */
  parent(): number | null {
    return this.parentId;
  }

  /** The subsets' game ids, in RA's order -- for the sentinel's single request. */
  ids(): number[] {
    return this.sets.map((s) => s.gameId);
  }

  /** The subset whose list is due now, earliest first, or null. One at a time. */
  due(now: number): number | null {
    if (now < this.nextAnyAt) return null;
    let next: number | null = null;
    let at = Infinity;
    for (const [gameId, dueAt] of this.dueAt) {
      if (dueAt <= now && dueAt < at) {
        next = gameId;
        at = dueAt;
      }
    }
    return next;
  }

  /** Something points at this subset's list: refetch it as soon as the spacing allows. */
  want(gameId: number, now: number): void {
    if (this.dueAt.has(gameId)) this.dueAt.set(gameId, Math.min(this.dueAt.get(gameId)!, now));
  }

  /** Its list arrived: label and order its rows, and schedule the backstop. */
  fetched(gameId: number, rows: HudGameAchievement[], now: number): void {
    const index = this.sets.findIndex((s) => s.gameId === gameId);
    if (index < 0) return;
    const title = this.sets[index]!.title;
    // RA leaves a subset's display orders at 0 more often than not; its ids
    // follow creation order, which is the set author's order in practice.
    const ordered = [...rows].sort((a, b) => a.displayOrder - b.displayOrder || a.id - b.id);
    const list = ordered.map((row, i) => ({ ...row, set: title, displayOrder: (index + 1) * ORDER_STRIDE + i }));
    this.lists.set(gameId, list);
    for (const row of list) this.owner.set(row.id, gameId);
    this.dueAt.set(gameId, now + SUBSET_BACKSTOP_MS);
    this.nextAnyAt = now + SUBSET_SPACING_MS;
  }

  /** Its fetch failed: try again later, after the throttle floor on a 429. */
  failed(gameId: number, throttleMs: number, now: number): void {
    if (!this.dueAt.has(gameId)) return;
    this.dueAt.set(gameId, now + Math.max(SUBSET_RETRY_MS, throttleMs));
    this.nextAnyAt = now + SUBSET_SPACING_MS;
  }

  /** The subset game id an achievement belongs to, or null (core, or not ours). */
  subsetOf(achievementId: number): number | null {
    return this.owner.get(achievementId) ?? null;
  }

  /** Every subset row in hand, in display order: what follows the core list. */
  achievements(): HudGameAchievement[] {
    return this.sets.flatMap((s) => this.lists.get(s.gameId) ?? []);
  }

  /** Each subset's official ids, for the ones whose list is in hand (the revision check). */
  webIds(): Map<number, number[]> {
    return new Map([...this.lists].map(([gameId, list]) => [gameId, list.map((a) => a.id)]));
  }

  /**
   * Where you stand on each subset whose list is in hand, counting earned in the
   * mode played -- the rule every block follows. `rows` is the merged list, so
   * an unlock the log announced already counts.
   */
  summary(rows: HudGameAchievement[], hardcore: boolean): HudSubset[] {
    const out: HudSubset[] = [];
    for (const set of this.sets) {
      if (!this.lists.has(set.gameId)) continue;
      const mine = rows.filter((a) => this.owner.get(a.id) === set.gameId);
      out.push({
        gameId: set.gameId,
        title: set.title,
        earned: mine.filter((a) => a.unlocked && (!hardcore || a.hardcore)).length,
        total: mine.length,
        url: gamePageUrl(set.gameId),
      });
    }
    return out;
  }
}
