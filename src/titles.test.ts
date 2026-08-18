import { strict as assert } from "node:assert";
import { test } from "node:test";
import { titlesLikelyMatch } from "./titles.ts";

test("matches a catalogue title against a ROM filename", () => {
  assert.equal(titlesLikelyMatch("Congo's Caper", "Congo's Caper (USA)"), true);
  assert.equal(
    titlesLikelyMatch("Super Mario World", "Super Mario World (USA) (Rev 1)"),
    true,
  );
});

test("survives the inverted-article ROM naming convention", () => {
  assert.equal(
    titlesLikelyMatch(
      "The Legend of Zelda: A Link to the Past",
      "Legend of Zelda, The - A Link to the Past (USA)",
    ),
    true,
  );
});

test("rejects a different game", () => {
  assert.equal(titlesLikelyMatch("Super James Pond", "Congo's Caper (USA)"), false);
});

test("does not confuse sequels", () => {
  // Word overlap alone rates these at 0.67, which would pass the threshold.
  assert.equal(
    titlesLikelyMatch("Sonic the Hedgehog 2", "Sonic The Hedgehog 3 (USA)"),
    false,
  );
  assert.equal(
    titlesLikelyMatch("Sonic the Hedgehog 2", "Sonic The Hedgehog 2 (World)"),
    true,
  );
});

test("handles missing input", () => {
  assert.equal(titlesLikelyMatch(null, "Congo's Caper (USA)"), false);
  assert.equal(titlesLikelyMatch("Congo's Caper", undefined), false);
  assert.equal(titlesLikelyMatch("", ""), false);
});
