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
 *
 * The `Measured` condition does not have to live in the core group. When it does
 * not, every alt group carrying one is a candidate and the core group supplies
 * the outer gate -- see `compileMeasurementGroups`.
 */

import {
  type Condition,
  type MemoryOperand,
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
  /**
   * True when this counter describes a *place* rather than the whole run.
   *
   * "Open all chests in the Tower of Hera" stops mattering the moment you leave;
   * "obtain all key items" never does. The panel has room for a handful of rows,
   * so the ones tied to where you are standing come first — see
   * `markLocationBound` for how they are told apart, which is not by name.
   */
  locationBound: boolean;
  /**
   * Every place this achievement's measurement can come from, in trigger order.
   *
   * Usually one: the core group. But a `Measured` condition is allowed to live in
   * an **alt group**, and a set that does so often provides several -- ALttP's
   * "obtain all key items" carries the same thirty-two term sum twice, gated on
   * two mutually exclusive states, so exactly one applies at any moment. Reading
   * only the core group missed those achievements entirely; reading only the
   * first alt would show the counter half the time.
   *
   * An alt candidate carries the core group's conditions ahead of its own, so
   * the core's context gate (is a game even running?) still applies.
   */
  groups: Condition[][];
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

    const groups = compileMeasurementGroups(achievement.MemAddr ?? "");
    if (groups.length === 0) continue;

    compiled.push({
      id: achievement.ID,
      title: achievement.Title,
      description: achievement.Description,
      badgeName: achievement.BadgeName ?? null,
      type: achievement.Type ?? null,
      locationBound: false,
      groups,
    });
  }

  markLocationBound(compiled);
  return compiled;
}

/**
 * A gate condition of the form `<memory> = <constant>`.
 *
 * Only these are evidence of a place. `!=` is excluded deliberately: sets use it
 * for guards like "not on the file-select screen", which every achievement
 * shares and which says nothing about where you are.
 */
/**
 * One `address = constant` gate found in a condition group.
 *
 * `operand` is kept alongside the decoded address so a caller that needs to
 * *read* the gate later does not have to reconstruct its size and endianness --
 * getting a bit index or a big-endian width wrong here produces a plausible
 * wrong number rather than an error.
 */
export type GateEquality = { address: number; value: number; operand: MemoryOperand };

export function gateEqualities(group: Condition[]): GateEquality[] {
  const found: GateEquality[] = [];

  for (const condition of group) {
    // Everything past the measurement is the trigger tail, not a gate.
    if (condition.flag === "Measured") break;
    if (condition.flag === "AddSource" || condition.flag === "SubSource") continue;
    if (!condition.compare || condition.compare.op !== "=") continue;
    if (condition.left.scale || condition.compare.right.scale) continue;
    if (condition.left.operand.kind !== "memory") continue;
    if (condition.compare.right.operand.kind !== "constant") continue;
    found.push({
      address: condition.left.operand.address,
      value: condition.compare.right.operand.value,
      operand: condition.left.operand,
    });
  }

  return found;
}

/**
 * How many trackers must gate on one address before it counts as a place.
 *
 * Two is not enough: a pair of achievements can share an unrelated flag by
 * coincidence. Three with differing values is a set deliberately using that byte
 * to say *which* place you are in.
 */
const DISCRIMINATOR_MIN_TRACKERS = 3;
const DISCRIMINATOR_MIN_VALUES = 2;

/**
 * Decide which counters are tied to a location, without knowing the game.
 *
 * There is no per-game configuration here and there must not be: the HUD sees
 * hundreds of sets and RA publishes no schema for what an address means. What it
 * does publish is the set itself, and the shape gives the answer away — **an
 * address that many trackers gate on, each against a different constant, is the
 * byte the set uses to distinguish rooms.**
 *
 * Measured on A Link to the Past: `0x00040c` (the code notes call it "Map ID")
 * is gated on by 14 of the 16 trackers with 15 distinct values, and everything
 * else is used by one or two. The two counters left global are "obtain all key
 * items" and the map-completion one, which is exactly right.
 *
 * A set too small to produce a discriminator leaves every counter global, and
 * the ordering degrades to what it was before this existed.
 */
export type PlaceCandidate = {
  address: number;
  /** How to read it, carried from the gate that revealed it. */
  operand: MemoryOperand;
  /** Achievements gating on it, and the distinct values they use. */
  users: number;
  values: number;
};

/**
 * Find the addresses a set uses to say *which* place you are in.
 *
 * Shared by `markLocationBound` below and by the "what is playable here" radar
 * (`src/here.ts`), which is why it takes bare `{id, groups}` rather than a
 * tracker: the two feed it different populations on purpose. Ordering trackers
 * is judged on the measured achievements alone, because that is the population
 * being ordered and it is the behaviour verified on real sessions; the radar
 * judges on every trigger in the set, which is far more evidence.
 *
 * Returned sorted by how much evidence backs each candidate, strongest first.
 */
export function findPlaceDiscriminators(
  achievements: Iterable<{ id: number; groups: Condition[][] }>,
): PlaceCandidate[] {
  const usage = new Map<
    number,
    { operand: MemoryOperand; users: Set<number>; values: Set<number> }
  >();

  for (const achievement of achievements) {
    for (const group of achievement.groups) {
      for (const { address, value, operand } of gateEqualities(group)) {
        let entry = usage.get(address);
        if (!entry) usage.set(address, (entry = { operand, users: new Set(), values: new Set() }));
        entry.users.add(achievement.id);
        entry.values.add(value);
      }
    }
  }

  return [...usage]
    .filter(
      ([, entry]) =>
        entry.users.size >= DISCRIMINATOR_MIN_TRACKERS &&
        entry.values.size >= DISCRIMINATOR_MIN_VALUES,
    )
    .map(([address, entry]) => ({
      address,
      operand: entry.operand,
      users: entry.users.size,
      values: entry.values.size,
    }))
    .sort((a, b) => b.users - a.users || b.values - a.values || a.address - b.address);
}

function markLocationBound(trackers: TrackableAchievement[]): void {
  const discriminators = new Set(
    findPlaceDiscriminators(trackers).map((candidate) => candidate.address),
  );
  if (discriminators.size === 0) return;

  for (const tracker of trackers) {
    tracker.locationBound = tracker.groups.some((group) =>
      gateEqualities(group).some(({ address }) => discriminators.has(address)),
    );
  }
}

const MEASURED = /(^|_)[MG]:/;

/**
 * Every group of a trigger that carries a measurement we are willing to publish.
 *
 * Returns an empty list -- meaning "no tracker" -- for the ordinary cases:
 * a trigger with no `Measured` condition at all, one using a construct the
 * parser refuses, or one whose measurement is stateful.
 */
function compileMeasurementGroups(memAddr: string): Condition[][] {
  const raw = splitAltGroups(memAddr);
  const coreRaw = raw[0] ?? "";
  if (raw.length === 0) return [];

  let core: Condition[];
  try {
    core = parseConditionGroup(coreRaw);
  } catch (error) {
    if (!(error instanceof UnsupportedExpression)) throw error;
    return [];
  }

  // The core group measures: the common case, and the alts are then the trigger
  // tail rather than alternative measurements.
  if (MEASURED.test(coreRaw)) return isStateless(core) ? [core] : [];

  const candidates: Condition[][] = [];
  for (const altRaw of raw.slice(1)) {
    if (!MEASURED.test(altRaw)) continue;
    let alt: Condition[];
    try {
      alt = parseConditionGroup(altRaw);
    } catch (error) {
      if (!(error instanceof UnsupportedExpression)) throw error;
      continue;
    }
    const candidate = [...core, ...alt];
    // The parser accepts hit targets and ResetIf because the challenge indicator
    // in `src/trigger.ts` needs them. A *measurement* must not use them: its
    // number is published as fact, and a hit count sampled at 4 Hz is not one.
    // This is what keeps "Masonry Maneuver" -- whose measurement is an AddHits
    // chain over flying tiles -- correctly out of the tracker list.
    if (!isStateless(candidate)) continue;
    candidates.push(candidate);
  }

  return candidates;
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
    // The first candidate whose gate is open wins. Alternative measurements are
    // mutually exclusive by construction -- a set writes them to cover two states
    // it cannot be in at once -- so "first open" is "the one that applies".
    let measured: ReturnType<typeof measureTrigger> = null;
    try {
      for (const group of tracker.groups) {
        const candidate = measureTrigger(group, peek);
        if (candidate?.gated) {
          measured = candidate;
          break;
        }
      }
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
  for (const tracker of trackers) {
    for (const group of tracker.groups) collectAddresses(group, into);
  }
  return into;
}
