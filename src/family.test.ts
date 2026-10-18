import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { familyOf, keepSitting, UNKNOWN_SITTING_MIN_MS } from "./family.ts";

test("the family is the ROM's folder, from the logged path", () => {
  strictEqual(familyOf("/home/u/Emulation/roms/alttpr/alttpr - Daily Challenge_ Oct 16, 2026_eM43RgZ4Gj.sfc", "alttpr - Daily Challenge_ Oct 16"), "alttpr");
  strictEqual(familyOf("/roms/hacks/set.zip#Super Metroid Redesign.sfc", "Super Metroid Redesign"), "hacks", "an archive member: the archive's folder");
});

test("without a path, the name before ' - ', else the whole name", () => {
  strictEqual(familyOf(null, "alttpr - NoGlitches-open-ganon_9MQ9gO1wMD"), "alttpr");
  strictEqual(familyOf(null, "alttpr - Daily Challenge_ Oct 16"), "alttpr", "the name GET_STATUS cut at a comma lands in the same family");
  strictEqual(familyOf(null, "Mystery Prototype"), "Mystery Prototype");
  strictEqual(familyOf("seed.sfc", "seed"), "seed", "a bare file name has no folder");
});

test("a short sitting of unknown content is a test; a known game's always counts", () => {
  strictEqual(keepSitting(true, UNKNOWN_SITTING_MIN_MS - 1), false);
  strictEqual(keepSitting(true, UNKNOWN_SITTING_MIN_MS), true);
  strictEqual(keepSitting(false, 1000), true);
});
