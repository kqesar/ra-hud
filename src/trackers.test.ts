import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Peek } from "./rcheevos.ts";
import {
  type PatchAchievement,
  compileTrackers,
  readTrackers,
  trackerAddresses,
} from "./trackers.ts";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

/**
 * Synthetic achievement logic (see `fixtures/README.md`) covering the shapes
 * that decide whether a tracker is trustworthy: a `MeasuredIf` gate, an
 * `AddSource` chain of bit reads, a hit target that must be refused, an alt
 * group whose separator collides with the `0xS` prefix, and an achievement
 * pointing outside the snapshot.
 */
const achievements = JSON.parse(
  readFileSync(join(fixtures, "synthetic-achievements.json"), "utf8"),
) as PatchAchievement[];

const memory = JSON.parse(readFileSync(join(fixtures, "synthetic-memory.json"), "utf8")) as {
  spans: { base: number; data: string }[];
};
const snapshot = Buffer.from(memory.spans[0]!.data, "hex");
const base = memory.spans[0]!.base;

const peek: Peek = (address, width) => {
  if (address < base || address + width > base + snapshot.length) {
    throw new Error(`0x${address.toString(16)} not in fixture`);
  }
  let value = 0;
  for (let i = 0; i < width; i += 1) value |= snapshot[address - base + i]! << (8 * i);
  return value >>> 0;
};

const byTitle = (title: string) =>
  achievements.find((achievement) => achievement.Title === title)!;

test("compiles the measured achievements and refuses the hit-counting one", () => {
  const titles = compileTrackers(achievements).map((tracker) => tracker.title).sort();

  assert.deepEqual(titles, [
    "Deep Vault",
    "Empty Cellar",
    "Library Plunderer",
    "Sealed Door",
    "Sigil Collector",
    "Vault Plunderer",
  ]);
  assert.ok(
    !titles.includes("Coin Rush"),
    "counts pickups frame by frame; a poll cannot measure it honestly",
  );
});

test("an unofficial achievement is skipped, as RetroArch skips it too", () => {
  assert.deepEqual(compileTrackers([byTitle("Demoted Curiosity")]), []);
});

test("RA's injected client-integrity achievement never becomes a tracker", () => {
  const warning = byTitle("Warning: Unknown Emulator");
  assert.ok(warning.ID >= 100_000_000);
  assert.deepEqual(compileTrackers([warning]), []);
});

/**
 * The user-visible promise: the counter in the bar equals what the achievement
 * actually measures. This RAM has three of four vault chests opened, eight of
 * twenty-four sigils, and one half of the seal fitted.
 */
test("reads the live counters from the snapshot", () => {
  const compiled = compileTrackers(achievements);
  const byId = new Map(compiled.map((tracker) => [tracker.id, tracker]));

  const readings = readTrackers(compiled, peek).map((reading) => ({
    title: byId.get(reading.id)!.title,
    progress: `${reading.current}/${reading.target}`,
  }));

  assert.deepEqual(readings.sort((a, b) => a.title.localeCompare(b.title)), [
    { title: "Empty Cellar", progress: "0/6" },
    { title: "Sealed Door", progress: "1/2" },
    { title: "Sigil Collector", progress: "8/24" },
    { title: "Vault Plunderer", progress: "3/4" },
  ]);
});

/**
 * The bug this pins: a counter at zero was being suppressed, so walking into a
 * dungeon showed nothing at all until the first chest was opened -- the single
 * moment the tracker is most useful. Hiding other rooms' counters is the gate's
 * job, not the value's.
 */
test("a gated counter still at zero is shown, not hidden", () => {
  const compiled = compileTrackers([byTitle("Empty Cellar")]);
  assert.deepEqual(readTrackers(compiled, peek), [{ id: 9008, current: 0, target: 6 }]);
});

test("an alt group is split without cutting a 0xS operand in half", () => {
  // "Sealed Door" ends `M:0xQ0221=2S0xH0101=9`. Split naively on "S" and the
  // AddSource operand `0xS0220` is destroyed along with the measurement.
  const compiled = compileTrackers([byTitle("Sealed Door")]);
  assert.deepEqual(readTrackers(compiled, peek), [{ id: 9005, current: 1, target: 2 }]);
});

test("a tracker gated to another area stays off screen", () => {
  const compiled = compileTrackers([byTitle("Library Plunderer")]);
  assert.equal(compiled.length, 1, "it compiles fine; it is simply not active here");
  assert.deepEqual(readTrackers(compiled, peek), []);
});

test("an unreadable address drops one tracker, not the whole set", () => {
  const compiled = compileTrackers(achievements);
  // "Deep Vault" reads 0x9000, which the snapshot does not cover.
  assert.ok(compiled.some((tracker) => tracker.title === "Deep Vault"));
  const read = readTrackers(compiled, peek);
  assert.ok(!read.some((reading) => reading.id === 9006));
  assert.equal(read.length, 4, "the others still report");
});

test("declares every address it needs, with the right width", () => {
  const addresses = trackerAddresses(compileTrackers([byTitle("Vault Plunderer")]));
  assert.equal(addresses.get(0x0101), 1); // the area gate
  assert.equal(addresses.get(0x0200), 1); // a bit read is one byte wide
  assert.equal(addresses.get(0x0100), 1); // the MeasuredIf guard
});

test("an OrNext gate opens when either branch holds", () => {
  // A Link to the Past gates its Light World chest counter on
  // `O:MapID=0_MapID=255` -- overworld *or* indoors. Judging the two branches
  // separately, as this used to, leaves the gate permanently false because
  // exactly one of them is ever true: the counter never appeared once, while the
  // Dark World one -- whose gate happens to be two plain conditions -- worked.
  const gated = compileTrackers([
    {
      ID: 1,
      Title: "Lightened the Load",
      Description: "",
      MemAddr: "O:0xH0400=0_0xH0400=255_A:0xH0500_M:0xH0501=4",
    },
  ]);

  const peek = (address: number): number =>
    ({ 0x400: 0, 0x500: 1, 0x501: 2 })[address] ?? 0;

  const [reading] = readTrackers(gated, peek as Peek);
  assert.deepEqual(reading, { id: 1, current: 3, target: 4 });
});

test("an OrNext gate stays shut when no branch holds", () => {
  const gated = compileTrackers([
    {
      ID: 1,
      Title: "Lightened the Load",
      Description: "",
      MemAddr: "O:0xH0400=0_0xH0400=255_A:0xH0500_M:0xH0501=4",
    },
  ]);

  // Somewhere else entirely: neither 0 nor 255.
  const peek = (address: number): number =>
    ({ 0x400: 12, 0x500: 1, 0x501: 2 })[address] ?? 0;

  assert.deepEqual(readTrackers(gated, peek as Peek), []);
});

test("a gate closing an AddSource chain sees the accumulated value", () => {
  // `A:x_A:y_0>2` asks whether x+y exceeds two, not whether the literal zero
  // does -- which is always false and would shut the gate forever.
  const compiled = compileTrackers([
    { ID: 1, Title: "Sum gate", Description: "", MemAddr: "A:0xH0500_0xH0501>2_M:0xH0502=4" },
  ]);
  const peek = (address: number): number =>
    ({ 0x500: 2, 0x501: 2, 0x502: 3 })[address] ?? 0;

  const [reading] = readTrackers(compiled, peek as Peek);
  assert.deepEqual(reading, { id: 1, current: 3, target: 4 });
});

// ---------------------------------------------------------------------------
// A Measured condition living in an alt group
// ---------------------------------------------------------------------------

/** A peek with a real previous snapshot, so `delta` means something. */
function ram(current: Record<number, number>, previous: Record<number, number> = current) {
  return ((address, _bytes, timing) => {
    const source = timing === "current" ? current : previous;
    const byte = source[address];
    if (byte === undefined) throw new Error(`0x${address.toString(16)} unmapped`);
    return byte;
  }) as Peek;
}

test("a measurement in an alt group is found, not ignored", () => {
  // `compileTrackers` used to read the core group only, so an achievement whose
  // `M:` lives in an alt never produced a counter at all -- 2 of ALttP's 18.
  const compiled = compileTrackers([
    {
      ID: 1,
      Title: "Treasure Hoard",
      Description: "",
      MemAddr: "0xH0400=1S0xH0401=2_A:0xH0500_M:0xH0501=4",
    },
  ]);

  assert.equal(compiled.length, 1);
  const [reading] = readTrackers(compiled, ram({ 0x400: 1, 0x401: 2, 0x500: 1, 0x501: 2 }));
  assert.deepEqual(reading, { id: 1, current: 3, target: 4 });
});

test("the core group still gates an alt-group measurement", () => {
  // The alt carries the measurement; the core carries "is a game even running".
  // Dropping the core would put the counter on screen at the title screen.
  const compiled = compileTrackers([
    {
      ID: 1,
      Title: "Treasure Hoard",
      Description: "",
      MemAddr: "0xH0400=1S0xH0401=2_A:0xH0500_M:0xH0501=4",
    },
  ]);

  assert.deepEqual(readTrackers(compiled, ram({ 0x400: 0, 0x401: 2, 0x500: 1, 0x501: 2 })), []);
});

test("of two mutually exclusive alt measurements, the open one is used", () => {
  // A set writes the same sum twice, gated on two states it cannot be in at
  // once. Taking the first alt unconditionally would hide the counter half the
  // time; taking the first *open* one is what "any alt group satisfying is
  // enough" means for a measurement.
  const memAddr = "0xH0400=1S0xH0401=0_A:0xH0500_M:0xH0502=4S0xH0401=1_A:0xH0501_M:0xH0502=4";
  const compiled = compileTrackers([
    { ID: 1, Title: "Two routes", Description: "", MemAddr: memAddr },
  ]);
  assert.equal(compiled[0]?.groups.length, 2);

  const base = { 0x400: 1, 0x500: 1, 0x501: 3, 0x502: 0 };
  assert.deepEqual(readTrackers(compiled, ram({ ...base, 0x401: 0 }))[0],
    { id: 1, current: 1, target: 4 });
  assert.deepEqual(readTrackers(compiled, ram({ ...base, 0x401: 1 }))[0],
    { id: 1, current: 3, target: 4 });
});

test("a delta comparison before the measurement is trigger mechanics, not a gate", () => {
  // ALttP's "obtain all key items" gates its alt on `d(total) > 51` and
  // `d(total) < 56` -- that is how the achievement fires exactly once, at the
  // transition to 56. Honouring it as a display gate would show the counter only
  // in the last four steps of a fifty-six step goal.
  const compiled = compileTrackers([
    {
      ID: 1,
      Title: "Treasure Hoard",
      Description: "",
      MemAddr: "0xH0400=1SA:d0xH0500_0>2_A:0xH0500_M:0xH0501=4",
    },
  ]);

  // Previously 0, so the `d(...) > 2` edge test is false -- and irrelevant.
  const peek = ram({ 0x400: 1, 0x500: 1, 0x501: 2 }, { 0x400: 1, 0x500: 0, 0x501: 0 });
  assert.deepEqual(readTrackers(compiled, peek)[0], { id: 1, current: 3, target: 4 });
});

test("a stateful alt measurement is still refused", () => {
  // "Masonry Maneuver" measures an AddHits chain over flying tiles. A hit count
  // sampled four times a second is not a fact, and this module only publishes
  // facts -- the same rule that already applied to core groups.
  const compiled = compileTrackers([
    {
      ID: 1,
      Title: "Masonry Maneuver",
      Description: "",
      MemAddr: "0xH0400=1S0xH0401=2_C:0xH0500=1_M:0xH0501=4",
    },
  ]);
  assert.deepEqual(compiled, []);
});

// ---------------------------------------------------------------------------
// Telling a room counter from a whole-run one
// ---------------------------------------------------------------------------

/** Three dungeons keyed off one byte, plus two counters that ignore it. */
const ROOMED = [
  { ID: 1, Title: "Chests A", Description: "", MemAddr: "0xH0400=10_A:0xH0500_M:0xH0501=4" },
  { ID: 2, Title: "Chests B", Description: "", MemAddr: "0xH0400=12_A:0xH0500_M:0xH0502=4" },
  { ID: 3, Title: "Chests C", Description: "", MemAddr: "0xH0400=14_A:0xH0500_M:0xH0503=4" },
  { ID: 4, Title: "All items", Description: "", MemAddr: "0xH0401=1_M:0xH0504=56" },
];

test("the byte many trackers gate on with different values is the place selector", () => {
  // No per-game configuration, and there must not be any: the HUD sees hundreds
  // of sets and RA publishes no schema for what an address means. The shape of
  // the set gives it away instead.
  const compiled = compileTrackers(ROOMED);
  const bound = Object.fromEntries(compiled.map((t) => [t.title, t.locationBound]));

  assert.deepEqual(bound, {
    "Chests A": true,
    "Chests B": true,
    "Chests C": true,
    "All items": false,
  });
});

test("an address only one tracker gates on is not a place", () => {
  // The trap this threshold exists for: a whole-run counter often carries a gate
  // of its own ("a game is actually running", written as a two- or three-way
  // OrNext), and taking that for a room selector would mark it location-bound —
  // the exact opposite of the truth.
  const compiled = compileTrackers([
    ...ROOMED,
    { ID: 5, Title: "Loner", Description: "", MemAddr: "0xH0700=1_M:0xH0505=9" },
  ]);
  assert.equal(compiled.find((t) => t.title === "Loner")?.locationBound, false);
});

test("a set too small to reveal a selector leaves every counter global", () => {
  // Degrades to the ordering that existed before this: closest to done first.
  const compiled = compileTrackers(ROOMED.slice(0, 2));
  assert.deepEqual(compiled.map((t) => t.locationBound), [false, false]);
});

test("an inequality gate is not evidence of a place", () => {
  // `!=` is how sets write "not on the file-select screen" -- shared by every
  // achievement, and saying nothing about where you are.
  const compiled = compileTrackers([
    { ID: 1, Title: "A", Description: "", MemAddr: "0xH0400!=85_M:0xH0501=4" },
    { ID: 2, Title: "B", Description: "", MemAddr: "0xH0400!=85_M:0xH0502=4" },
    { ID: 3, Title: "C", Description: "", MemAddr: "0xH0400!=85_M:0xH0503=4" },
  ]);
  assert.deepEqual(compiled.map((t) => t.locationBound), [false, false, false]);
});
