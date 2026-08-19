import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Peek,
  UnsupportedExpression,
  collectAddresses,
  evaluateConditions,
  evaluateValue,
  isStateless,
  measureTrigger,
  parseCondition,
  parseConditionGroup,
  parseOperand,
  parseTerm,
  splitAltGroups,
} from "./rcheevos.ts";

/** A peek over a fixed little-endian byte map; anything unmapped throws. */
function peekOf(bytes: Record<number, number>, previous: Record<number, number> = {}): Peek {
  return (address, width, timing) => {
    const source = timing === "current" ? bytes : previous;
    let value = 0;
    for (let i = 0; i < width; i += 1) {
      const byte = source[address + i];
      if (byte === undefined) throw new Error(`0x${(address + i).toString(16)} unmapped`);
      value |= byte << (8 * i);
    }
    return value >>> 0;
  };
}

test("reads each memory size prefix the way rcheevos does", () => {
  const peek = peekOf({ 0x10: 0xcd, 0x11: 0xab, 0x12: 0x00, 0x13: 0x00 });

  assert.equal(evaluateValue(parseConditionGroup("0xH0010"), peek), 0xcd);
  assert.equal(evaluateValue(parseConditionGroup("0x 0010"), peek), 0xabcd);
  assert.equal(evaluateValue(parseConditionGroup("0x0010"), peek), 0xabcd);
  assert.equal(evaluateValue(parseConditionGroup("0xX0010"), peek), 0x0000abcd);
  // 0xL/0xU are the low and high nibbles of one byte.
  assert.equal(evaluateValue(parseConditionGroup("0xL0010"), peek), 0xd);
  assert.equal(evaluateValue(parseConditionGroup("0xU0010"), peek), 0xc);
});

test("bit and bitcount prefixes", () => {
  // 0xcd = 1100 1101
  const peek = peekOf({ 0x10: 0xcd });
  assert.equal(evaluateValue(parseConditionGroup("0xM0010"), peek), 1); // bit 0
  assert.equal(evaluateValue(parseConditionGroup("0xN0010"), peek), 0); // bit 1
  assert.equal(evaluateValue(parseConditionGroup("0xQ0010"), peek), 0); // bit 4
  assert.equal(evaluateValue(parseConditionGroup("0xT0010"), peek), 1); // bit 7
  assert.equal(evaluateValue(parseConditionGroup("0xK0010"), peek), 5); // popcount
});

test("delta reads the previous snapshot, not the current one", () => {
  const peek = peekOf({ 0x10: 7 }, { 0x10: 3 });
  assert.equal(evaluateValue(parseConditionGroup("0xH0010"), peek), 7);
  assert.equal(evaluateValue(parseConditionGroup("d0xH0010"), peek), 3);
  assert.ok(evaluateConditions(parseConditionGroup("0xH0010>d0xH0010"), peek));
});

/**
 * The regression that silently gutted the first working evaluator: `*0.125`
 * ends in a dot-digits sequence and was mistaken for a hit target, which drops
 * the whole line. Real scripts lean on that scaling constantly -- it is how a
 * health value in quarter-hearts becomes a heart count -- so the mistake took
 * out most of the display lines at once.
 */
test("a scaling factor is not a hit target", () => {
  const peek = peekOf({ 0x204: 64 });
  assert.equal(evaluateValue(parseConditionGroup("0xH0204*0.125"), peek), 8);
});

/**
 * Hit targets and the frame-state flags parse -- the challenge indicator in
 * `src/trigger.ts` needs them -- but they make the group *stateful*, and every
 * consumer that publishes a number or picks a rich-presence line from a single
 * snapshot refuses on exactly that basis.
 */
test("a hit target is parsed, and marks the group stateful", () => {
  const [condition] = parseConditionGroup("0xH0b2f=0.1.");
  assert.equal(condition?.hitTarget, 1);
  assert.equal(condition?.compare?.op, "=");
  assert.equal(isStateless(parseConditionGroup("0xH0b2f=0.1.")), false);
  assert.equal(isStateless(parseConditionGroup("M:0x 0362>d0x 0362.100.")), false);
});

test("frame-state flags parse, and are not stateless", () => {
  for (const flagged of ["P:0xH0010=1", "R:0xH0010=1", "Z:0xH0010=1", "C:0xH0010=1", "T:0xH0010=1"]) {
    assert.doesNotThrow(() => parseCondition(flagged));
    assert.equal(isStateless(parseConditionGroup(flagged)), false, flagged);
  }
});

test("an ordinary comparison is stateless", () => {
  assert.equal(isStateless(parseConditionGroup("A:0xH0010_0xH0011=3")), true);
  assert.equal(isStateless(parseConditionGroup("Q:0xH0010=1_M:0xH0011=5")), true);
});

test("constructs with no model at all are still refused outright", () => {
  assert.throws(() => parseCondition("I:0xH0010=1"), UnsupportedExpression); // AddAddress
  assert.throws(() => parseCondition("K:0xH0010=1"), UnsupportedExpression); // Remember
  assert.throws(() => parseOperand("0xY0010"), UnsupportedExpression);
  assert.throws(() => parseOperand("fF1234"), UnsupportedExpression);
});

test("division by zero yields zero, as rcheevos defines it", () => {
  // The idiomatic "1 if the slot is occupied, else 0", used to count inventory.
  const peek = peekOf({ 0x205: 2, 0x206: 0 });
  assert.equal(evaluateValue(parseConditionGroup("0xH0205/0xH0205"), peek), 1);
  assert.equal(evaluateValue(parseConditionGroup("0xH0206/0xH0206"), peek), 0);
});

test("AddSource accumulates into the condition that closes the chain", () => {
  const peek = peekOf({ 0x10: 2, 0x11: 3, 0x12: 4 });
  assert.equal(evaluateValue(parseConditionGroup("A:0xH0010_A:0xH0011_0xH0012"), peek), 9);
  assert.ok(evaluateConditions(parseConditionGroup("A:0xH0010_A:0xH0011_0xH0012=9"), peek));
  assert.ok(!evaluateConditions(parseConditionGroup("A:0xH0010_0xH0012=4"), peek));
});

test("SubSource subtracts", () => {
  const peek = peekOf({ 0x10: 10, 0x11: 4 });
  assert.equal(evaluateValue(parseConditionGroup("A:0xH0010_B:0xH0011_0"), peek), 6);
});

test("OrNext chains into the next condition, AndNext likewise", () => {
  const peek = peekOf({ 0x10: 5 });
  // Neither alternative holds on its own value, but the group is an OR chain.
  assert.ok(evaluateConditions(parseConditionGroup("O:0xH0010=1_0xH0010=5"), peek));
  assert.ok(!evaluateConditions(parseConditionGroup("O:0xH0010=1_0xH0010=2"), peek));
  assert.ok(!evaluateConditions(parseConditionGroup("N:0xH0010=1_0xH0010=5"), peek));
  assert.ok(evaluateConditions(parseConditionGroup("N:0xH0010=5_0xH0010=5"), peek));
});

/**
 * Alt groups are joined with a bare `S`, but `0xS` is the bit-6 prefix, so a
 * naive split corrupts the operand and silently destroys the measurement.
 */
test("alt-group splitting does not cut a 0xS operand in half", () => {
  assert.deepEqual(splitAltGroups("0xH0010=1S0xH0011=2"), ["0xH0010=1", "0xH0011=2"]);
  assert.deepEqual(splitAltGroups("A:0xS0022_0xH0010=1"), ["A:0xS0022_0xH0010=1"]);
});

/**
 * The shape every chest-counter achievement takes: a MeasuredIf guard, a plain
 * "you are in this room" condition, an AddSource chain of bit reads, and a
 * Measured with the target. Everything after the Measured is trigger tail.
 */
test("measures a chest counter and gates it on the room", () => {
  const memAddr =
    "Q:0xH0100!=85_0xH0101=3_A:0xQ0200_A:0xR0200_A:0xQ0201_M:0xQ0202=4" +
    "_A:d0xQ0200_A:d0xR0200_A:d0xQ0201_d0xQ0202=3";
  const conditions = parseConditionGroup(memAddr);

  const inTheVault = peekOf({
    0x100: 0, 0x101: 3,
    0x200: 0b0011_0000, // bits 4 and 5 set: two chests
    0x201: 0b0001_0000, // bit 4 set: a third
    0x202: 0,
  });
  assert.deepEqual(measureTrigger(conditions, inTheVault), {
    current: 3,
    target: 4,
    gated: true,
  });

  // Same RAM, different room: the counter must not be shown.
  const elsewhere = peekOf({
    0x100: 0, 0x101: 7,
    0x200: 0b0011_0000, 0x201: 0b0001_0000, 0x202: 0,
  });
  assert.equal(measureTrigger(conditions, elsewhere)?.gated, false);
});

test("a trigger with no Measured condition measures nothing", () => {
  const peek = peekOf({ 0x10: 1 });
  assert.equal(measureTrigger(parseConditionGroup("0xH0010=1"), peek), null);
});

test("an unmapped address throws rather than reading zero", () => {
  const peek = peekOf({ 0x10: 1 });
  assert.throws(() => evaluateValue(parseConditionGroup("0xH9999"), peek));
});

test("collectAddresses reports every address and its width", () => {
  const found = collectAddresses(parseConditionGroup("A:0xH0010_0x 0020=0xH0030"));
  assert.deepEqual([...found.entries()].sort((a, b) => a[0] - b[0]), [
    [0x10, 1],
    [0x20, 2],
    [0x30, 1],
  ]);
});

test("parseTerm splits on the operator, never on the 0x prefix", () => {
  const term = parseTerm("0xH0204*0.125");
  assert.equal(term.operand.kind, "memory");
  assert.equal(term.scale?.op, "*");
  assert.deepEqual(term.scale?.by, { kind: "constant", value: 0.125 });
});
