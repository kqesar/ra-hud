/**
 * Which achievements are live attempts right now.
 *
 * This is RetroArch's challenge indicator, rebuilt: an achievement whose trigger
 * is *primed* is one you are in the middle of and can still win. "Kill the boss
 * without being hit" primes when the fight starts and un-primes the moment you
 * take damage. The badge vanishing is the useful half -- it says the run is dead
 * and you can stop playing carefully.
 *
 * The state machine lives in `src/trigger.ts`; this module decides which
 * achievements get one, and turns verdicts into something the panel can draw.
 *
 * Unlike measured progress, this is best-effort by construction -- see the
 * header of `src/trigger.ts` for exactly which way it errs and why.
 */

import type { Peek } from "./rcheevos.ts";
import { type CompiledTrigger, TriggerRuntime, tryCompileTrigger, triggerAddresses } from "./trigger.ts";
import type { PatchAchievement } from "./trackers.ts";

export type ChallengeAchievement = {
  id: number;
  title: string;
  description: string;
  badgeName: string | null;
  type: string | null;
  trigger: CompiledTrigger;
  runtime: TriggerRuntime;
};

/**
 * RA reserves a block of very high ids for the client-integrity achievements it
 * injects into every set ("Warning: Unknown Emulator"). Never real achievements.
 */
const LOCAL_ACHIEVEMENT_ID_FLOOR = 100_000_000;

/**
 * Compile the achievements of a set into live triggers.
 *
 * Shared with the proximity radar (`src/proximity.ts`), which wants the same
 * compilation with one filter removed. The two filters that stay in both cases
 * are not preferences: an id above the floor is RA's own anti-cheat entry, and
 * `Flags !== 3` is an unofficial or demoted achievement RetroArch does not track
 * either.
 *
 * `requireTrigger` is the one that differs. A `Trigger` condition is rcheevos'
 * rule for a challenge *indicator*: without one there is no "everything but the
 * last step is done" state to report. The radar has no such requirement -- it
 * counts unmet conditions, which every trigger has.
 */
export function compileTriggerAchievements(
  achievements: PatchAchievement[],
  { requireTrigger }: { requireTrigger: boolean },
): ChallengeAchievement[] {
  const compiled: ChallengeAchievement[] = [];

  for (const achievement of achievements) {
    if (achievement.ID >= LOCAL_ACHIEVEMENT_ID_FLOOR) continue;
    if (achievement.Flags != null && achievement.Flags !== 3) continue;

    const trigger = tryCompileTrigger(achievement.MemAddr ?? "");
    if (!trigger) continue;
    if (requireTrigger && !trigger.hasTrigger) continue;

    compiled.push({
      id: achievement.ID,
      title: achievement.Title,
      description: achievement.Description,
      badgeName: achievement.BadgeName ?? null,
      type: achievement.Type ?? null,
      trigger,
      runtime: new TriggerRuntime(trigger),
    });
  }

  return compiled;
}

/** Every achievement that can produce a challenge indicator. */
export function compileChallenges(achievements: PatchAchievement[]): ChallengeAchievement[] {
  return compileTriggerAchievements(achievements, { requireTrigger: true });
}

export function challengeAddresses(
  challenges: ChallengeAchievement[],
  into: Map<number, number> = new Map(),
): Map<number, number> {
  for (const challenge of challenges) triggerAddresses(challenge.trigger, into);
  return into;
}

/**
 * Advance every trigger by one poll and report which are primed.
 *
 * Every compiled trigger must be evaluated on every poll, not just the ones we
 * intend to display: the hit counters and resets only stay correct if the state
 * machine sees every sample. Skipping the ones that are not currently primed
 * would quietly break the ones that are about to be.
 */
export function readChallenges(challenges: ChallengeAchievement[], peek: Peek): number[] {
  const primed: number[] = [];

  for (const challenge of challenges) {
    try {
      if (challenge.runtime.evaluate(peek) === "primed") primed.push(challenge.id);
    } catch {
      // An address outside the fetched spans. The trigger's counters are now
      // out of step with reality, so drop them rather than carry a half-updated
      // state into the next poll.
      challenge.runtime.reset();
    }
  }

  return primed;
}
