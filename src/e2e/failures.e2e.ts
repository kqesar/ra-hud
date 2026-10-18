import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { GAME_ID } from "./fake-ra.ts";
import { SEED, SEED_LOADED, startHarness } from "./harness.ts";

/**
 * The daemon when things go wrong, each case with a daemon of its own. These
 * are the paths that broke before -- a backoff that retried a throttle within
 * seconds, a log tail stuck on the previous launch's file -- and nothing tested
 * them until now.
 */

const SENTINEL = "/API/API_GetUserProgress.php";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("RA failing marks the state stale, and the panel keeps the last values", async () => {
  const h = await startHarness();
  try {
    await h.until("game", (s) => s.game?.id === GAME_ID && s.achievements.length >= 4);
    // The sentinel runs every 5 s while playing: the first RA call to come back.
    h.ra.fail(SENTINEL, 500);
    const s = await h.until("stale", (s) => s.stale === true, 15_000);
    assert.equal(s.game?.id, GAME_ID, "the game stays on screen");
    assert.equal(s.achievements.length, 4, "with its list");
    // An ordinary failure backs off by one poll interval to begin with.
    await h.untilLogged("sentinel poll failed (1): HTTP 500");
    assert.ok(h.messages().some((m) => /^sentinel poll failed \(1\): HTTP 500.*next try in 60 s$/.test(m)));
  } finally {
    await h.close();
  }
});

test("a 429 holds every poll back for the throttle floor, not the next cadence", async () => {
  const h = await startHarness();
  try {
    await h.until("game", (s) => s.game?.id === GAME_ID && s.achievements.length >= 4);
    const before = h.ra.count(SENTINEL);
    h.ra.fail(SENTINEL, 429);
    await h.until("throttled", () => h.ra.count(SENTINEL) > before, 15_000);
    const throttledAt = h.ra.count(SENTINEL);
    // The floor, not the ordinary backoff's 60 s: what tells the two apart.
    await h.untilLogged("sentinel poll failed (1): HTTP 429");
    assert.ok(h.messages().some((m) => /^sentinel poll failed \(1\): HTTP 429.*next try in 300 s$/.test(m)));
    // The sentinel's own cadence is 5 s; the floor is five minutes. Twelve
    // seconds without a single retry means the floor, not the cadence, holds.
    await sleep(12_000);
    assert.equal(h.ra.count(SENTINEL), throttledAt, "no retry within the floor");
    assert.equal((await h.state())?.stale, true);
  } finally {
    await h.close();
  }
});

test("a relaunched RetroArch's new log is followed, and its verdict taken", async () => {
  const h = await startHarness();
  try {
    await h.until("game", (s) => s.game?.id === GAME_ID);
    // RetroArch writes a fresh retroarch.log at each launch: a new file, a new
    // inode, under the same name. This time it loads a seed RA does not know.
    h.retroarch.load(null);
    await rm(h.logPath);
    await sleep(2_500);
    h.retroarch.load(SEED);
    await writeFile(h.logPath, SEED_LOADED);
    const s = await h.until("new verdict", (s) => s.suppressed === "unrecognized", 15_000);
    assert.equal(s.game, null, "the previous game is not claimed for the new content");
  } finally {
    await h.close();
  }
});
