import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Peek } from "./rcheevos.ts";
import {
  evaluateRichPresence,
  parseRichPresence,
  richPresenceAddresses,
} from "./richpresence.ts";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

/**
 * A synthetic script and the RAM it is evaluated against. Invented on purpose --
 * see `fixtures/README.md` -- but built to use every construct real sets do:
 * `OrNext` chains, a spaced 16-bit read, lookups with a `*` fallback, macro
 * rendering, `*0.125` scaling, the `A:x/x` "1 if non-zero" idiom and `0xK`.
 *
 * Agreement with rcheevos itself is a separate question, and one a fixture
 * cannot answer; `pnpm verify:live` answers it against a real session.
 */
const script = parseRichPresence(
  readFileSync(join(fixtures, "synthetic-richpresence.txt"), "utf8"),
);
const memory = JSON.parse(
  readFileSync(join(fixtures, "synthetic-memory.json"), "utf8"),
) as { spans: { base: number; data: string }[]; expectedRichPresence: string };

const snapshot = Buffer.from(memory.spans[0]!.data, "hex");
const base = memory.spans[0]!.base;

const peek: Peek = (address, width, timing) => {
  if (timing !== "current") throw new Error("no previous snapshot in this fixture");
  if (address < base || address + width > base + snapshot.length) {
    throw new Error(`0x${address.toString(16)} not in fixture`);
  }
  let value = 0;
  for (let i = 0; i < width; i += 1) value |= snapshot[address - base + i]! << (8 * i);
  return value >>> 0;
};

test("renders the display line whose conditions hold", () => {
  // The two conditional lines are false for this RAM, so evaluation falls
  // through to the unconditional one and every macro has to resolve.
  assert.equal(evaluateRichPresence(script, peek), memory.expectedRichPresence);
});

test("parses every block of the script", () => {
  assert.equal(script.display.length, 3);
  assert.deepEqual([...script.lookups.keys()].sort(), ["Area", "Blade", "Flasks"]);
  assert.equal(script.formats.get("Number"), "VALUE");
});

test("every address the script needs is declared for the memory planner", () => {
  const addresses = richPresenceAddresses(script);
  // Width matters: report 1 for a 16-bit read and the planner fetches a byte too
  // few, so that read fails silently for the rest of the session.
  assert.equal(addresses.get(0x0102), 2);
  assert.equal(addresses.get(0x0101), 1);
  assert.equal(addresses.get(0x0207), 1);
});

test("a lookup falls back to its * row", () => {
  const table = parseRichPresence(
    ["Lookup:Where", "0x02=Castle", "*=Somewhere", "", "Display:", "@Where(0xH0010)"].join("\n"),
  );
  assert.equal(evaluateRichPresence(table, () => 2), "Castle");
  assert.equal(evaluateRichPresence(table, () => 9), "Somewhere");
});

test("a conditional line that cannot be evaluated falls through to the next", () => {
  const fallthrough = parseRichPresence(
    ["Display:", "?0xH9999=1?Unreachable address", "?0xH0010=5?Matched", "Fallback"].join("\n"),
  );
  assert.equal(evaluateRichPresence(fallthrough, () => 5), "Matched");
});

test("a line using a refused construct is dropped at parse time", () => {
  const withHits = parseRichPresence(
    ["Display:", "?0xH0010=1.30.?Held for thirty frames", "Fallback"].join("\n"),
  );
  assert.equal(withHits.display.length, 1);
  assert.equal(evaluateRichPresence(withHits, () => 1), "Fallback");
});

test("a script with no usable line yields null rather than an empty string", () => {
  const broken = parseRichPresence(["Display:", "?0xH0010=1?@Missing(0xH0010)"].join("\n"));
  assert.equal(evaluateRichPresence(broken, () => 1), null);
});
