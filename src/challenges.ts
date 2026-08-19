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

const LOCAL_ACHIEVEMENT_ID_FLOOR = 100_000_000;

/**
 * Compile every achievement that can produce a challenge indicator.
 *
 * Only triggers carrying a `Trigger` condition qualify, which is rcheevos' own
 * rule: without one there is no "everything but the last step is done" state to
 * report, and the achievement would either be unmet or already unlocked.
 */
export function compileChallenges(achievements: PatchAchievement[]): ChallengeAchievement[] {
  const compiled: ChallengeAchievement[] = [];

  for (const achievement of achievements) {
    if (achievement.ID >= LOCAL_ACHIEVEMENT_ID_FLOOR) continue;
    if (achievement.Flags != null && achievement.Flags !== 3) continue;

    const trigger = tryCompileTrigger(achievement.MemAddr ?? "");
    if (!trigger || !trigger.hasTrigger) continue;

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
