import assert from "node:assert/strict";
import { test } from "node:test";
import { compileHere, hereAddresses, placeName, placesOf, readHere } from "./here.ts";
import { parseRichPresence } from "./richpresence.ts";
import type { PatchAchievement } from "./trackers.ts";
import type { Peek } from "./rcheevos.ts";

/**
 * A miniature set shaped like a real one: a `Room` byte at 0x000100 that most
 * achievements gate on, each against its own value.
 */
function achievement(
  id: number,
  title: string,
  memAddr: string,
  overrides: Partial<PatchAchievement> = {},
): PatchAchievement {
  return {
    ID: id,
    Title: title,
    Description: `${title} description`,
    MemAddr: memAddr,
    BadgeName: "1234",
    Flags: 3,
    Type: null,
    ...overrides,
  };
}

/** Room 1: three achievements. Room 2: two. Plus one global counter. */
const SET: PatchAchievement[] = [
  achievement(1, "Chest hunter", "0xH000100=1_0xH000200=5"),
  achievement(2, "Room one boss", "0xH000100=1_0xH000201=1", { Type: "progression" }),
  achievement(3, "Room one secret", "0xH000100=1_0xH000202=1", { Type: "missable" }),
  achievement(4, "Room two chests", "0xH000100=2_0xH000203=9"),
  achievement(5, "Room two boss", "0xH000100=2_0xH000204=1"),
  achievement(6, "Room three visit", "0xH000100=3_0xH000205=1"),
  achievement(7, "Collect everything", "0xH000300=99"),
];

function peekAt(values: Record<number, number>): Peek {
  return (address) => values[address] ?? 0;
}

test("the place selector is found from the set's own shape", () => {
  const set = compileHere(SET);

  assert.ok(set, "a set where six achievements gate on one byte has a place selector");
  assert.equal(set.address, 0x000100);
  assert.equal(set.values, 3);
  // The global counter gates on nothing that looks like a place.
  assert.deepEqual(
    set.entries.map((entry) => entry.id).sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6],
  );
});

test("standing in a room lists that room's achievements and nothing else", () => {
  const set = compileHere(SET);
  const reading = readHere(set, peekAt({ 0x000100: 1 }));

  assert.deepEqual(reading?.ids, [1, 2, 3]);
  assert.equal(reading?.place, 1);
});

test("a place with nothing left to do produces no block at all", () => {
  const set = compileHere(SET);
  // Room 9 exists in no trigger. Saying "nothing here" is a claim the module
  // cannot support -- it only knows what the set gates on -- so it says nothing.
  assert.equal(readHere(set, peekAt({ 0x000100: 9 })), null);
});

/**
 * The refusal that keeps this honest. A set too small, or one that tracks
 * position some other way, has no answer to give and must not invent one.
 */
test("a set with no place selector yields nothing rather than a guess", () => {
  const flat: PatchAchievement[] = [
    achievement(1, "One", "0xH000200=1"),
    achievement(2, "Two", "0xH000201=1"),
    achievement(3, "Three", "0xH000202=1"),
  ];
  assert.equal(compileHere(flat), null);
});

test("an achievement gating on half the map is not treated as belonging there", () => {
  // "Anywhere but the overworld" uses the byte as a filter, not as an address.
  const withCatchAll = [
    ...SET,
    achievement(8, "Anywhere indoors", "0xH000100=1_0xH000100=2_0xH000100=3_0xH000400=1"),
  ];
  const set = compileHere(withCatchAll);
  assert.ok(set);
  assert.equal(
    set.entries.some((entry) => entry.id === 8),
    false,
    "an achievement claiming most of the map is using the byte for something else",
  );
});

test("an unparseable achievement is skipped, not fatal", () => {
  const withJunk = [...SET, achievement(9, "Broken", "this is not a trigger")];
  const set = compileHere(withJunk);
  assert.ok(set);
  assert.equal(set.entries.some((entry) => entry.id === 9), false);
});

test("RA's injected client-integrity achievements never appear", () => {
  const withLocal = [...SET, achievement(111_000_001, "Unknown Emulator", "0xH000100=1")];
  const set = compileHere(withLocal);
  assert.ok(set);
  assert.equal(set.entries.some((entry) => entry.id >= 100_000_000), false);
});

test("an unreadable address publishes nothing rather than a wrong room", () => {
  const set = compileHere(SET);
  const angry: Peek = () => {
    throw new Error("address not mapped by the core");
  };
  assert.equal(readHere(set, angry), null);
});

test("the address is declared for the span planner", () => {
  const set = compileHere(SET);
  const addresses = new Map<number, number>();
  hereAddresses(set, addresses);
  assert.equal(addresses.get(0x000100), 1);
});

/**
 * The place name comes from the set author, via the rich presence lookup keyed
 * on the same address. Nothing else in the payload is worth naming a room with.
 */
const NAMED_ROOMS = parseRichPresence(
  [
    "Lookup:Room",
    "1=In the Crystal Vault",
    "2=In the Sunken Library",
    "*=Wandering",
    "",
    "Display:",
    "@Room(0xH000100)",
  ].join("\n"),
);

test("the place is named from the rich presence lookup on the same address", () => {
  assert.deepEqual(placeName(NAMED_ROOMS, 0x000100, 1), {
    named: true,
    name: "In the Crystal Vault",
  });
  assert.deepEqual(placeName(NAMED_ROOMS, 0x000100, 2), {
    named: true,
    name: "In the Sunken Library",
  });
  // A lookup on another address says nothing about this one.
  assert.deepEqual(placeName(NAMED_ROOMS, 0x000999, 1), { named: false, hasTable: false });
  assert.deepEqual(placeName(null, 0x000100, 1), { named: false, hasTable: false });
});

/**
 * Caught on a real session: A Link to the Past's `*=Exploring Hyrule` produced
 * "ICI · EXPLORING HYRULE" three lines under a rich presence reading "Exploring
 * the Dark World" -- the panel contradicting itself about where the player was.
 * And the catch-all value is the one whole-run triggers gate on, so the rows
 * underneath were not local either.
 */
test("a catch-all fallback is reported as unnamed, with its table flagged", () => {
  assert.deepEqual(placeName(NAMED_ROOMS, 0x000100, 7), { named: false, hasTable: true });
});

test("a lookup over an expression rather than a bare read is not used as a name", () => {
  const script = parseRichPresence(
    ["Lookup:Room", "1=Somewhere", "", "Display:", "@Room(0xH000100*2)"].join("\n"),
  );
  // Scaling means the lookup is keyed on something derived, not on the byte
  // itself, so reading it as a name for that byte would be a guess.
  assert.deepEqual(placeName(script, 0x000100, 1), { named: false, hasTable: false });
});

test("each achievement is labelled with the places it belongs to, by name", () => {
  const places = placesOf(compileHere(SET), NAMED_ROOMS);
  assert.deepEqual(places.get(1), ["In the Crystal Vault"]);
  assert.deepEqual(places.get(4), ["In the Sunken Library"]);
  // Room 3 has no entry in the lookup: it falls to the catch-all, which is not
  // a place. Better no label than "Wandering" on an achievement bound to a room.
  assert.equal(places.has(6), false);
  // Bound to no place at all.
  assert.equal(places.has(7), false);
});

test("an achievement allowed in several rooms lists each, in selector order", () => {
  // Two rooms out of five: not "most of the map", which the selector rule
  // would refuse to call a place at all.
  const twoRooms = [
    ...SET,
    achievement(8, "Either room", "0xH000100=2_0xH000206=1S0xH000100=1_0xH000206=1"),
    achievement(9, "Room four", "0xH000100=4_0xH000207=1"),
    achievement(10, "Room five", "0xH000100=5_0xH000208=1"),
  ];
  assert.deepEqual(placesOf(compileHere(twoRooms), NAMED_ROOMS).get(8), [
    "In the Crystal Vault",
    "In the Sunken Library",
  ]);
});

test("a selector the set never names gives no labels at all", () => {
  assert.equal(placesOf(compileHere(SET), null).size, 0);
  assert.equal(placesOf(null, NAMED_ROOMS).size, 0);
});
