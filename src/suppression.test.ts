import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { UNKNOWN_VERDICT, type RcheevosVerdict } from "./retroarch-log.ts";
import { IDENTIFY_GRACE_MS, suppressionFor, type SuppressionInput } from "./suppression.ts";

/**
 * Hiding the panel is only ever a positive conclusion. Every case below that
 * ends in null is a doubt, and a doubt must leave the panel exactly as it was
 * before this existed.
 */

const SEED = "/roms/alttpr/alttpr - NoGlitches-open-ganon_9MQ9gO1wMD.sfc";
const SEED_NAME = "alttpr - NoGlitches-open-ganon_9MQ9gO1wMD";

function input(overrides: Partial<SuppressionInput> = {}): SuppressionInput {
  return {
    verdict: UNKNOWN_VERDICT,
    statusGame: SEED_NAME,
    sessionAgeMs: 30_000,
    cheevosEnabled: true,
    emptySet: false,
    ...overrides,
  };
}

const unrecognized: RcheevosVerdict = { kind: "unrecognized", content: SEED };
const identifying: RcheevosVerdict = { kind: "identifying", content: SEED };
const identified: RcheevosVerdict = { kind: "identified", gameId: 355, hash: null, content: SEED };

test("an ordinary game shows the panel", () => {
  strictEqual(suppressionFor(input({ verdict: identified })), null);
});

test("a ROM RA does not know hides it", () => {
  strictEqual(suppressionFor(input({ verdict: unrecognized })), "unrecognized");
});

test("a verdict about other content is ignored", () => {
  // The log can still describe the previous ROM for a moment after a switch.
  strictEqual(
    suppressionFor(input({ verdict: unrecognized, statusGame: "Legend of Zelda" })),
    null,
  );
});

test("the panel waits for the verdict, but only for the grace", () => {
  strictEqual(suppressionFor(input({ verdict: identifying, sessionAgeMs: 1_500 })), "identifying");
  strictEqual(suppressionFor(input({ verdict: identifying, sessionAgeMs: IDENTIFY_GRACE_MS })), null);
});

test("no log at all changes nothing", () => {
  strictEqual(suppressionFor(input({ verdict: UNKNOWN_VERDICT })), null);
});

test("achievements switched off hide it", () => {
  strictEqual(suppressionFor(input({ cheevosEnabled: false })), "achievements-off");
});

test("an absent config key is not read as switched off", () => {
  strictEqual(suppressionFor(input({ cheevosEnabled: null })), null);
});

test("rcheevos running for this ROM outranks a stale config", () => {
  // RetroArch writes a toggle made in its menu back on exit only, so the file
  // can say "off" while rcheevos is plainly identifying the game.
  strictEqual(suppressionFor(input({ verdict: identified, cheevosEnabled: false })), null);
  strictEqual(
    suppressionFor(input({ verdict: identifying, sessionAgeMs: 0, cheevosEnabled: false })),
    "identifying",
  );
});

test("an empty set hides it", () => {
  strictEqual(suppressionFor(input({ verdict: identified, emptySet: true })), "no-achievements");
});
