import type { HudGameAchievement } from "./state.ts";

/**
 * Has the game been beaten, or mastered, in the mode being played?
 *
 * RA's own rule, applied to the list the daemon already holds -- core set only,
 * pending unlocks included -- so the moment shows the instant the log reports
 * the deciding unlock, not when the site gets round to the award:
 *
 *   - mastered: every core achievement earned in the mode played ("completed"
 *     is the softcore name for the same thing);
 *   - beaten: every `progression` achievement earned, and at least one
 *     `win_condition` if the set has any. A set with neither type cannot be
 *     beaten at all, only mastered.
 *
 * No request: RA's `HighestAwardKind` would say the same thing minutes later.
 */
export type Award = "beaten" | "mastered" | null;

export function awardOf(core: HudGameAchievement[], hardcore: boolean): Award {
  if (core.length === 0) return null;
  const earned = (a: HudGameAchievement) => a.unlocked && (!hardcore || a.hardcore);
  if (core.every(earned)) return "mastered";
  const progression = core.filter((a) => a.type === "progression");
  const wins = core.filter((a) => a.type === "win_condition");
  if (progression.length === 0 && wins.length === 0) return null;
  const beaten = progression.every(earned) && (wins.length === 0 || wins.some(earned));
  return beaten ? "beaten" : null;
}
