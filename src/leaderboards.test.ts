import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AttemptTracker,
  compileLeaderboards,
  formatValue,
  parseFormat,
  readLeaderboardValue,
  valueMilliseconds,
  valueSection,
} from "./leaderboards.ts";
import { parseLeaderboardLines } from "./retroarch-log.ts";
import type { Peek } from "./rcheevos.ts";

/**
 * Synthetic definitions in the shape real ones take (see `fixtures/README.md`).
 * `VAL:M:0=0` is the important one: it is rcheevos' idiom for "count frames",
 * which is exactly what cannot be recomputed from sampled RAM, and it is what
 * the overwhelming majority of speedrun leaderboards use.
 */
const BOSS_RUSH = {
  ID: 65174,
  Title: "Boss Rush Speedrun",
  Format: "TIME",
  Mem:
    "STA:0x 0102!=32768_0x 00a0=7_0xH0101=3::CAN:0xM0476<d0xM0476::" +
    "SUB:0xH036d>0::VAL:M:0=0",
};

const RAM_BACKED = {
  ID: 99001,
  Title: "Coins Collected",
  Format: "VALUE",
  Mem: "STA:0xH0010=1::CAN:0=1::SUB:0xH0010=2::VAL:A:0x 03e7_A:0x 03e9_0",
};

test("pulls the VAL section out of a ::-separated definition", () => {
  assert.equal(valueSection(BOSS_RUSH.Mem), "M:0=0");
  assert.equal(valueSection("STA:0xH0010=1"), null);
});

test("a per-frame counter compiles to a clock, not to a RAM read", () => {
  const [moldorm] = compileLeaderboards([BOSS_RUSH]);
  assert.ok(moldorm);
  assert.equal(moldorm.value, null, "VAL:M:0=0 reads no memory");
  assert.equal(moldorm.clock, true);
  assert.equal(moldorm.format, "FRAMES");
});

test("a stateless VAL expression is compiled and read exactly", () => {
  const [board] = compileLeaderboards([RAM_BACKED]);
  assert.ok(board?.value);
  assert.equal(board.clock, false);

  const peek: Peek = (address) => (address === 0x03e7 ? 40 : address === 0x03e9 ? 2 : 0);
  assert.equal(readLeaderboardValue(board, peek), 42);
});

test("an unknown format is refused rather than mislabelled", () => {
  assert.throws(() => parseFormat("PARSECS"));
  assert.deepEqual(compileLeaderboards([{ ...BOSS_RUSH, Format: "PARSECS" }]), []);
});

test("hidden leaderboards never reach the panel", () => {
  assert.deepEqual(compileLeaderboards([{ ...BOSS_RUSH, Hidden: true }]), []);
});

test("formats values the way RA does", () => {
  // Observed: RetroArch 1.22.2 logged `Submitting 0:16.10 (966)` for a real
  // Moldorm Speedrun. Our rendering of the same raw value must be identical, or
  // the timer would visibly jump the moment an attempt ends.
  assert.equal(formatValue("FRAMES", 966), "0:16.10");
  assert.equal(formatValue("FRAMES", 3741), "1:02.35"); // 3741/60 s
  assert.equal(formatValue("TIMESECS", 90), "1:30.00");
  assert.equal(formatValue("MILLISECS", 12345), "2:03.45"); // hundredths
  assert.equal(formatValue("SCORE", 4200), "004200");
  assert.equal(formatValue("VALUE", 42), "42");
  assert.equal(formatValue("MINUTES", 135), "2h15");
  // Fixed-point: Super Mario World uses FIXED2 for 73 of its 76 leaderboards,
  // and refusing the format cost that whole set its timers.
  assert.equal(formatValue("FIXED2", 12345), "123.45");
  assert.equal(formatValue("FIXED1", 42), "4.2");
  assert.equal(formatValue("FIXED3", 1), "0.001");
  assert.equal(formatValue("TENS", 42), "420");
});

/**
 * The log lines are RetroArch 1.22.2's own format strings. They are the only
 * exact source for a leaderboard attempt, so their shapes are pinned here: a
 * change on a RetroArch update must surface as a failing test rather than as a
 * timer that quietly stopped appearing.
 */
test("parses the leaderboard log lines", () => {
  // Copied verbatim out of a real RetroArch 1.22.2 log, from an actual Moldorm
  // attempt: five aborted runs and one submission. Reality is the contract here,
  // not the format strings these were first derived from.
  const chunk = [
    "[INFO] [RCHEEVOS] Leaderboard 65174 started: Moldorm Speedrun",
    "[INFO] [RCHEEVOS] Leaderboard 65174 canceled: Moldorm Speedrun",
    "[INFO] [RCHEEVOS] Submitting 0:16.10 (966) for leaderboard 65174: Moldorm Speedrun",
    "[INFO] [RCHEEVOS] Disabled leaderboard 65177. Invalid address 00036d",
  ].join("\n");

  assert.deepEqual(parseLeaderboardLines(chunk), [
    { kind: "started", leaderboardId: 65174, title: "Moldorm Speedrun" },
    { kind: "canceled", leaderboardId: 65174, title: "Moldorm Speedrun" },
    {
      kind: "submitted",
      leaderboardId: 65174,
      title: "Moldorm Speedrun",
      formatted: "0:16.10",
      raw: 966,
    },
    { kind: "disabled", leaderboardId: 65177 },
  ]);
});

test("an error line is never read as a successful attempt", () => {
  const chunk = [
    "[INFO] [RCHEEVOS] Error submitting leaderboard entry 65174: server unreachable",
    "[INFO] [RCHEEVOS] Error constructing submit leaderboard entry for leaderboard 65174: bad",
  ].join("\n");
  assert.deepEqual(parseLeaderboardLines(chunk), []);
});

test("unrelated rcheevos lines are ignored", () => {
  const chunk = "[INFO] [RCHEEVOS] Set 368: 80/109 achievements active, 16 leaderboards";
  assert.deepEqual(parseLeaderboardLines(chunk), []);
});

test("the clock freezes on pause and resumes where it stopped", () => {
  const [moldorm] = compileLeaderboards([BOSS_RUSH]);
  assert.ok(moldorm);
  const tracker = new AttemptTracker();

  tracker.start(moldorm, 1_000);
  assert.equal(tracker.list()[0]?.running, true);

  // Two seconds in, the player pauses.
  tracker.setPaused(true, 3_000);
  const paused = tracker.list()[0]!;
  assert.equal(paused.running, false);
  assert.equal(paused.elapsedMs, 2_000);

  // Ten seconds later they resume: the anchor moves so no time is credited.
  tracker.setPaused(false, 13_000);
  const resumed = tracker.list()[0]!;
  assert.equal(resumed.running, true);
  assert.equal(resumed.anchorAt, 11_000, "13000 - 2000 elapsed");
});

test("a cancel ends the attempt immediately", () => {
  const [moldorm] = compileLeaderboards([BOSS_RUSH]);
  const tracker = new AttemptTracker();
  tracker.start(moldorm!, 0);
  assert.equal(tracker.size, 1);
  tracker.stop(moldorm!.id);
  assert.equal(tracker.size, 0);
});

test("a submit keeps the exact figure on screen, then drops it", () => {
  const [moldorm] = compileLeaderboards([BOSS_RUSH]);
  const tracker = new AttemptTracker();
  tracker.start(moldorm!, 1_000);
  tracker.submit(moldorm!.id, "1:02.35", 63_350);

  const finished = tracker.list(63_400)[0]!;
  assert.equal(finished.submitted, "1:02.35");
  assert.equal(finished.running, false);
  assert.equal(finished.elapsedMs, 62_350);

  assert.deepEqual(tracker.list(80_000), [], "the result does not linger forever");
});

test("pausing does not disturb an attempt that already finished", () => {
  const [moldorm] = compileLeaderboards([BOSS_RUSH]);
  const tracker = new AttemptTracker();
  tracker.start(moldorm!, 1_000);
  tracker.submit(moldorm!.id, "1:02.35", 63_350);
  tracker.setPaused(true, 64_000);
  assert.equal(tracker.list(64_100)[0]?.elapsedMs, 62_350);
});

test("a value is converted to milliseconds only when it measures time", () => {
  // The session history keeps durations in one unit so a best and a median mean
  // something across attempts. The scales have to match `formatValue` exactly,
  // and RA's MILLISECS is in fact centiseconds -- the trap this pins.
  assert.equal(valueMilliseconds("TIMESECS", 90), 90_000);
  assert.equal(valueMilliseconds("FRAMES", 966), 16_100);
  assert.equal(valueMilliseconds("MILLISECS", 1610), 16_100);
  // A score has no duration, and inventing one would put a "record 0:42.00" next
  // to a rupee count.
  assert.equal(valueMilliseconds("SCORE", 4200), null);
  assert.equal(valueMilliseconds("VALUE", 12), null);
});

test("a leaderboard carries which direction counts as an improvement", () => {
  const [board] = compileLeaderboards([
    {
      ID: 1,
      Title: "Boss Rush",
      Format: "FRAMES",
      Mem: "STA:0xH0010=1::CAN:0=1::SUB:0xH0010=2::VAL:M:0=0",
    },
  ]);
  // Every time-formatted board wants the smallest figure, and RA omits the flag
  // often enough that the fallback is what actually runs.
  assert.equal(board?.lowerIsBetter, true);

  const [score] = compileLeaderboards([
    {
      ID: 2,
      Title: "High Score",
      Format: "SCORE",
      Mem: "STA:0xH0010=1::CAN:0=1::SUB:0xH0010=2::VAL:0xH0020",
      LowerIsBetter: false,
    },
  ]);
  assert.equal(score?.lowerIsBetter, false);
});
