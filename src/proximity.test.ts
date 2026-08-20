import assert from "node:assert/strict";
import { test } from "node:test";
import type { Peek } from "./rcheevos.ts";
import { compileProximity, proximityAddresses, readProximity } from "./proximity.ts";
import type { PatchAchievement } from "./trackers.ts";

/**
 * A peek over a mutable byte map, mirroring `src/trigger.test.ts`.
 *
 * Synthetic rather than captured, deliberately: a real set's trigger is a
 * hundred conditions of undocumented addresses, which tests nothing legibly. The
 * shapes below are the ones the radar has to get right.
 */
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
    set(changes: Record<number, number>) {
      previous = { ...current };
      Object.assign(current, changes);
    },
  };
}

function achievement(id: number, memAddr: string, title = `Achievement ${id}`): PatchAchievement {
  return { ID: id, Title: title, Description: "", MemAddr: memAddr, Flags: 3 };
}

/** Straightforward: in the right room, one flag still to set. */
const ONE_AWAY = "0xH0100=7_0xH0200=1";
/** Two flags still to set, from the same room. */
const TWO_AWAY = "0xH0100=7_0xH0200=1_0xH0201=1";

const EAGER = { maxUnmet: 1, minActivePolls: 1 };

test("reports a trigger that is one condition short", () => {
  const memory = ram({ 0x100: 7, 0x200: 0, 0x201: 0 });
  const entries = compileProximity([achievement(1, ONE_AWAY)]);

  const { nearby } = readProximity(entries, memory.peek, EAGER);
  assert.equal(nearby.length, 1);
  assert.equal(nearby[0]?.id, 1);
  assert.equal(nearby[0]?.unmet, 1);
  assert.equal(nearby[0]?.total, 2);
  // The parsed condition travels, not its text: `src/code-notes.ts` needs the
  // operands to turn it into the set author's own words.
  assert.deepEqual(nearby[0]?.conditions.map((c) => c.source), ["0xH0200=1"]);
});

test("two conditions short is past the dial and stays off the panel", () => {
  const memory = ram({ 0x100: 7, 0x200: 0, 0x201: 0 });
  const entries = compileProximity([achievement(1, TWO_AWAY)]);
  assert.deepEqual(readProximity(entries, memory.peek, EAGER).nearby, []);
});

test("raising the dial admits it", () => {
  const memory = ram({ 0x100: 7, 0x200: 0, 0x201: 0 });
  const entries = compileProximity([achievement(1, TWO_AWAY)]);

  const { nearby } = readProximity(entries, memory.peek, { ...EAGER, maxUnmet: 2 });
  assert.equal(nearby[0]?.unmet, 2);
});

test("a satisfied trigger is not something to be close to", () => {
  const memory = ram({ 0x100: 7, 0x200: 1, 0x201: 0 });
  const entries = compileProximity([achievement(1, ONE_AWAY)]);
  assert.deepEqual(readProximity(entries, memory.peek, EAGER).nearby, []);
});

test("a primed trigger is reported as primed and never also as nearby", () => {
  // Compiling every achievement means the radar's pass has to feed the challenge
  // indicators too -- evaluating the same trigger twice would double its hit
  // counters. It must not put the same achievement in two blocks of the panel.
  const memory = ram({ 0x100: 7, 0x200: 20, 0x300: 5 });
  const entries = compileProximity([
    achievement(1, "0xH0100=7_R:0xH0200<d0xH0200_T:0xH0300=0"),
  ]);

  const pass = readProximity(entries, memory.peek, EAGER);
  assert.deepEqual(pass.primed, [1]);
  assert.deepEqual(pass.nearby, []);
});

test("a trigger with no Trigger condition still reaches the radar", () => {
  // This is the whole point: `compileChallenges` drops these, which is most of
  // a set.
  const entries = compileProximity([achievement(1, ONE_AWAY)]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.trigger.hasTrigger, false);
});

test("a paused trigger is gated out and its engagement streak restarts", () => {
  // PauseIf is how sets say "not in this dungeon". Being unpaused for a run of
  // polls is exactly the evidence that you are standing inside the gate.
  const gated = "P:0xH0300=1_0xH0100=7_0xH0200=1";
  const memory = ram({ 0x100: 7, 0x200: 0, 0x300: 1 });
  const entries = compileProximity([achievement(1, gated)]);
  const options = { maxUnmet: 1, minActivePolls: 2 };

  assert.deepEqual(readProximity(entries, memory.peek, options).nearby, []);
  assert.deepEqual(readProximity(entries, memory.peek, options).nearby, []);

  memory.set({ 0x300: 0 }); // walked into the room
  assert.deepEqual(readProximity(entries, memory.peek, options).nearby, [], "first poll");
  assert.equal(readProximity(entries, memory.peek, options).nearby.length, 1, "second");

  memory.set({ 0x300: 1 }); // walked back out
  assert.deepEqual(readProximity(entries, memory.peek, options).nearby, []);
  // The streak restarted, so one poll back inside is not enough again.
  memory.set({ 0x300: 0 });
  assert.deepEqual(readProximity(entries, memory.peek, options).nearby, []);
});

test("a hit counter that has advanced is evidence on its own", () => {
  // The other half of the engagement test: a counter that moved proves this
  // session interacted with the trigger, whatever the streak says.
  const latched = "0xH0100=7.1._0xH0200=1";
  const memory = ram({ 0x100: 7, 0x200: 0 });
  const entries = compileProximity([achievement(1, latched)]);

  const { nearby } = readProximity(entries, memory.peek, {
    maxUnmet: 1,
    minActivePolls: 999,
  });
  assert.equal(nearby.length, 1);
});

test("an unreadable address drops that achievement and keeps the rest", () => {
  const memory = ram({ 0x100: 7, 0x200: 0 });
  const entries = compileProximity([
    achievement(1, ONE_AWAY),
    achievement(2, "0xH9000=1_0xH9001=1"),
  ]);

  const { nearby } = readProximity(entries, memory.peek, EAGER);
  assert.deepEqual(nearby.map((entry) => entry.id), [1]);
});

test("the shortest trigger wins a tie, being the sharper claim", () => {
  const memory = ram({ 0x100: 7, 0x200: 0, 0x201: 7, 0x202: 7, 0x203: 7 });
  const entries = compileProximity([
    achievement(1, "0xH0100=7_0xH0201=7_0xH0202=7_0xH0203=7_0xH0200=1"),
    achievement(2, ONE_AWAY),
  ]);

  const { nearby } = readProximity(entries, memory.peek, EAGER);
  assert.deepEqual(nearby.map((entry) => entry.id), [2, 1]);
});

test("RA's own anti-cheat entries never reach the radar", () => {
  const entries = compileProximity([
    achievement(100_000_001, ONE_AWAY, "Warning: Unknown Emulator"),
    { ...achievement(2, ONE_AWAY), Flags: 5 },
    achievement(3, ONE_AWAY),
  ]);
  assert.deepEqual(entries.map((entry) => entry.id), [3]);
});

test("declares every address the compiled triggers read", () => {
  const entries = compileProximity([achievement(1, TWO_AWAY)]);
  const addresses = proximityAddresses(entries);
  assert.deepEqual([...addresses.keys()].sort((a, b) => a - b), [0x100, 0x200, 0x201]);
});
