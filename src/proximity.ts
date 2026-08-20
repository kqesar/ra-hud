/**
 * The proximity radar: achievements you are one condition away from.
 *
 * `src/challenges.ts` deliberately compiles only the achievements carrying a
 * `Trigger` condition, because that is rcheevos' rule for a challenge
 * *indicator*. On a typical set that is a handful out of a hundred, so most of
 * the trigger engine that already exists here never runs. This module compiles
 * the rest and asks a different question of them: not "is this primed?" but
 * "how many conditions are still false?".
 *
 * One condition away is the interesting answer. It is the difference between a
 * player who is about to leave a room they will not be able to re-enter and one
 * who has already finished with it.
 *
 * ## Noise is the problem, not cost
 *
 * Compiling every trigger is affordable -- the address planner coalesces the
 * extra reads (see `src/core-memory.ts`) -- but almost every trigger in a set is
 * unmet at any given moment, simply because you are elsewhere in the game. Two
 * filters keep the panel honest, both heuristic and both dials:
 *
 * - **`maxUnmet`** (default 1). The strong one. "One condition missing" is a
 *   claim worth reading; "eleven conditions missing" is the rest of the game.
 * - **Evidence of engagement.** Either a hit counter has advanced -- proof this
 *   session actually interacted with the trigger -- or the trigger has been
 *   `active` rather than `paused` for a run of consecutive polls. Sets use
 *   `PauseIf` for exactly this ("not in this dungeon"), so a trigger that stays
 *   unpaused is one whose gate you are standing inside.
 *
 * ## Naming the conditions
 *
 * This module was first written believing a condition could only ever be shown
 * as `0xH00f343>d0xH00f343`, because RA supposedly publishes no naming for RAM
 * addresses. That was wrong, and it made the feature close to useless in
 * practice. Set developers annotate addresses in RA's Memory Inspector and
 * `dorequest.php?r=codenotes2` returns those annotations, so the same condition
 * reads `Bombs possessed ↑`. See `src/code-notes.ts`.
 *
 * Coverage is a property of how carefully a set was mapped -- 86 % of the
 * addresses this module reads on A Link to the Past -- and an address with no
 * note keeps its raw expression. The *count* leads regardless, because it is the
 * part that is always readable.
 *
 * ## Why most "one away" triggers are edge tests, and why that is fine
 *
 * Measured on a real set: of the triggers sitting at exactly one unmet
 * condition, nearly all are waiting on an edge -- `X > d(X)`, "this value just
 * went up" -- which is how RA writes "you picked the item up".
 *
 * Our `delta` is the previous *poll*, 250 ms back, not the previous frame, so we
 * essentially never observe that edge and the trigger stays at one unmet
 * condition indefinitely. That looked like a reason to filter these out, and it
 * is not: the row is a true statement of what is missing, it is the most
 * actionable thing the radar can say once the address is named
 * (`Bombs possessed ↑` means "go pick up a bomb"), and it clears on its own --
 * RetroArch's own rcheevos does see the frame, the unlock lands, and the earned
 * filter in `src/live.ts` drops the row.
 *
 * Filtering them would have removed exactly the rows worth reading. Naming them
 * was the fix; the unreadable expression was the whole problem.
 *
 * Nothing here is exact, for the same reason challenge indicators are not: we
 * sample RAM a few times a second and rcheevos evaluates every frame. See the
 * header of `src/trigger.ts` for which way that errs.
 */

import type { Condition, Peek } from "./rcheevos.ts";
import { type ChallengeAchievement, compileTriggerAchievements } from "./challenges.ts";
import type { PatchAchievement } from "./trackers.ts";
import { triggerAddresses } from "./trigger.ts";

/**
 * One compiled achievement plus the run-length the engagement test needs.
 *
 * The counter lives on the entry rather than in a side map because entries are
 * rebuilt whenever a game loads, which is exactly when the counters must reset.
 */
export type ProximityEntry = ChallengeAchievement & { activePolls: number };

export type ProximityOptions = {
  /** Report a trigger only when at most this many conditions are still false. */
  maxUnmet: number;
  /** Consecutive un-paused polls that stand in for a hit counter as evidence. */
  minActivePolls: number;
};

export type ProximityReading = {
  id: number;
  unmet: number;
  total: number;
  /** The unmet conditions, for `src/code-notes.ts` to name. */
  conditions: Condition[];
};

/**
 * One pass over every trigger, yielding both answers.
 *
 * The primed ids come back alongside the rankings because a trigger must be
 * advanced exactly once per poll: evaluating the same achievement twice would
 * double every hit counter it carries. So when the radar is on it feeds the
 * challenge indicators too, and `readChallenges` is not called at all.
 */
export type ProximityPass = {
  primed: number[];
  nearby: ProximityReading[];
};

/**
 * Compile every achievement of a set, not only the ones with a `Trigger`.
 *
 * The two filters that remain -- RA's local-achievement id floor and
 * `Flags !== 3` -- are shared with the challenge indicators; see
 * `compileTriggerAchievements`.
 */
export function compileProximity(achievements: PatchAchievement[]): ProximityEntry[] {
  return compileTriggerAchievements(achievements, { requireTrigger: false }).map(
    (entry) => ({ ...entry, activePolls: 0 }),
  );
}

export function proximityAddresses(
  entries: ProximityEntry[],
  into: Map<number, number> = new Map(),
): Map<number, number> {
  for (const entry of entries) triggerAddresses(entry.trigger, into);
  return into;
}

/**
 * Advance every trigger by one poll and rank what is close.
 *
 * Every compiled trigger is evaluated, including the ones that will be filtered
 * out: the hit counters and resets only stay in step with the game if the state
 * machine sees every sample. Filtering happens after evaluation, never instead
 * of it.
 */
export function readProximity(
  entries: ProximityEntry[],
  peek: Peek,
  options: ProximityOptions,
): ProximityPass {
  const primed: number[] = [];
  const nearby: ProximityReading[] = [];

  for (const entry of entries) {
    let verdict;
    try {
      verdict = entry.runtime.evaluate(peek);
    } catch {
      // An address outside the fetched spans. The counters are now out of step
      // with reality, so drop them rather than carry a half-updated state.
      entry.runtime.reset();
      entry.activePolls = 0;
      continue;
    }

    // A paused trigger is gated out -- wrong dungeon, wrong mode, wrong file.
    // The run-length restarting is the whole point of the engagement test.
    entry.activePolls = verdict === "paused" ? 0 : entry.activePolls + 1;

    if (verdict === "primed") {
      primed.push(entry.id);
      // Already rendered as a live attempt; listing it again as "nearby" would
      // put the same achievement in two blocks of the panel at once.
      continue;
    }
    // Fired this poll: the unlock is on its way, not something to aim at.
    if (verdict === "triggered") continue;

    const detail = entry.runtime.detail();
    if (!detail) continue;
    // Zero unmet with no verdict of "triggered" means a ResetIf or PauseIf is
    // holding it, which is a different statement from "you are nearly there".
    if (detail.unmet === 0 || detail.unmet > options.maxUnmet) continue;
    if (!detail.hits && entry.activePolls < options.minActivePolls) continue;

    nearby.push({
      id: entry.id,
      unmet: detail.unmet,
      total: detail.total,
      conditions: detail.conditions,
    });
  }

  // Closest first. `total` breaks the tie because one condition missing out of
  // three is a sharper claim than one out of twenty -- the short trigger is the
  // one you are genuinely standing next to.
  nearby.sort((a, b) => a.unmet - b.unmet || a.total - b.total || a.id - b.id);

  return { primed, nearby };
}
