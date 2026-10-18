/**
 * Where you stand on this game rather than in time: against its other players,
 * and against the median clock.
 *
 * Both figures are estimates and are worded as such on the panel, with the same
 * discipline as the missable radar: an estimate stated too firmly makes the
 * whole block ignorable.
 */

/**
 * Of the players who earned anything on this game, the share who have at least
 * as many achievements as you -- "you are in the 12 % with at least 74". RA's
 * distribution leaves out players with none, so they are not in the base
 * either. Null when you have none yourself, or RA had no distribution.
 */
export function shareAtLeast(
  distribution: Map<number, number>,
  earned: number,
): { atLeast: number; pct: number } | null {
  if (earned <= 0) return null;
  let total = 0;
  let above = 0;
  for (const [count, players] of distribution) {
    total += players;
    if (count >= earned) above += players;
  }
  if (total === 0) return null;
  return { atLeast: earned, pct: Math.round((above / total) * 1000) / 10 };
}

/**
 * Seconds still to master at the median pace: RA's median time to master the
 * game, minus where you sit on that same clock (the missable radar's position,
 * from the medians of what you have earned). A median of other people is not a
 * prediction about you, which is why the panel says "au rythme médian" and
 * shows tonight's own figures right beside it rather than computing a rate from
 * one evening -- boss retries and exploration make that number noise.
 */
export function remainingToMaster(
  medianToMasterSeconds: number | null,
  positionSeconds: number | null,
  remaining: number,
): number | null {
  if (remaining === 0 || medianToMasterSeconds === null || positionSeconds === null) return null;
  const left = medianToMasterSeconds - positionSeconds;
  return left > 0 ? left : null;
}
