/**
 * A strict, stateless subset of the rcheevos expression language.
 *
 * RetroAchievements ships the logic behind every achievement, leaderboard and
 * rich-presence script as a compact serialised string (`MemAddr`). rcheevos
 * evaluates it inside the emulator, once per frame, against emulated RAM. We
 * cannot do that: we sample RAM over RetroArch's UDP command interface a few
 * times a second, so anything that depends on *per-frame* state -- hit counts
 * above all -- is out of reach by construction.
 *
 * The response to that is not to approximate. It is to **refuse**: parsing
 * throws `UnsupportedExpression` on any construct this module does not model
 * exactly, and the caller drops the achievement rather than displaying a number
 * it cannot stand behind. A HUD showing nothing is fine; a HUD showing "3/20"
 * frozen forever because we missed 17 frame-ticks is worse than no HUD at all.
 *
 * Everything here is pure: parsing produces a plain AST, evaluation takes that
 * AST plus a `peek` callback. No sockets, no clock, no RetroArch -- which is
 * what makes the whole thing testable against fixtures.
 *
 * Reference for the serialisation:
 * https://retroachievements.org/dorequest.php?r=patch (what rcheevos consumes)
 */

/** Thrown at parse time for any construct outside the supported subset. */
export class UnsupportedExpression extends Error {
  constructor(what: string) {
    super(`unsupported rcheevos expression: ${what}`);
    this.name = "UnsupportedExpression";
  }
}

/**
 * How many bytes an operand reads, and how it folds them into a number.
 *
 * `bits` reads one byte and extracts a single bit; `bitcount` reads one byte and
 * counts the set bits (RA writes it `0xK`, and set authors lean on it for "how
 * many pendants do you have"). Nibbles are the low/high half of one byte.
 */
export type MemSize =
  | { kind: "bytes"; bytes: 1 | 2 | 3 | 4; endian: "little" | "big" }
  | { kind: "bit"; bit: number }
  | { kind: "bitcount" }
  | { kind: "nibble"; half: "low" | "high" };

/** Which snapshot an operand reads: the current one, or the previous poll. */
export type MemTiming = "current" | "delta" | "prior";

export type Operand =
  | { kind: "memory"; address: number; size: MemSize; timing: MemTiming }
  | { kind: "constant"; value: number };

/** `*` and `/` are the only operators RA puts inside a single term. */
/** The memory half of `Operand`, for callers that have already narrowed it. */
export type MemoryOperand = Extract<Operand, { kind: "memory" }>;

export type Term = { operand: Operand; scale: { op: "*" | "/"; by: Operand } | null };

export type Comparison = "=" | "!=" | "<" | "<=" | ">" | ">=";

/**
 * One condition of a group.
 *
 * `flag` is the two-character prefix RA writes before the condition (`A:` for
 * AddSource and so on); a bare condition has `flag: null`. Only the flags this
 * module models survive parsing -- everything else has already thrown.
 */
export type ConditionFlag =
  | "AddAddress"
  | "AddSource"
  | "SubSource"
  | "AndNext"
  | "OrNext"
  | "MeasuredIf"
  | "Measured"
  // Stateful flags. Meaningless to a single snapshot -- they only mean anything
  // to `src/trigger.ts`, which carries hit counters across polls. Anything
  // evaluating a lone snapshot must refuse them; see `isStateless`.
  | "Trigger"
  | "ResetIf"
  | "ResetNextIf"
  | "PauseIf"
  | "AddHits"
  | "SubHits";

export type Condition = {
  flag: ConditionFlag | null;
  /**
   * The condition exactly as RA serialised it, e.g. `R:0xH0200<d0xH0200`.
   *
   * Kept as the fallback label for a condition. RA *does* publish names for RAM
   * addresses -- see `src/code-notes.ts` -- but only for the addresses a set's
   * developers bothered to annotate, so this is what remains for the rest.
   * One short string per condition, held for the lifetime of one loaded game.
   */
  source: string;
  left: Term;
  /** Absent on AddSource/SubSource/Measured-without-target, which are values. */
  compare: { op: Comparison; right: Term } | null;
  /**
   * How many frames the comparison must hold, from RA's trailing `.20.`.
   *
   * Zero means "no target": the condition is simply true or false right now.
   * A non-zero target makes the condition stateful, because rcheevos counts one
   * hit per emulated frame and we sample far more slowly than that.
   */
  hitTarget: number;
};

const FLAGS: Record<string, ConditionFlag> = {
  A: "AddSource",
  B: "SubSource",
  N: "AndNext",
  O: "OrNext",
  Q: "MeasuredIf",
  M: "Measured",
  // G: is Measured rendered as a percentage; the value semantics are identical
  // and only the presentation differs, which is the panel's business, not ours.
  G: "Measured",
  T: "Trigger",
  R: "ResetIf",
  Z: "ResetNextIf",
  P: "PauseIf",
  C: "AddHits",
  D: "SubHits",
  I: "AddAddress",
};

/**
 * Flags that exist in the language and are still refused outright, mapped to
 * the reason. Naming them explicitly keeps a refusal self-documenting.
 */
const REFUSED_FLAGS: Record<string, string> = {
  K: "Remember (recall accumulator)",
};

/** Flags whose meaning survives being evaluated against a single snapshot. */
const STATELESS_FLAGS = new Set<ConditionFlag>([
  // The offset it contributes is computed from the same snapshot as everything
  // else in the group, so a measurement behind a pointer is as instantaneous as
  // one in front of it.
  "AddAddress",
  "AddSource",
  "SubSource",
  "AndNext",
  "OrNext",
  "MeasuredIf",
  "Measured",
]);

/**
 * Can this condition list be judged from one snapshot, with no memory of the past?
 *
 * Measured progress and rich presence both depend on the answer being yes: they
 * publish a number or a string derived purely from RAM as it is right now. A hit
 * target or a ResetIf makes that impossible -- the honest value depends on what
 * happened between frames we never saw -- so those callers refuse instead.
 */
export function isStateless(conditions: Condition[]): boolean {
  return conditions.every(
    (condition) =>
      condition.hitTarget === 0 &&
      (condition.flag === null || STATELESS_FLAGS.has(condition.flag)),
  );
}

const BIT_PREFIX: Record<string, number> = {
  M: 0, N: 1, O: 2, P: 3, Q: 4, R: 5, S: 6, T: 7,
};

/**
 * RA's size prefixes. The empty prefix is a 16-bit little-endian read, which is
 * why `0x 00a0` and `0x00a0` mean the same thing -- the space is cosmetic
 * and set authors use it inconsistently.
 */
function parseSize(prefix: string): MemSize {
  const p = prefix.trim().toUpperCase();
  if (p === "") return { kind: "bytes", bytes: 2, endian: "little" };
  if (p === "H") return { kind: "bytes", bytes: 1, endian: "little" };
  if (p === "W") return { kind: "bytes", bytes: 3, endian: "little" };
  if (p === "X") return { kind: "bytes", bytes: 4, endian: "little" };
  if (p === "I") return { kind: "bytes", bytes: 2, endian: "big" };
  if (p === "J") return { kind: "bytes", bytes: 3, endian: "big" };
  if (p === "G") return { kind: "bytes", bytes: 4, endian: "big" };
  if (p === "K") return { kind: "bitcount" };
  if (p === "L") return { kind: "nibble", half: "low" };
  if (p === "U") return { kind: "nibble", half: "high" };
  if (p in BIT_PREFIX) return { kind: "bit", bit: BIT_PREFIX[p]! };
  throw new UnsupportedExpression(`memory size prefix "0x${prefix}"`);
}

const MEMORY_OPERAND = /^([dp]?)0x([0-9A-Za-z ]*?)([0-9a-fA-F]+)$/;

export function parseOperand(raw: string): Operand {
  const token = raw.trim();
  if (token === "") throw new UnsupportedExpression("empty operand");

  const memory = MEMORY_OPERAND.exec(token);
  if (memory) {
    const [, timingRaw, prefix, addressHex] = memory;
    const timing: MemTiming =
      timingRaw === "d" ? "delta" : timingRaw === "p" ? "prior" : "current";
    return {
      kind: "memory",
      address: parseInt(addressHex!, 16),
      size: parseSize(prefix!),
      timing,
    };
  }

  // Floats carry an `f` prefix in RA's serialisation; a bare decimal is the
  // ordinary "multiply by 0.125" scaling case and is fine.
  if (/^[fF]/.test(token)) throw new UnsupportedExpression(`float operand "${token}"`);
  if (/^\d+(\.\d+)?$/.test(token)) return { kind: "constant", value: Number(token) };
  if (/^h[0-9a-fA-F]+$/i.test(token)) {
    return { kind: "constant", value: parseInt(token.slice(1), 16) };
  }
  if (/^0x[0-9a-fA-F]+$/i.test(token)) {
    return { kind: "constant", value: parseInt(token.slice(2), 16) };
  }
  throw new UnsupportedExpression(`operand "${token}"`);
}

/**
 * A term is one operand, optionally scaled: `0xH0204*0.125`, `0xH0205/0xH0205`.
 * RA never nests further than this inside a single condition.
 */
export function parseTerm(raw: string): Term {
  const token = raw.trim();
  // Split on the *last* operator so a `0x` prefix is never mistaken for one.
  const at = Math.max(token.lastIndexOf("*"), token.lastIndexOf("/"));
  if (at <= 0) return { operand: parseOperand(token), scale: null };
  const op = token[at] as "*" | "/";
  return {
    operand: parseOperand(token.slice(0, at)),
    scale: { op, by: parseOperand(token.slice(at + 1)) },
  };
}

const COMPARISON = /^(.*?)(!=|>=|<=|=|>|<)(.*)$/;

export function parseCondition(raw: string): Condition {
  const source = raw.trim();
  let body = raw;
  let flag: ConditionFlag | null = null;

  const prefixed = /^([A-Z]):/.exec(body);
  if (prefixed) {
    const letter = prefixed[1]!;
    const refused = REFUSED_FLAGS[letter];
    if (refused) throw new UnsupportedExpression(refused);
    const known = FLAGS[letter];
    if (!known) throw new UnsupportedExpression(`condition flag "${letter}:"`);
    flag = known;
    body = body.slice(prefixed[0].length);
  }

  // A trailing `.20.` is a hit target: the comparison must hold for 20 frames.
  //
  // The closing dot is not decoration -- without it this also swallows the
  // scaling factor in `0xH0204*0.125`, which silently drops most of a rich
  // presence script. `pnpm test` pins that case.
  let hitTarget = 0;
  const hits = /\.(\d+)\.$/.exec(body);
  if (hits) {
    hitTarget = Number(hits[1]);
    body = body.slice(0, hits.index);
  }

  const compared = COMPARISON.exec(body);
  if (!compared) return { flag, source, left: parseTerm(body), compare: null, hitTarget };
  return {
    flag,
    source,
    left: parseTerm(compared[1]!),
    compare: { op: compared[2] as Comparison, right: parseTerm(compared[3]!) },
    hitTarget,
  };
}

/** One `_`-separated list of conditions. */
/**
 * Parse one alternative group.
 *
 * **An empty group is a group of zero conditions, not a parse error.** RA's own
 * editor serialises a trailing `S` — 59 of GoldenEye 007's 141 achievements end
 * in one — and refusing it discarded the whole achievement, which is how it went
 * unnoticed: the trigger simply never appeared. rcheevos reads it as an empty
 * condset, and a conjunction of nothing is true, so a trigger carrying one fires
 * on its core group alone. Whatever the intent behind the artefact, matching
 * rcheevos is the only defensible reading.
 *
 * An empty condition *inside* a non-empty group (`0xH1=1__0xH2=2`) stays a
 * refusal. That is malformed rather than idiomatic, and inventing a meaning for
 * it would be guessing.
 */
export function parseConditionGroup(raw: string): Condition[] {
  if (raw.trim() === "") return [];
  return raw.split("_").map(parseCondition);
}

/**
 * Split a serialised trigger into its alternative groups.
 *
 * Groups are joined with a bare `S`, but `0xS` is also the bit-6 size prefix, so
 * a naive split corrupts any set using it. The lookbehind is the whole trick.
 */
export function splitAltGroups(raw: string): string[] {
  return raw.split(/(?<!0x)S/);
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/**
 * Reads `bytes` bytes at `address` from a snapshot, or throws if that address
 * was not fetched. Throwing (rather than returning 0) is deliberate: a missing
 * address must drop the whole item, not silently shift its value.
 */
export type Peek = (address: number, bytes: number, timing: MemTiming) => number;

/**
 * Read one operand, decoding RA's size prefix.
 *
 * Exported because bit indices, nibbles and big-endian widths are exactly the
 * kind of thing a second implementation gets subtly wrong -- and a wrong read
 * here produces a plausible number, not an error.
 */
export function readOperand(operand: Operand, peek: Peek, addressOffset = 0): number {
  if (operand.kind === "constant") return operand.value;

  const { size, timing } = operand;
  // `addressOffset` is whatever preceding `AddAddress` conditions resolved to,
  // and is zero everywhere else -- so a direct read is unchanged, and an
  // indirect one treats its declared address as an offset into the structure
  // the pointer found. See `indirectionOffsets`.
  const address = operand.address + addressOffset;
  if (size.kind === "bytes") {
    const raw = peek(address, size.bytes, timing);
    return raw >>> 0;
  }

  const byte = peek(address, 1, timing) & 0xff;
  if (size.kind === "bit") return (byte >> size.bit) & 1;
  if (size.kind === "nibble") return size.half === "low" ? byte & 0x0f : byte >> 4;
  // bitcount
  let count = 0;
  for (let b = byte; b !== 0; b >>= 1) count += b & 1;
  return count;
}

function evaluateTerm(term: Term, peek: Peek, addressOffset = 0): number {
  const base = readOperand(term.operand, peek, addressOffset);
  if (!term.scale) return base;
  const by = readOperand(term.scale.by, peek, addressOffset);
  // rcheevos defines division by zero as zero rather than as an error; sets rely
  // on it (`0xH0205/0xH0205` is the idiomatic "1 if non-zero, else 0").
  if (term.scale.op === "/") return by === 0 ? 0 : base / by;
  return base * by;
}

const COMPARE: Record<Comparison, (a: number, b: number) => boolean> = {
  "=": (a, b) => a === b,
  "!=": (a, b) => a !== b,
  "<": (a, b) => a < b,
  "<=": (a, b) => a <= b,
  ">": (a, b) => a > b,
  ">=": (a, b) => a >= b,
};

/**
 * Test one condition, with any pending AddSource/SubSource accumulator folded
 * into its left-hand side. Keeping the accumulator as a plain number here (as
 * rcheevos does) is what lets `A:` chains feed a comparison without inventing a
 * synthetic AST node.
 */
function compare(condition: Condition, peek: Peek, addend = 0, addressOffset = 0): boolean {
  const left = addend + evaluateTerm(condition.left, peek, addressOffset);
  if (!condition.compare) return left !== 0;
  return COMPARE[condition.compare.op](
    left,
    evaluateTerm(condition.compare.right, peek, addressOffset),
  );
}

/**
 * The address offset in effect for each condition of a group.
 *
 * `AddAddress` (`I:`) is how RA reaches memory whose location is not fixed --
 * an entity in a list, a struct the game allocated. The condition reads a
 * pointer, and every *following* condition treats its own declared address as an
 * offset from that pointer rather than as an absolute address. Chained `I:`
 * conditions walk a pointer chain: each link is read at the offset the previous
 * one produced.
 *
 * On a SNES set this is exotic; on consoles whose games allocate dynamically it
 * is ordinary. Measured with `pnpm coverage`: Metal Gear Solid uses it in **all
 * 112** of its achievements, so without this the entire set was invisible --
 * no trackers, no radar, no challenge indicators.
 *
 * Two readings had to be chosen, both matching rcheevos:
 *
 * - the accumulator **replaces** rather than adds, which is what makes a chain a
 *   chain: `I:ptrA_I:ptrB_0xH10=5` reads the pointer at `ptrA`, then the pointer
 *   at `ptrB + that`, then the byte at `0x10 + that`;
 * - it **resets after the first non-`I:` condition**, so a chain reaches exactly
 *   one condition unless it is repeated.
 *
 * `delta` and `prior` behind a pointer need no special case and get none. The
 * previous poll's snapshot either holds the same absolute address -- the pointer
 * did not move, and the comparison is exactly right -- or it does not, and `peek`
 * throws, dropping the item for that poll. Which is the honest answer: a delta
 * across two different addresses compares two different things.
 */
export function indirectionOffsets(conditions: Condition[], peek: Peek): number[] {
  const offsets = new Array<number>(conditions.length).fill(0);
  let offset = 0;

  for (let index = 0; index < conditions.length; index += 1) {
    const condition = conditions[index]!;
    offsets[index] = offset;
    if (condition.flag === "AddAddress") {
      offset = evaluateTerm(condition.left, peek, offset) >>> 0;
    } else {
      offset = 0;
    }
  }

  return offsets;
}

/**
 * Absolute addresses an indirect condition wants, given what is already read.
 *
 * The span planner works from a fixed address list decided once per game, and a
 * pointer target is by definition not that. So the reader resolves what it can
 * from the snapshot it has, asks for the addresses that produces, and repeats --
 * see `readIndirect` in `src/core-memory.ts`.
 *
 * Silent on anything it cannot resolve yet: an unread pointer simply contributes
 * nothing this round, and the next round asks again.
 */
export function indirectAddresses(
  conditions: Condition[],
  peek: Peek,
  into: Map<number, number> = new Map(),
): Map<number, number> {
  let offsets: number[];
  try {
    offsets = indirectionOffsets(conditions, peek);
  } catch {
    // A pointer in the chain is not readable yet. Nothing to ask for.
    return into;
  }

  const declare = (operand: Operand, offset: number) => {
    if (operand.kind !== "memory") return;
    const address = operand.address + offset;
    const bytes = operand.size.kind === "bytes" ? operand.size.bytes : 1;
    if ((into.get(address) ?? 0) < bytes) into.set(address, bytes);
  };

  for (let index = 0; index < conditions.length; index += 1) {
    const offset = offsets[index]!;
    if (offset === 0) continue;
    const condition = conditions[index]!;
    declare(condition.left.operand, offset);
    if (condition.left.scale) declare(condition.left.scale.by, offset);
    if (condition.compare) {
      declare(condition.compare.right.operand, offset);
      if (condition.compare.right.scale) declare(condition.compare.right.scale.by, offset);
    }
  }

  return into;
}

/**
 * Evaluate a condition group as a boolean.
 *
 * `AndNext` and `OrNext` chain into the *following* condition rather than
 * combining the two already seen, which is the part that trips up every naive
 * implementation. An accumulator holds the pending chain until a bare condition
 * closes it; AddSource/SubSource contribute to that closing condition's left
 * side instead of standing alone.
 */
export function evaluateConditions(conditions: Condition[], peek: Peek): boolean {
  let result = true;
  let chain: { value: boolean; op: "and" | "or" } | null = null;
  let addend = 0;
  const offsets = indirectionOffsets(conditions, peek);

  for (let index = 0; index < conditions.length; index += 1) {
    const condition = conditions[index]!;
    const at = offsets[index]!;

    // The pointer read itself contributes an address, never a truth value.
    if (condition.flag === "AddAddress") continue;
    if (condition.flag === "AddSource") {
      addend += evaluateTerm(condition.left, peek, at);
      continue;
    }
    if (condition.flag === "SubSource") {
      addend -= evaluateTerm(condition.left, peek, at);
      continue;
    }

    const ok = compare(condition, peek, addend, at);
    addend = 0;

    if (condition.flag === "AndNext") {
      chain = { value: chain ? combine(chain, ok) : ok, op: "and" };
      continue;
    }
    if (condition.flag === "OrNext") {
      chain = { value: chain ? combine(chain, ok) : ok, op: "or" };
      continue;
    }

    const closed = chain ? combine(chain, ok) : ok;
    chain = null;
    result = result && closed;
  }

  return result;
}

function combine(chain: { value: boolean; op: "and" | "or" }, next: boolean): boolean {
  return chain.op === "and" ? chain.value && next : chain.value || next;
}

/**
 * Evaluate an `_`-separated value expression -- the right-hand side of a
 * `Measured`, a rich-presence macro argument, or a leaderboard `VAL:`.
 *
 * Unlike a condition group this has no truth value: every AddSource/SubSource
 * accumulates and the final term contributes its own value. rcheevos truncates
 * the result towards zero.
 */
export function evaluateValue(conditions: Condition[], peek: Peek): number {
  let total = 0;
  const offsets = indirectionOffsets(conditions, peek);
  for (let index = 0; index < conditions.length; index += 1) {
    const condition = conditions[index]!;
    // A pointer read is a means of addressing, not a term of the sum.
    if (condition.flag === "AddAddress") continue;
    const value = evaluateTerm(condition.left, peek, offsets[index]!);
    total += condition.flag === "SubSource" ? -value : value;
  }
  return Math.trunc(total);
}

/** True when a term reads a past snapshot rather than the current one. */
function readsPastValue(term: Term): boolean {
  const past = (operand: Operand) => operand.kind === "memory" && operand.timing !== "current";
  return past(term.operand) || (term.scale ? past(term.scale.by) : false);
}

/**
 * The measured value of a trigger, with its target, or null when the trigger
 * carries no `Measured` condition.
 *
 * Only the conditions *up to and including* the `Measured` one are considered:
 * everything after it is the trigger tail that decides whether the achievement
 * fires, which is RetroArch's business, not the HUD's. The gate is every plain
 * or `MeasuredIf` condition preceding the measurement -- that is what keeps a
 * dungeon's chest counter off screen while you are in a different dungeon.
 */
export function measureTrigger(
  conditions: Condition[],
  peek: Peek,
): { current: number; target: number; gated: boolean } | null {
  let addend = 0;
  /**
   * Whether anything feeding the current accumulator read a past snapshot.
   *
   * The condition closing an `A:` chain often reads a bare `0`, so the delta is
   * invisible on the condition itself -- it lives in the terms above it. This
   * flag is what lets the gate test below see it.
   */
  let addendUsesPast = false;
  let gated = true;
  /**
   * Pending `AndNext`/`OrNext` chain.
   *
   * These used to be "treated conservatively", each judged on its own. That is
   * correct for AND and **wrong for OR**, and the failure was total rather than
   * marginal: A Link to the Past gates its Light World chest counter on
   * `O:MapID=0_MapID=255` -- overworld *or* indoors. Exactly one branch is ever
   * true, so judging them separately left the gate permanently false and the
   * tracker never appeared once. The Dark World counter, whose gate happens to
   * be two plain conditions, worked -- which is what made the bug look like a
   * property of one achievement rather than of this loop.
   */
  let chain: { value: boolean; op: "and" | "or" } | null = null;
  const offsets = indirectionOffsets(conditions, peek);

  for (let index = 0; index < conditions.length; index += 1) {
    const condition = conditions[index]!;
    const at = offsets[index]!;

    // Addressing, not arithmetic: it feeds `offsets`, never the accumulator.
    if (condition.flag === "AddAddress") continue;
    if (condition.flag === "AddSource") {
      addend += evaluateTerm(condition.left, peek, at);
      addendUsesPast ||= readsPastValue(condition.left);
      continue;
    }
    if (condition.flag === "SubSource") {
      addend -= evaluateTerm(condition.left, peek, at);
      addendUsesPast ||= readsPastValue(condition.left);
      continue;
    }

    if (condition.flag === "Measured") {
      // A chain closing on the measurement gates it, exactly like a plain
      // condition would.
      if (chain && !chain.value) gated = false;
      const current = Math.trunc(addend + evaluateTerm(condition.left, peek, at));
      if (!condition.compare) return null; // no target to show progress against
      const target = Math.trunc(evaluateTerm(condition.compare.right, peek, at));
      if (target <= 0) return null;
      return { current, target, gated };
    }

    /**
     * A condition reading a past snapshot is trigger mechanics, not a gate.
     *
     * "The total was between 52 and 55 last frame" is how a set makes an
     * achievement fire exactly once, at the transition. It says nothing about
     * whether the counter is meaningful *now*, which is the only question a
     * display gate asks -- and answering it with an edge test leaves the counter
     * visible for the one poll that straddles the change, or never.
     *
     * It is still consumed rather than skipped outright: the accumulator it
     * closes must be cleared, or its terms leak into the next condition.
     */
    if (addendUsesPast || readsPastValue(condition.left)
      || (condition.compare ? readsPastValue(condition.compare.right) : false)) {
      addend = 0;
      addendUsesPast = false;
      chain = null;
      continue;
    }

    // The accumulator belongs to the condition that closes it: `A:x_A:y_0>51`
    // asks whether x+y exceeds 51, not whether the literal zero does.
    const raw = compare(condition, peek, addend, at);
    addend = 0;
    addendUsesPast = false;
    const combined: boolean = chain
      ? (chain.op === "and" ? chain.value && raw : chain.value || raw)
      : raw;

    if (condition.flag === "AndNext") {
      chain = { value: combined, op: "and" };
      continue;
    }
    if (condition.flag === "OrNext") {
      chain = { value: combined, op: "or" };
      continue;
    }

    chain = null;
    // Plain and MeasuredIf conditions gate the display.
    if (!combined) gated = false;
  }

  return null;
}

/**
 * Every address a condition list reads at a *fixed* location, with its width.
 *
 * This is what the span planner works from, so it must contain only addresses
 * that are the same on every poll. A condition behind an `AddAddress` reads at
 * pointer + offset, and its declared address is that offset -- fetching it as if
 * it were absolute would read an unrelated part of memory and, worse, would look
 * like it worked. Those are skipped here and resolved per poll instead, by
 * `indirectAddresses`.
 *
 * The chain's own first link *is* fixed, and is collected: it is the only thing
 * that makes the rest resolvable at all.
 */
export function collectAddresses(
  conditions: Condition[],
  into: Map<number, number> = new Map(),
): Map<number, number> {
  const visit = (operand: Operand) => {
    if (operand.kind !== "memory") return;
    const bytes = operand.size.kind === "bytes" ? operand.size.bytes : 1;
    const known = into.get(operand.address) ?? 0;
    if (bytes > known) into.set(operand.address, bytes);
  };

  // Mirrors `indirectionOffsets` without needing to read memory: all it has to
  // know is *whether* a chain is open, not what it resolves to.
  let indirect = false;
  for (const condition of conditions) {
    if (!indirect) {
      visit(condition.left.operand);
      if (condition.left.scale) visit(condition.left.scale.by);
      if (condition.compare) {
        visit(condition.compare.right.operand);
        if (condition.compare.right.scale) visit(condition.compare.right.scale.by);
      }
    }
    indirect = condition.flag === "AddAddress";
  }
  return into;
}

/** True when any condition here reads through a pointer. */
export function hasIndirection(conditions: Condition[]): boolean {
  return conditions.some((condition) => condition.flag === "AddAddress");
}
