import assert from "node:assert/strict";
import { test } from "node:test";
import { describeCondition, indexCodeNotes, noteLabel } from "./code-notes.ts";
import { parseCondition } from "./rcheevos.ts";

/**
 * The labels below are verbatim from A Link to the Past's real code notes, which
 * is the point: they are free text written by whoever mapped the game, and the
 * renderer has to cope with the styles that actually occur rather than a tidy
 * invented one.
 */
const NOTES = indexCodeNotes([
  { address: 0x00f343, note: "[8-bit] Bombs possessed" },
  { address: 0x00f35c, note: "[8-bit] Bottle 1 contents\r\n0x02=Empty\r\n0x04=Red potion" },
  { address: 0x00f347, note: "[8-bit] Bombos obtained" },
  { address: 0x000020, note: "Link's Y-coordinates [16-Bit]" },
  { address: 0x0000a0, note: "(32) Map ID" },
  { address: 0x00f374, note: "[8-bit] Pendants obtained" },
]);

const describe = (raw: string) => describeCondition(parseCondition(raw), NOTES);

test("a label is the first line, stripped of the size marker", () => {
  // The condition already knows its own width; repeating it wastes the little
  // horizontal room a 291 px bar has.
  assert.equal(noteLabel("[8-bit] Bombs possessed"), "Bombs possessed");
  assert.equal(noteLabel("Link's Y-coordinates [16-Bit]"), "Link's Y-coordinates");
  assert.equal(noteLabel("(32) Map ID"), "Map ID");
});

test("the enumeration under a label is dropped", () => {
  // Real notes list every value the address takes. That is a reference table,
  // not a row in a HUD.
  assert.equal(
    noteLabel("[8-bit] Bottle 1 contents\r\n0x02=Empty\r\n0x04=Red potion"),
    "Bottle 1 contents",
  );
});

test("a note that is only a size marker yields no label", () => {
  assert.equal(noteLabel("[8-bit]"), "");
  assert.equal(noteLabel("   "), "");
  // And such an address must not enter the index at all, or it would render as
  // an empty string where a name was promised.
  assert.equal(indexCodeNotes([{ address: 1, note: "[8-bit]" }]).size, 0);
});

test("an edge test reads as a direction, not as a comparison", () => {
  // The shape that made the radar unreadable, and the most common "one away"
  // condition in a set: RA writes "you picked the item up" this way.
  assert.equal(describe("0xH00f343>d0xH00f343"), "Bombs possessed ↑");
  assert.equal(describe("0xH00f343<d0xH00f343"), "Bombs possessed ↓");
  assert.equal(describe("0xH00f343!=d0xH00f343"), "Bombs possessed change");
});

test("a plain comparison keeps its value", () => {
  assert.equal(describe("0xH00f35c=4"), "Bottle 1 contents = 4");
  assert.equal(describe("0xH00f35c>=2"), "Bottle 1 contents ≥ 2");
});

test("a delta operand says so, because it is a different claim", () => {
  // `d0xH00f347=0` is "it *was* zero last sample", which is half of an edge --
  // rendering it as "Bombos obtained = 0" would state the opposite of the truth
  // at the moment the trigger fires.
  assert.equal(describe("d0xH00f347=0"), "Bombos obtained (avant) = 0");
});

test("a sub-byte read names the bit it is actually testing", () => {
  // A note describes the whole byte. "Pendants obtained" and "Pendants obtained
  // bit 2" are different claims, and the trigger is making the second one.
  assert.equal(describe("0xO00f374=1"), "Pendants obtained bit 2 = 1");
});

test("an address with no note cannot be explained, so it is refused", () => {
  // 14 % of the addresses this reads on ALttP have no note. The caller drops the
  // whole row rather than printing an expression the player cannot read.
  assert.equal(describe("0xH00f29b=1"), null);
  // Half a name is not a name: never mix the two vocabularies in one string.
  assert.equal(describe("0xH00f343=0xH00f29b"), null);
});

test("a hit target travels with the condition", () => {
  assert.equal(describe("0xH00f35c=4.20."), "Bottle 1 contents = 4 ×20");
  // A target of one is a latch -- "did this ever happen" -- and saying "×1"
  // about it would be noise.
  assert.equal(describe("0xH00f35c=4.1."), "Bottle 1 contents = 4");
});

test("a scaled term is refused rather than paraphrased", () => {
  // `0xH0020*0.125` has no short honest rendering, and a wrong claim about a
  // number on screen is worse than no claim.
  assert.equal(describe("0xH000020*0.125=3"), null);
});

test("with no notes at all, nothing is explainable", () => {
  // A game nobody has mapped, or an unreachable Connect API. The radar then has
  // nothing to say and says nothing, rather than printing serialised triggers.
  const none = new Map<number, string>();
  assert.equal(describeCondition(parseCondition("0xH00f343>d0xH00f343"), none), null);
});

test("an accumulator is refused: judged alone it produces nonsense", () => {
  // `M:0xQ00f248=35` is thirty-four chest bits summed, not "bit 4 equals 35",
  // and `M:0=56` is a thirty-two term chain, not zero equalling fifty-six. Both
  // reached the panel once, and both read as a bug in it. Progress like that
  // belongs in the tracker block, which renders it correctly as 24/35.
  assert.equal(describe("M:0xQ00f248=35"), null);
  assert.equal(describe("M:0=56"), null);
  assert.equal(describe("0>51"), null);
});
