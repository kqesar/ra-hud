/**
 * Challenge indicators: which achievements are still winnable *right now*.
 *
 * RetroArch shows a badge for a "primed" achievement -- one you are actively in
 * the middle of. "Kill the boss without being hit" is primed once the fight
 * starts and un-primed the instant you take damage; "beat him with the
 * boomerang" un-primes when you land a sword hit. The badge disappearing is the
 * information: it tells you the attempt is dead and you can stop trying.
 *
 * That is a property of the *trigger*, not of a value, and unlike measured
 * progress it cannot be read from a snapshot. rcheevos keeps per-condition hit
 * counters and reacts to `ResetIf` frame by frame, so this module keeps the same
 * state machine and drives it from our polls.
 *
 * ## What that costs, stated plainly
 *
 * We sample RAM a few times a second; rcheevos evaluates every frame. Two
 * consequences, and they pull in opposite directions:
 *
 * - **Hit counts under-count.** One poll contributes at most one hit, so a
 *   condition needing 20 frames needs 20 polls here. Targets of 1 -- a latch,
 *   "did this ever happen" -- are the common case and behave correctly; larger
 *   targets prime late or never. Under-counting only ever *delays* an indicator,
 *   which is the safe direction.
 * - **A ResetIf lasting a single frame can be missed**, and that is the
 *   dangerous direction: the badge would linger on an attempt that is already
 *   dead. Two things make it rare in practice. Most resets are level conditions
 *   ("you are no longer in this room") that stay true for as long as they
 *   matter. And our `delta` means "the previous poll", 250 ms back, not the
 *   previous frame -- so `health < d(health)` stays true across the whole window
 *   after a hit rather than for one frame, which is exactly the case that
 *   matters most.
 *
 * So challenge indicators are **best-effort**, and labelled as such, whereas
 * measured progress remains exact. They are different promises and the code
 * keeps them apart: `isStateless` in `rcheevos.ts` is the boundary.
 */

import {
  type Condition,
  type Peek,
  UnsupportedExpression,
  collectAddresses,
  indirectionOffsets,
  parseConditionGroup,
  splitAltGroups,
} from "./rcheevos.ts";

export type CompiledTrigger = {
  core: Condition[];
  alts: Condition[][];
  /** No `Trigger` condition means no challenge indicator, as in rcheevos. */
  hasTrigger: boolean;
};

/** What the trigger is doing, in rcheevos' vocabulary. */
export type TriggerVerdict = "active" | "primed" | "triggered" | "paused" | "reset";

const hasFlag = (conditions: Condition[], flag: string) =>
  conditions.some((condition) => condition.flag === flag);

export function compileTrigger(memAddr: string): CompiledTrigger {
  const groups = splitAltGroups(memAddr).map(parseConditionGroup);

  // A trigger with nothing in any group would evaluate as permanently
  // *triggered* -- every group vacuously true -- and paint an achievement as
  // firing on the strength of having no conditions at all. Empty groups are
  // legitimate (see `parseConditionGroup`); a trigger made only of them is not.
  if (groups.every((group) => group.length === 0)) {
    throw new UnsupportedExpression("a trigger with no conditions in any group");
  }

  const [core = [], ...alts] = groups;
  return {
    core,
    alts,
    hasTrigger: groups.some((group) => hasFlag(group, "Trigger")),
  };
}

export function triggerAddresses(
  trigger: CompiledTrigger,
  into: Map<number, number> = new Map(),
): Map<number, number> {
  collectAddresses(trigger.core, into);
  for (const alt of trigger.alts) collectAddresses(alt, into);
  return into;
}

const COMPARE: Record<string, (a: number, b: number) => boolean> = {
  "=": (a, b) => a === b,
  "!=": (a, b) => a !== b,
  "<": (a, b) => a < b,
  "<=": (a, b) => a <= b,
  ">": (a, b) => a > b,
  ">=": (a, b) => a >= b,
};

function readOperandValue(
  condition: Condition,
  peek: Peek,
  addend: number,
  addressOffset = 0,
): number {
  return addend + term(condition.left, peek, addressOffset);
}

function term(t: Condition["left"], peek: Peek, addressOffset = 0): number {
  const base = operand(t.operand, peek, addressOffset);
  if (!t.scale) return base;
  const by = operand(t.scale.by, peek, addressOffset);
  if (t.scale.op === "/") return by === 0 ? 0 : base / by;
  return base * by;
}

function operand(
  op: Condition["left"]["operand"],
  peek: Peek,
  addressOffset = 0,
): number {
  if (op.kind === "constant") return op.value;
  const { size, timing } = op;
  const address = op.address + addressOffset;
  if (size.kind === "bytes") return peek(address, size.bytes, timing) >>> 0;
  const byte = peek(address, 1, timing) & 0xff;
  if (size.kind === "bit") return (byte >> size.bit) & 1;
  if (size.kind === "nibble") return size.half === "low" ? byte & 0x0f : byte >> 4;
  let count = 0;
  for (let b = byte; b !== 0; b >>= 1) count += b & 1;
  return count;
}

type GroupOutcome = {
  /** Every condition satisfied, including the `Trigger`-flagged ones. */
  met: boolean;
  /** Everything except the `Trigger` conditions satisfied: the primed test. */
  primedMet: boolean;
  reset: boolean;
  paused: boolean;
  /**
   * Positions of the conditions that are currently false.
   *
   * `evaluateGroup` already knows exactly which condition dropped `met`; keeping
   * the indexes rather than discarding them is what makes "one condition away"
   * expressible. Indexes rather than the conditions themselves so the array
   * stays cheap to rebuild four times a second.
   */
  unmet: number[];
  /** How many conditions were judged, i.e. could have appeared in `unmet`. */
  total: number;
};

/** What a trigger is waiting on, for the proximity radar. */
export type TriggerDetail = {
  /** Conditions still keeping this trigger from firing. */
  unmet: number;
  /** Conditions judged in total, so `unmet` can be read as a fraction. */
  total: number;
  /**
   * Those conditions themselves, so the caller can render them.
   *
   * The conditions rather than their serialised text: `src/code-notes.ts` turns
   * `0xH00f343>d0xH00f343` into `Bombs possessed ↑` and needs the parsed operands
   * to do it. `condition.source` still carries the raw form for the addresses RA
   * has no note for.
   */
  conditions: Condition[];
  /**
   * At least one hit counter has advanced.
   *
   * The radar's evidence-of-engagement test: a trigger whose counters have moved
   * is one this session has actually interacted with, as opposed to one that is
   * merely "not currently false" because you are on the other side of the map.
   */
  hits: boolean;
};

/**
 * Evaluate one condition group, advancing its hit counters.
 *
 * `hits` is mutated: it is the state that makes a challenge indicator possible
 * at all. It is indexed by position in the group, so it stays valid as long as
 * the compiled conditions do -- which is for the lifetime of one loaded game.
 */
function evaluateGroup(conditions: Condition[], hits: number[], peek: Peek): GroupOutcome {
  let met = true;
  let primedMet = true;
  let reset = false;
  let paused = false;
  const unmet: number[] = [];
  let total = 0;

  let addend = 0;
  let chain: { value: boolean; op: "and" | "or" } | null = null;
  let resetNext = false;
  let addHits = 0;
  // Where each condition actually reads, once preceding `AddAddress` links have
  // been followed. Zero for every condition of a set that uses no pointers, so
  // this costs one extra walk and changes nothing. See `indirectionOffsets`.
  const offsets = indirectionOffsets(conditions, peek);

  for (let index = 0; index < conditions.length; index += 1) {
    const condition = conditions[index]!;
    const flag = condition.flag;
    const at = offsets[index]!;

    // The pointer read contributes an address, never a truth value, and must not
    // count towards `total` -- it is not a condition the player can satisfy.
    if (flag === "AddAddress") continue;
    if (flag === "AddSource") {
      addend += term(condition.left, peek, at);
      continue;
    }
    if (flag === "SubSource") {
      addend -= term(condition.left, peek, at);
      continue;
    }

    const left = readOperandValue(condition, peek, addend, at);
    addend = 0;
    const raw = condition.compare
      ? COMPARE[condition.compare.op]!(left, term(condition.compare.right, peek, at))
      : left !== 0;

    const combined: boolean = chain
      ? (chain.op === "and" ? chain.value && raw : chain.value || raw)
      : raw;

    if (flag === "AndNext") {
      chain = { value: combined, op: "and" };
      continue;
    }
    if (flag === "OrNext") {
      chain = { value: combined, op: "or" };
      continue;
    }
    chain = null;

    // ResetNextIf clears the counter of the condition that follows it, and
    // nothing else -- unlike ResetIf, which wipes the whole trigger.
    if (flag === "ResetNextIf") {
      resetNext = combined;
      continue;
    }
    if (resetNext) {
      hits[index] = 0;
      resetNext = false;
    }

    // A condition keeps a counter if it has a target of its own, or if it feeds
    // one through AddHits/SubHits. Counting happens exactly once here: doing it
    // again inside the AddHits branch below double-counted every `C:cond.1.`,
    // which is the shape RA uses for "did this ever happen".
    const counted = condition.hitTarget > 0 || flag === "AddHits" || flag === "SubHits";
    if (counted && combined) {
      // One poll, one hit. rcheevos counts one per frame; see the header.
      const capped = condition.hitTarget > 0 && hits[index]! >= condition.hitTarget;
      if (!capped) hits[index] = hits[index]! + 1;
    }

    if (flag === "AddHits") {
      addHits += hits[index]!;
      continue;
    }
    if (flag === "SubHits") {
      addHits -= hits[index]!;
      continue;
    }

    const satisfied =
      condition.hitTarget > 0 ? hits[index]! + addHits >= condition.hitTarget : combined;
    addHits = 0;

    if (flag === "PauseIf") {
      if (satisfied) paused = true;
      continue;
    }
    if (flag === "ResetIf") {
      if (satisfied) reset = true;
      continue;
    }

    total += 1;
    if (!satisfied) {
      met = false;
      unmet.push(index);
      // A Trigger condition is the one thing allowed to be unmet while primed.
      if (flag !== "Trigger") primedMet = false;
    }
  }

  return { met, primedMet, reset, paused, unmet, total };
}

/**
 * A live trigger: the compiled conditions plus the hit counters they need.
 *
 * One instance per achievement per loaded game. `clear()` on a reset is what
 * makes "you got hit, the attempt is over" show up as the badge disappearing.
 */
export class TriggerRuntime {
  private readonly trigger: CompiledTrigger;
  private readonly coreHits: number[];
  private readonly altHits: number[][];
  /** Last poll's verdicts, kept so `detail()` costs nothing extra. */
  private lastCore: GroupOutcome | null = null;
  private lastAlts: GroupOutcome[] = [];

  constructor(trigger: CompiledTrigger) {
    this.trigger = trigger;
    this.coreHits = new Array(trigger.core.length).fill(0);
    this.altHits = trigger.alts.map((alt) => new Array(alt.length).fill(0));
  }

  private clearHits(): void {
    this.coreHits.fill(0);
    for (const hits of this.altHits) hits.fill(0);
  }

  /**
   * Advance one poll.
   *
   * Throws if an address was not fetched; the caller drops this achievement for
   * the tick rather than letting one missing span decide a verdict.
   */
  evaluate(peek: Peek): TriggerVerdict {
    const core = evaluateGroup(this.trigger.core, this.coreHits, peek);
    const alts = this.trigger.alts.map((alt, index) =>
      evaluateGroup(alt, this.altHits[index]!, peek),
    );

    // Recorded before any early return: a paused or reset trigger is exactly the
    // case the radar wants to describe, so its outcome must not be the stale one
    // from whenever it last ran to completion.
    this.lastCore = core;
    this.lastAlts = alts;

    // A pause freezes the counters where they are; it does not clear them, so
    // the check comes before the reset and before anything else is concluded.
    if (core.paused || alts.some((alt) => alt.paused)) return "paused";

    if (core.reset || alts.some((alt) => alt.reset)) {
      this.clearHits();
      return "reset";
    }

    const anyAlt = (pick: (outcome: GroupOutcome) => boolean) =>
      this.trigger.alts.length === 0 || alts.some(pick);

    if (core.met && anyAlt((alt) => alt.met)) return "triggered";
    if (this.trigger.hasTrigger && core.primedMet && anyAlt((alt) => alt.primedMet)) {
      return "primed";
    }
    return "active";
  }

  reset(): void {
    this.clearHits();
    this.lastCore = null;
    this.lastAlts = [];
  }

  /**
   * What this trigger is waiting on, as of the last `evaluate`.
   *
   * The core group must hold *and* one alt group must hold, so the honest count
   * is the core's unmet conditions plus those of the alt that is closest -- the
   * one the player is most plausibly working towards. Reporting the sum over
   * every alt would make a set with four routes to the same achievement look
   * four times further away than it is.
   *
   * Null before the first evaluation, and after a `reset()` dropped the state.
   */
  detail(): TriggerDetail | null {
    const core = this.lastCore;
    if (!core) return null;

    let unmet = core.unmet.length;
    let total = core.total;
    const conditions = core.unmet.map((index) => this.trigger.core[index]!);

    if (this.lastAlts.length > 0) {
      let best = 0;
      for (let index = 1; index < this.lastAlts.length; index += 1) {
        if (this.lastAlts[index]!.unmet.length < this.lastAlts[best]!.unmet.length) {
          best = index;
        }
      }
      const alt = this.lastAlts[best]!;
      unmet += alt.unmet.length;
      total += alt.total;
      for (const index of alt.unmet) conditions.push(this.trigger.alts[best]![index]!);
    }

    const hits =
      this.coreHits.some((count) => count > 0) ||
      this.altHits.some((counts) => counts.some((count) => count > 0));

    return { unmet, total, conditions, hits };
  }
}

/** Compile a trigger, or null when it uses something we do not model. */
export function tryCompileTrigger(memAddr: string): CompiledTrigger | null {
  try {
    return compileTrigger(memAddr);
  } catch (error) {
    if (error instanceof UnsupportedExpression) return null;
    throw error;
  }
}
