/**
 * Measured achievements -- RetroArch's "Progress Indicator", recomputed locally.
 *
 * Some achievements carry a `Measured` condition: "open all 5 chests in the
 * Eastern Palace" is a sum of five bit reads compared against 5. RetroArch draws
 * that as a transient on-screen widget; the RA web API never exposes it, and the
 * log never mentions it. Both were verified, not assumed.
 *
 * Evaluating it ourselves is cheap *when the measurement is stateless* -- a pure
 * function of the current RAM. When it is not (a hit target such as "collect
 * 100 rupees", which rcheevos counts one frame at a time) the achievement is
 * dropped at parse time by `src/rcheevos.ts` and never reaches the panel.
 *
 * Only the conditions up to the `Measured` one are read; everything after it is
 * the trigger tail that decides whether the achievement actually fires, which is
 * RetroArch's job.
 */

import {
  type Condition,
  type Peek,
  UnsupportedExpression,
  collectAddresses,
  isStateless,
  measureTrigger,
  parseConditionGroup,
  splitAltGroups,
} from "./rcheevos.ts";

/** An achievement whose measurement we were able to compile. */
export type TrackableAchievement = {
  id: number;
  title: string;
  description: string;
  badgeName: string | null;
  /** RA's `progression` / `missable` / `win_condition`, or null. */
  type: string | null;
  conditions: Condition[];
};

export type TrackerReading = {
  id: number;
  current: number;
  target: number;
};

/** The shape `src/ra-connect.ts` hands us, kept structural to stay testable. */
export type PatchAchievement = {
  ID: number;
  Title: string;
  Description: string;
  MemAddr: string;
  BadgeName?: string | null | undefined;
  Flags?: number | null | undefined;
  Type?: string | null | undefined;
};

/**
 * RA reserves a block of very high ids for the client-integrity achievements it
 * injects into every set ("Warning: Unknown Emulator"). They are not real
 * achievements and must never appear in the HUD.
 */
const LOCAL_ACHIEVEMENT_ID_FLOOR = 100_000_000;

/**
 * Compile the measured achievements of a set.
 *
 * Anything unsupported is skipped silently here -- an unparseable achievement is
 * the normal case, not an error, and logging one line per achievement per game
 * would be noise. The caller reports the surviving count instead.
 */
export function compileTrackers(achievements: PatchAchievement[]): TrackableAchievement[] {
  const compiled: TrackableAchievement[] = [];

  for (const achievement of achievements) {
    if (achievement.ID >= LOCAL_ACHIEVEMENT_ID_FLOOR) continue;
    // Flags 5 = unofficial/demoted: RetroArch does not track these either.
    if (achievement.Flags != null && achievement.Flags !== 3) continue;

    const core = splitAltGroups(achievement.MemAddr ?? "")[0] ?? "";
    if (!/(^|_)[MG]:/.test(core)) continue;

    let conditions: Condition[];
    try {
      conditions = parseConditionGroup(core);
    } catch (error) {
      if (!(error instanceof UnsupportedExpression)) throw error;
      continue;
    }

    // The parser now accepts hit targets and ResetIf, because the challenge
    // indicator in `src/trigger.ts` needs them. A *measurement* must not use
    // them: its number is published as fact, and a hit count we sample at 4 Hz
    // is not one. Refusing here keeps the two paths honest independently.
    if (!isStateless(conditions)) continue;

    compiled.push({
      id: achievement.ID,
      title: achievement.Title,
      description: achievement.Description,
      badgeName: achievement.BadgeName ?? null,
      type: achievement.Type ?? null,
      conditions,
    });
  }

  return compiled;
}

/**
 * Read every compiled tracker against a memory snapshot.
 *
 * A tracker whose gate is false (you are in a different dungeon) or whose
 * addresses were not fetched simply does not appear in the result.
 */
export function readTrackers(
  trackers: TrackableAchievement[],
  peek: Peek,
): TrackerReading[] {
  const readings: TrackerReading[] = [];

  for (const tracker of trackers) {
    let measured;
    try {
      measured = measureTrigger(tracker.conditions, peek);
    } catch {
      // An address outside the fetched spans: drop this one, keep the rest.
      continue;
    }
    if (!measured || !measured.gated) continue;
    // A zero counter is shown, not hidden. RetroArch's own indicator is
    // transient and only appears when the value moves, which is precisely the
    // behaviour this HUD exists to replace: walking into a dungeon and being
    // told "0/13 chests here" is the most useful moment the tracker has. The
    // gate above is what keeps other dungeons' counters off screen -- suppressing
    // zeroes as well hid the tracker for every freshly entered room.
    if (measured.current < 0 || measured.current > measured.target) continue;
    readings.push({ id: tracker.id, current: measured.current, target: measured.target });
  }

  return readings;
}

/** Every address the compiled trackers can read. */
export function trackerAddresses(
  trackers: TrackableAchievement[],
  into: Map<number, number> = new Map(),
): Map<number, number> {
  for (const tracker of trackers) collectAddresses(tracker.conditions, into);
  return into;
}
