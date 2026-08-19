import assert from "node:assert/strict";
import { test } from "node:test";
import type { Peek } from "./rcheevos.ts";
import { TriggerRuntime, compileTrigger, triggerAddresses } from "./trigger.ts";

/** A peek over a mutable byte map, with a separate previous-poll snapshot. */
function ram(bytes: Record<number, number>) {
  let previous = { ...bytes };
  const current = { ...bytes };
  const peek: Peek = (address, width, timing) => {
    const source = timing === "current" ? current : previous;
    let value = 0;
    for (let i = 0; i < width; i += 1) {
      const byte = source[address + i];
      if (byte === undefined) throw new Error(`0x${(address + i).toString(16)} unmapped`);
      value |= byte << (8 * i);
    }
    return value >>> 0;
  };
  return {
    peek,
    /** Advance a poll: what was current becomes the delta baseline. */
    set(changes: Record<number, number>) {
      previous = { ...current };
      Object.assign(current, changes);
    },
  };
}

/**
 * The canonical challenge shape: you are in the boss room (a plain condition),
 * you have not been hit (a ResetIf on health dropping), and the achievement
 * fires when the boss dies (a Trigger condition).
 */
const NO_HIT_BOSS =
  "0xH0100=7_R:0xH0200<d0xH0200_T:0xH0300=0";

test("primes once the fight starts", () => {
  const memory = ram({ 0x100: 7, 0x200: 20, 0x300: 5 });
  const runtime = new TriggerRuntime(compileTrigger(NO_HIT_BOSS));
  assert.equal(runtime.evaluate(memory.peek), "primed");
});

test("is not primed outside the boss room", () => {
  const memory = ram({ 0x100: 3, 0x200: 20, 0x300: 5 });
  const runtime = new TriggerRuntime(compileTrigger(NO_HIT_BOSS));
  assert.equal(runtime.evaluate(memory.peek), "active");
});

/** The half that matters: the badge has to vanish when the attempt is dead. */
test("un-primes the moment you take damage", () => {
  const memory = ram({ 0x100: 7, 0x200: 20, 0x300: 5 });
  const runtime = new TriggerRuntime(compileTrigger(NO_HIT_BOSS));
  assert.equal(runtime.evaluate(memory.peek), "primed");

  memory.set({ 0x200: 16 }); // hit taken: health dropped since the last poll
  assert.equal(runtime.evaluate(memory.peek), "reset");
});

test("fires when the trigger condition finally holds", () => {
  const memory = ram({ 0x100: 7, 0x200: 20, 0x300: 5 });
  const runtime = new TriggerRuntime(compileTrigger(NO_HIT_BOSS));
  runtime.evaluate(memory.peek);

  memory.set({ 0x300: 0 }); // boss dead
  assert.equal(runtime.evaluate(memory.peek), "triggered");
});

test("a trigger with no Trigger condition never primes", () => {
  const memory = ram({ 0x100: 7 });
  const runtime = new TriggerRuntime(compileTrigger("0xH0100=7"));
  assert.equal(runtime.evaluate(memory.peek), "triggered");

  const other = new TriggerRuntime(compileTrigger("0xH0100=9"));
  assert.equal(other.evaluate(memory.peek), "active");
});

/**
 * "Use only the boomerang": an AddHits latch records that a boomerang hit
 * landed, and a ResetIf fires if any other weapon connects. This is the exact
 * shape A Link to the Past uses, and 25 of its 29 challenge achievements are
 * built from targets of 1 like this one.
 */
const BOOMERANG_ONLY =
  "0xH0100=7_C:0xH0400=17_0=1.1._R:0xH0401=1_T:0xH0300=0";

test("a latch has to be seen before the challenge primes", () => {
  const memory = ram({ 0x100: 7, 0x400: 0, 0x401: 0, 0x300: 5 });
  const runtime = new TriggerRuntime(compileTrigger(BOOMERANG_ONLY));

  assert.equal(runtime.evaluate(memory.peek), "active", "no boomerang hit yet");

  memory.set({ 0x400: 17 }); // a boomerang hit registers
  assert.equal(runtime.evaluate(memory.peek), "primed");

  // The latch holds even after the hit indicator clears.
  memory.set({ 0x400: 0 });
  assert.equal(runtime.evaluate(memory.peek), "primed");
});

test("the wrong weapon kills the attempt and clears the latch", () => {
  const memory = ram({ 0x100: 7, 0x400: 17, 0x401: 0, 0x300: 5 });
  const runtime = new TriggerRuntime(compileTrigger(BOOMERANG_ONLY));
  assert.equal(runtime.evaluate(memory.peek), "primed");

  memory.set({ 0x401: 1 }); // a sword hit
  assert.equal(runtime.evaluate(memory.peek), "reset");

  // The latch is gone: being back in a clean state is not enough to re-prime.
  memory.set({ 0x400: 0, 0x401: 0 });
  assert.equal(runtime.evaluate(memory.peek), "active");
});

test("a hit target above one needs that many polls", () => {
  const memory = ram({ 0x100: 1, 0x300: 5 });
  const runtime = new TriggerRuntime(compileTrigger("0xH0100=1.3._T:0xH0300=0"));

  assert.equal(runtime.evaluate(memory.peek), "active");
  assert.equal(runtime.evaluate(memory.peek), "active");
  assert.equal(runtime.evaluate(memory.peek), "primed", "third poll reaches the target");
});

test("PauseIf freezes the trigger without clearing its counters", () => {
  const memory = ram({ 0x100: 1, 0x0500: 0, 0x300: 5 });
  const runtime = new TriggerRuntime(compileTrigger("P:0xH0500=1_0xH0100=1.2._T:0xH0300=0"));

  assert.equal(runtime.evaluate(memory.peek), "active"); // 1 hit
  memory.set({ 0x500: 1 });
  assert.equal(runtime.evaluate(memory.peek), "paused");

  memory.set({ 0x500: 0 });
  assert.equal(runtime.evaluate(memory.peek), "primed", "the first hit survived the pause");
});

test("alt groups: any one of them satisfying is enough", () => {
  const memory = ram({ 0x100: 0, 0x101: 9, 0x300: 5 });
  const runtime = new TriggerRuntime(compileTrigger("T:0xH0300=0S0xH0100=1S0xH0101=9"));
  assert.equal(runtime.evaluate(memory.peek), "primed", "the second alt holds");

  const none = ram({ 0x100: 0, 0x101: 0, 0x300: 5 });
  const other = new TriggerRuntime(compileTrigger("T:0xH0300=0S0xH0100=1S0xH0101=9"));
  assert.equal(other.evaluate(none.peek), "active");
});

test("a reset in an alt group clears the whole trigger", () => {
  const memory = ram({ 0x100: 1, 0x200: 5, 0x300: 5 });
  const runtime = new TriggerRuntime(compileTrigger("T:0xH0300=0S0xH0100=1SR:0xH0200=5"));
  assert.equal(runtime.evaluate(memory.peek), "reset");
});

test("ResetNextIf clears only the counter that follows it", () => {
  const memory = ram({ 0x100: 1, 0x200: 0, 0x300: 5 });
  const runtime = new TriggerRuntime(
    compileTrigger("Z:0xH0200=1_0xH0100=1.2._T:0xH0300=0"),
  );
  assert.equal(runtime.evaluate(memory.peek), "active"); // 1 hit banked

  // The guard fires: the counter is wiped, then the condition is evaluated as
  // usual, so this poll leaves it back at one hit rather than at two.
  memory.set({ 0x200: 1 });
  assert.equal(runtime.evaluate(memory.peek), "active");

  memory.set({ 0x200: 0 });
  assert.equal(runtime.evaluate(memory.peek), "primed", "second hit reaches the target");
});

test("AndNext and OrNext chain into the condition that closes them", () => {
  const memory = ram({ 0x100: 1, 0x101: 2, 0x300: 5 });
  const both = new TriggerRuntime(compileTrigger("N:0xH0100=1_0xH0101=2_T:0xH0300=0"));
  assert.equal(both.evaluate(memory.peek), "primed");

  const broken = new TriggerRuntime(compileTrigger("N:0xH0100=9_0xH0101=2_T:0xH0300=0"));
  assert.equal(broken.evaluate(memory.peek), "active");
});

test("an unreadable address is reported, not silently treated as false", () => {
  const memory = ram({ 0x100: 7 });
  const runtime = new TriggerRuntime(compileTrigger("0xH9999=1_T:0xH0300=0"));
  assert.throws(() => runtime.evaluate(memory.peek));
});

test("every address across core and alts is declared for the planner", () => {
  const addresses = triggerAddresses(compileTrigger("0xH0100=7_T:0x 0300=0S0xH0500=1"));
  assert.deepEqual([...addresses.entries()].sort((a, b) => a[0] - b[0]), [
    [0x100, 1],
    [0x300, 2],
    [0x500, 1],
  ]);
});
