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
