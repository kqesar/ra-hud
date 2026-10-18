/**
 * What is playable *here* — the achievements tied to the place you are standing in.
 *
 * ## The gap this fills
 *
 * The missable radar (`src/missables.ts`) is retrospective by construction: it
 * compares your position on RA's median clock against when most players unlocked
 * a one-shot achievement, so the best it can ever say is "you have probably
 * walked past this". Useful, and too late.
 *
 * The proximity radar (`src/proximity.ts`) is present-tense but narrow: it only
 * speaks when a trigger is a single condition from firing, which is a small and
 * deliberately quiet set of rows.
 *
 * Neither answers the question a player actually has on walking into a room:
 * *what can I do here?* This module does, and it costs nothing extra to ask --
 * the address it reads is already in the poll.
 *
 * ## Finding "here" without knowing the game
 *
 * There is no per-game configuration here and there must not be: the HUD sees
 * hundreds of sets and RA publishes no schema for what an address means. What it
 * does publish is the set itself, and the shape gives the answer away — an
 * address that many triggers gate on with `= <constant>`, each against a
 * *different* constant, is the byte the set uses to distinguish rooms. That is
 * `findPlaceDiscriminators` in `src/trackers.ts`, which already orders the
 * progress trackers the same way.
 *
 * The difference is the population. Tracker ordering judges on the 16 measured
 * achievements of A Link to the Past; this judges on all 109 triggers, which is
 * far more evidence for the same question. Both land on `0x00040c`.
 *
 * ## Naming the place, in the set author's own words
 *
 * A number is not a place. But rich presence scripts already carry the mapping:
 * ALttP declares `Lookup:Location` and uses it as `@Location(0xH00040c)` — the
 * very address the discriminator search finds. So the name comes free, and it
 * comes from the person who wrote the set: "In Turtle Rock", not "map 24".
 *
 * When no lookup is keyed on that address, the block still works and simply has
 * no place name. When no discriminator is found at all -- a set too small, or one
 * that tracks position some other way -- there is no block. Same rule as
 * everywhere else here: say less rather than guess.
 */

import {
  type Condition,
  type MemoryOperand,
  type Peek,
  parseConditionGroup,
  readOperand,
  splitAltGroups,
} from "./rcheevos.ts";
import type { RichPresenceScript } from "./richpresence.ts";
import { findPlaceDiscriminators, gateEqualities, type PatchAchievement } from "./trackers.ts";

/**
 * RA reserves a block of very high ids for the client-integrity achievements it
 * injects into every set. They are not real achievements.
 */
const LOCAL_ACHIEVEMENT_ID_FLOOR = 100_000_000;

/** One achievement, and the places its trigger says it belongs to. */
export type HereEntry = {
  id: number;
  title: string;
  description: string;
  badgeName: string | null;
  type: string | null;
  /** Values of the place discriminator this achievement gates on. */
  places: Set<number>;
};

export type HereSet = {
  /** The address the set uses to say which place you are in. */
  address: number;
  /** How to read it, carried from the gate that revealed it. */
  operand: MemoryOperand;
  /** How many achievements and distinct values backed the choice, for the log. */
  users: number;
  values: number;
  entries: HereEntry[];
};

export type HereReading = {
  /** Raw value of the discriminator this poll. */
  place: number;
  /** Achievement ids whose trigger is gated on this place. */
  ids: number[];
};

/**
 * Compile the set into "which achievement belongs to which place".
 *
 * Returns null when the set gives no usable answer, which is the honest outcome
 * for a set that does not work this way -- there is nothing to degrade to.
 */
export function compileHere(achievements: PatchAchievement[]): HereSet | null {
  const parsed: { id: number; groups: Condition[][]; source: PatchAchievement }[] = [];

  for (const achievement of achievements) {
    if (achievement.ID >= LOCAL_ACHIEVEMENT_ID_FLOOR) continue;
    // Flags 5 = unofficial/demoted: RetroArch does not track these either.
    if (achievement.Flags != null && achievement.Flags !== 3) continue;

    try {
      const groups = splitAltGroups(achievement.MemAddr ?? "").map((group) =>
        parseConditionGroup(group),
      );
      parsed.push({ id: achievement.ID, groups, source: achievement });
    } catch {
      // An unparseable achievement is the normal case, not an error. It simply
      // contributes no evidence and can never be placed.
    }
  }

  const [best] = findPlaceDiscriminators(parsed);
  if (!best) return null;

  const entries: HereEntry[] = [];
  for (const { id, groups, source } of parsed) {
    const places = new Set<number>();
    for (const group of groups) {
      for (const gate of gateEqualities(group)) {
        if (gate.address === best.address) places.add(gate.value);
      }
    }
    if (places.size === 0) continue;
    // An achievement gating on *most* of the map is not telling you where it is
    // played; it is using the byte for something else, like "not in a dungeon".
    if (places.size > best.values / 2) continue;

    entries.push({
      id,
      title: source.Title,
      description: source.Description,
      badgeName: source.BadgeName ?? null,
      type: source.Type ?? null,
      places,
    });
  }

  if (entries.length === 0) return null;
  return {
    address: best.address,
    operand: best.operand,
    users: best.users,
    values: best.values,
    entries,
  };
}

/** Declare the one address this needs. It is normally already in the plan. */
export function hereAddresses(set: HereSet | null, into: Map<number, number>): void {
  if (!set) return;
  const bytes = set.operand.size.kind === "bytes" ? set.operand.size.bytes : 1;
  if ((into.get(set.address) ?? 0) < bytes) into.set(set.address, bytes);
}

/**
 * Which achievements are in play right now.
 *
 * `earned` is filtered out by the caller rather than here: this module is given
 * the set as published and does not know what the player owns.
 */
export function readHere(set: HereSet | null, peek: Peek): HereReading | null {
  if (!set) return null;

  let place: number;
  try {
    place = readOperand(set.operand, peek);
  } catch {
    // The address was not readable this poll -- a lost datagram, or a region the
    // core does not map. Saying nothing is correct; guessing a room is not.
    return null;
  }

  const ids = set.entries
    .filter((entry) => entry.places.has(place))
    .map((entry) => entry.id);

  if (ids.length === 0) return null;
  return { place, ids };
}

/**
 * What the set author calls the current place.
 *
 * Two different "no" answers, and the distinction decides whether the block is
 * shown at all:
 *
 *   `{ named: false, hasTable: false }` — the set names no places on this
 *   address. Nothing more to say; the block runs without a title.
 *
 *   `{ named: false, hasTable: true }` — the set *does* name places and this
 *   value is not one of them. That is the author explicitly saying "anywhere
 *   else", and the caller drops the block.
 *
 * The fallback entry (`*=Exploring Hyrule`) is deliberately **not** used as a
 * name. It reads like one, which is how it got used first: on A Link to the Past
 * it produced "ICI · EXPLORING HYRULE" three lines under a rich presence saying
 * "Exploring the Dark World" — the panel contradicting itself about where the
 * player was standing. Worse, the catch-all value it stands for is the one that
 * attracts whole-run achievements ("complete the game swordless" gates on being
 * in the overworld), so the rows underneath were not local either. A catch-all
 * is not a place.
 *
 * Only a lookup whose argument is exactly a read of the address counts -- a bare
 * `@Location(0xH00040c)`. An arithmetic expression or an accumulator is not a
 * plain naming of that byte.
 */
export type PlaceName =
  | { named: true; name: string }
  | { named: false; hasTable: boolean };

export function placeName(
  script: RichPresenceScript | null,
  address: number,
  place: number,
): PlaceName {
  if (!script) return { named: false, hasTable: false };

  let hasTable = false;

  for (const line of script.display) {
    for (const part of line.parts) {
      if (part.kind !== "macro") continue;
      if (part.value.length !== 1) continue;

      const condition = part.value[0]!;
      if (condition.compare || condition.left.scale) continue;
      const operand = condition.left.operand;
      if (operand.kind !== "memory" || operand.address !== address) continue;
      if (operand.timing !== "current") continue;

      const lookup = script.lookups.get(part.macro);
      if (!lookup) continue;
      hasTable = true;
      const name = lookup.entries.get(place);
      if (name && name.trim() !== "") return { named: true, name: name.trim() };
    }
  }

  return { named: false, hasTable };
}

/**
 * Every place each achievement is bound to, by name, in the set author's words.
 *
 * Fixed for the life of a set, which is why it is published once, in the slow
 * half of the state, and drives the panel's place filter and place sort. Names
 * only: a set whose selector has no lookup gives every achievement an empty
 * list, and the panel then shows neither the filter nor the sort -- a raw
 * "map 24" is not something a player can use. The lookup's catch-all is not a
 * name either; see `placeName`.
 */
export function placesOf(set: HereSet | null, script: RichPresenceScript | null): Map<number, string[]> {
  const out = new Map<number, string[]>();
  if (!set) return out;
  for (const entry of set.entries) {
    const names: string[] = [];
    for (const value of [...entry.places].sort((a, b) => a - b)) {
      const place = placeName(script, set.address, value);
      if (place.named && !names.includes(place.name)) names.push(place.name);
    }
    if (names.length > 0) out.set(entry.id, names);
  }
  return out;
}
