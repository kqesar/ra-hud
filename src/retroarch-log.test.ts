import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { parseUnlockLines } from "./retroarch-log.ts";

/**
 * The log format is not an API contract -- it can change on any RetroArch
 * update. These cases pin the shapes observed in RetroArch 1.22.2 so a break
 * shows up here rather than as a HUD that silently stopped reacting.
 */

test("reads the id and title off the awarding line", () => {
  const events = parseUnlockLines(
    "[INFO] [RCHEEVOS] Awarding achievement 12345: Defeat the First Boss\n",
  );
  deepStrictEqual(events, [{ achievementId: 12345, title: "Defeat the First Boss" }]);
});

test("reads the id off the awarded line, which carries no title", () => {
  const events = parseUnlockLines(
    "[INFO] [RCHEEVOS] Achievement 777 awarded, new score: 4200\n",
  );
  deepStrictEqual(events, [{ achievementId: 777, title: null }]);
});

test("both lines of one unlock collapse into a single event, title kept", () => {
  const events = parseUnlockLines(
    [
      "[INFO] [RCHEEVOS] Achievement 42 awarded, new score: 100",
      "[INFO] [RCHEEVOS] Awarding achievement 42: Café Crème",
      "[INFO] [RCHEEVOS] Achievement 42 awarded after 3 attempts, new score: 100",
    ].join("\n"),
  );
  deepStrictEqual(events, [{ achievementId: 42, title: "Café Crème" }]);
});

test("a failed unlock is never reported as a success", () => {
  const events = parseUnlockLines(
    [
      "[INFO] [RCHEEVOS] Error awarding achievement 999: server unreachable",
      "[INFO] [RCHEEVOS] Error awarding achievement 999: timeout, retrying in 5 seconds",
      "[INFO] [RCHEEVOS] Achievement 999 unlock blocked by client",
    ].join("\n"),
  );
  deepStrictEqual(events, []);
});

test("unrelated log traffic is ignored", () => {
  const events = parseUnlockLines(
    [
      "[INFO] [Environ]: GET_VARIABLE: snes9x_overclock_cycles",
      "[INFO] [RCHEEVOS] Load started, hardcore active",
      "[INFO] [RCHEEVOS] Downloaded 42 badges",
      "[INFO] [Audio]: Started playback",
      "",
    ].join("\n"),
  );
  deepStrictEqual(events, []);
});

test("a line without the RCHEEVOS tag never counts, however it reads", () => {
  const events = parseUnlockLines(
    "[INFO] [Core] Awarding achievement 5: something from a core log\n",
  );
  deepStrictEqual(events, []);
});

test("several distinct unlocks in one chunk all come through", () => {
  const events = parseUnlockLines(
    [
      "[INFO] [RCHEEVOS] Awarding achievement 1: First",
      "[INFO] [RCHEEVOS] Awarding achievement 2: Second",
      "[INFO] [RCHEEVOS] Awarding achievement 3: Third",
    ].join("\n"),
  );
  strictEqual(events.length, 3);
  deepStrictEqual(
    events.map((e) => e.achievementId),
    [1, 2, 3],
  );
});

test("a title-less awarding line still yields the unlock", () => {
  const events = parseUnlockLines("[INFO] [RCHEEVOS] Awarding achievement 8\n");
  deepStrictEqual(events, [{ achievementId: 8, title: null }]);
});

test("nonsense ids are rejected rather than published as achievement 0", () => {
  const events = parseUnlockLines(
    "[INFO] [RCHEEVOS] Awarding achievement 0: not a real achievement\n",
  );
  deepStrictEqual(events, []);
});

// ---------------------------------------------------------------------------
// Following a live file
// ---------------------------------------------------------------------------

/**
 * `parseUnlockLines` above is pure and easy; the tail is where the real bugs
 * live, and it is what carries an unlock to the panel before the server knows.
 * These exercise it against a real file on disk.
 */
import { mkdtemp, appendFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogTail } from "./retroarch-log.ts";

async function scratchLog(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ra-hud-log-"));
  const path = join(dir, "retroarch.log");
  await writeFile(path, "[INFO] [RCHEEVOS] Load started, hardcore active\n", "utf8");
  return path;
}

test("the first poll starts at the end, so an old session is not replayed", async () => {
  const path = await scratchLog();
  await appendFile(path, "[INFO] [RCHEEVOS] Awarding achievement 111: Old News\n");

  const tail = createLogTail();
  const first = await tail.poll(path);
  deepStrictEqual(first.unlocks, [], "history must not resurrect as fresh unlocks");

  await rm(join(path, ".."), { recursive: true, force: true });
});

test("an unlock appended after attach comes through", async () => {
  const path = await scratchLog();
  const tail = createLogTail();
  await tail.poll(path);

  await appendFile(path, "[INFO] [RCHEEVOS] Awarding achievement 2296: Mirror World\n");
  const events = await tail.poll(path);

  deepStrictEqual(events.unlocks, [{ achievementId: 2296, title: "Mirror World" }]);
  await rm(join(path, ".."), { recursive: true, force: true });
});

test("unlocks and leaderboard events arrive from the same read", async () => {
  const path = await scratchLog();
  const tail = createLogTail();
  await tail.poll(path);

  await appendFile(
    path,
    "[INFO] [RCHEEVOS] Leaderboard 65174 started: Moldorm Speedrun\n" +
      "[INFO] [RCHEEVOS] Awarding achievement 2294: Magical Shield\n",
  );
  const events = await tail.poll(path);

  strictEqual(events.unlocks.length, 1);
  strictEqual(events.leaderboards.length, 1);
  strictEqual(events.leaderboards[0]?.kind, "started");
  await rm(join(path, ".."), { recursive: true, force: true });
});

test("a line split across two polls is not lost", async () => {
  const path = await scratchLog();
  const tail = createLogTail();
  await tail.poll(path);

  await appendFile(path, "[INFO] [RCHEEVOS] Awarding achie");
  deepStrictEqual((await tail.poll(path)).unlocks, [], "an incomplete line waits");

  await appendFile(path, "vement 2293: The Magic of the Boom\n");
  deepStrictEqual((await tail.poll(path)).unlocks, [
    { achievementId: 2293, title: "The Magic of the Boom" },
  ]);
  await rm(join(path, ".."), { recursive: true, force: true });
});

test("an accented title split mid-character survives", async () => {
  const path = await scratchLog();
  const tail = createLogTail();
  await tail.poll(path);

  const line = Buffer.from("[INFO] [RCHEEVOS] Awarding achievement 42: Épée légendaire\n", "utf8");
  await appendFile(path, line.subarray(0, 40));
  await tail.poll(path);
  await appendFile(path, line.subarray(40));

  deepStrictEqual((await tail.poll(path)).unlocks, [
    { achievementId: 42, title: "Épée légendaire" },
  ]);
  await rm(join(path, ".."), { recursive: true, force: true });
});

test("a relaunch truncates the log, and the new session is read from the top", async () => {
  const path = await scratchLog();
  const tail = createLogTail();
  await tail.poll(path);
  await appendFile(path, "[INFO] [RCHEEVOS] Awarding achievement 1: First\n");
  await tail.poll(path);

  // RetroArch reopens the fixed-name log and starts over.
  await writeFile(path, "[INFO] [RCHEEVOS] Awarding achievement 2: After relaunch\n", "utf8");
  deepStrictEqual((await tail.poll(path)).unlocks, [
    { achievementId: 2, title: "After relaunch" },
  ]);
  await rm(join(path, ".."), { recursive: true, force: true });
});

test("detaching and a vanished file are both harmless", async () => {
  const tail = createLogTail();
  deepStrictEqual(await tail.poll(null), { unlocks: [], leaderboards: [] });
  deepStrictEqual(await tail.poll("/nonexistent/retroarch.log"), {
    unlocks: [],
    leaderboards: [],
  });
});

// ---------------------------------------------------------------------------
// rcheevos' verdict on the loaded content
// ---------------------------------------------------------------------------

/**
 * Whether RetroAchievements knows the ROM at all. These are the lines of two
 * real sessions from RetroArch 1.22.2 -- an ALttP randomizer seed and the
 * original cartridge -- trimmed to what the verdict reads.
 */
import {
  applyGameLines,
  UNKNOWN_VERDICT,
  verdictMatchesContent,
} from "./retroarch-log.ts";

const RANDO_PATH = "/roms/alttpr/alttpr - Daily Challenge_ Oct 16, 2026_eM43RgZ4Gj.sfc";
const RANDO_SESSION = [
  "[INFO] [RCHEEVOS] Load started, hardcore active",
  `[INFO] [RCHEEVOS] Identifying game: 2097152 bytes at 0x12008680 (${RANDO_PATH})`,
  "[INFO] [RCHEEVOS] Generated hash 0123456789abcdef0123456789abcdef",
  "[INFO] [RCHEEVOS] Fetching data for hash 0123456789abcdef0123456789abcdef",
  "[INFO] [RCHEEVOS] Load failed (-29): Unknown game",
  "[INFO] [RCHEEVOS] Game not recognized, pausing hardcore",
  "[INFO] [RCHEEVOS] Hardcore disabled",
].join("\n");

const CART_PATH =
  "/roms/snes/Legend of Zelda, The - A Link to the Past (USA).zip" +
  "#Legend of Zelda, The - A Link to the Past (USA).sfc";
const CART_SESSION = [
  `[INFO] [RCHEEVOS] Identifying game: 1048576 bytes at 0x7fd3cc93a010 (${CART_PATH})`,
  '[INFO] [RCHEEVOS] Identified game: 355 "The Legend of Zelda: A Link to the Past" ' +
    "(0123456789abcdef0123456789abcdef)",
  "[INFO] [RCHEEVOS] Starting session for game 355",
  "[INFO] [RCHEEVOS] Game 355 loaded, hardcore enabled",
].join("\n");

test("a randomizer seed is unrecognized, and the verdict keeps its path", () => {
  deepStrictEqual(applyGameLines(UNKNOWN_VERDICT, RANDO_SESSION), {
    kind: "unrecognized",
    content: RANDO_PATH,
  });
});

test("the original cartridge is identified, archive path and parentheses intact", () => {
  deepStrictEqual(applyGameLines(UNKNOWN_VERDICT, CART_SESSION), {
    kind: "identified",
    gameId: 355,
    hash: "0123456789abcdef0123456789abcdef",
    content: CART_PATH,
  });
});

test("the hash is the last parenthesis, whatever the title holds", () => {
  const verdict = applyGameLines(
    UNKNOWN_VERDICT,
    '[INFO] [RCHEEVOS] Identified game: 11240 "Castlevania (Prototype) (Beta)" (ABCDEF0123456789ABCDEF0123456789)',
  );
  deepStrictEqual(verdict.kind === "identified" ? verdict.hash : null, "abcdef0123456789abcdef0123456789");
  const bare = applyGameLines(UNKNOWN_VERDICT, "[INFO] [RCHEEVOS] Identified game: 355");
  deepStrictEqual(bare.kind === "identified" ? bare.hash : undefined, null, "no hash, still identified");
});

test("between the hash and RA's answer, the content is still being identified", () => {
  const halfway = RANDO_SESSION.split("\n").slice(0, 4).join("\n");
  deepStrictEqual(applyGameLines(UNKNOWN_VERDICT, halfway), {
    kind: "identifying",
    content: RANDO_PATH,
  });
});

test("either wording of an unknown ROM is enough on its own", () => {
  // One comes from rcheevos, the other from RetroArch: a rewording of one must
  // not bring the panel back on every randomizer seed.
  for (const line of [
    "[INFO] [RCHEEVOS] Load failed (-29): Unknown game",
    "[INFO] [RCHEEVOS] Game not recognized, pausing hardcore",
  ]) {
    strictEqual(applyGameLines(UNKNOWN_VERDICT, line).kind, "unrecognized", line);
  }
});

test("a load that failed for another reason says nothing about the ROM", () => {
  // No network, RA down: the game may well be known. Never hide on that.
  const verdict = applyGameLines(
    UNKNOWN_VERDICT,
    `[INFO] [RCHEEVOS] Identifying game: 2097152 bytes at 0x1 (${RANDO_PATH})\n` +
      "[INFO] [RCHEEVOS] Load failed (-16): Could not connect to server",
  );
  deepStrictEqual(verdict, UNKNOWN_VERDICT);
});

test("unloading the content forgets the verdict", () => {
  const verdict = applyGameLines(
    UNKNOWN_VERDICT,
    `${RANDO_SESSION}\n[INFO] [RCHEEVOS] Unloading game 0`,
  );
  deepStrictEqual(verdict, UNKNOWN_VERDICT);
});

test("the next content's identification replaces the previous verdict", () => {
  const verdict = applyGameLines(
    UNKNOWN_VERDICT,
    `${RANDO_SESSION}\n[INFO] [RCHEEVOS] Unloading game 0\n${CART_SESSION}`,
  );
  strictEqual(verdict.kind, "identified");
});

test("lines from other subsystems are ignored", () => {
  deepStrictEqual(
    applyGameLines(UNKNOWN_VERDICT, "[INFO] [Core] Unknown game controller mapping"),
    UNKNOWN_VERDICT,
  );
});

test("the verdict matches the name GET_STATUS reports, whole or cut at a comma", () => {
  const verdict = applyGameLines(UNKNOWN_VERDICT, RANDO_SESSION);
  strictEqual(
    verdictMatchesContent(verdict, "alttpr - Daily Challenge_ Oct 16, 2026_eM43RgZ4Gj"),
    true,
  );
  strictEqual(
    verdictMatchesContent(
      applyGameLines(UNKNOWN_VERDICT, CART_SESSION),
      "Legend of Zelda, The - A Link to the Past (USA)",
    ),
    true,
  );
  // The cut names the earlier parser produced, observed in the daemon's journal.
  strictEqual(verdictMatchesContent(verdict, "alttpr - Daily Challenge_ Oct 16"), true);
  strictEqual(
    verdictMatchesContent(applyGameLines(UNKNOWN_VERDICT, CART_SESSION), "Legend of Zelda"),
    true,
  );
});

test("a verdict about other content does not match", () => {
  const verdict = applyGameLines(UNKNOWN_VERDICT, RANDO_SESSION);
  strictEqual(verdictMatchesContent(verdict, "Legend of Zelda"), false);
});

test("with nothing to compare, the order of the lines is trusted", () => {
  strictEqual(verdictMatchesContent({ kind: "unrecognized", content: null }, "X"), true);
  strictEqual(verdictMatchesContent({ kind: "unrecognized", content: RANDO_PATH }, ""), true);
  strictEqual(verdictMatchesContent(UNKNOWN_VERDICT, "X"), false);
});

test("the tail reads the verdict already in a file, without replaying its unlocks", async () => {
  const path = await scratchLog();
  // Written before the daemon attached -- the case that made this necessary.
  await appendFile(
    path,
    `${RANDO_SESSION}\n[INFO] [RCHEEVOS] Awarding achievement 111: Old News\n`,
  );

  const tail = createLogTail();
  deepStrictEqual(await tail.poll(path), { unlocks: [], leaderboards: [] });
  strictEqual(tail.verdict().kind, "unrecognized");

  await rm(join(path, ".."), { recursive: true, force: true });
});

test("the tail follows the verdict as new content loads", async () => {
  const path = await scratchLog();
  const tail = createLogTail();
  await tail.poll(path);
  strictEqual(tail.verdict().kind, "unknown");

  await appendFile(path, `${RANDO_SESSION}\n`);
  await tail.poll(path);
  strictEqual(tail.verdict().kind, "unrecognized");

  await appendFile(path, `[INFO] [RCHEEVOS] Unloading game 0\n${CART_SESSION}\n`);
  await tail.poll(path);
  deepStrictEqual(tail.verdict(), {
    kind: "identified",
    gameId: 355,
    hash: "0123456789abcdef0123456789abcdef",
    content: CART_PATH,
  });

  await rm(join(path, ".."), { recursive: true, force: true });
});

test("a relaunch or a detach forgets the verdict", async () => {
  const path = await scratchLog();
  await appendFile(path, `${RANDO_SESSION}\n`);
  const tail = createLogTail();
  await tail.poll(path);
  strictEqual(tail.verdict().kind, "unrecognized");

  // RetroArch truncates the fixed-name log at launch.
  await writeFile(path, "[INFO] [RCHEEVOS] Load started, hardcore active\n", "utf8");
  await tail.poll(path);
  strictEqual(tail.verdict().kind, "unknown");

  await appendFile(path, `${RANDO_SESSION}\n`);
  await tail.poll(path);
  await tail.poll(null);
  strictEqual(tail.verdict().kind, "unknown");

  await rm(join(path, ".."), { recursive: true, force: true });
});

test("a line still being written at attach is read whole on the next poll", async () => {
  const path = await scratchLog();
  await appendFile(path, "[INFO] [RCHEEVOS] Load failed (-29): Unkn");

  const tail = createLogTail();
  await tail.poll(path);
  strictEqual(tail.verdict().kind, "unknown");

  await appendFile(path, "own game\n");
  await tail.poll(path);
  strictEqual(tail.verdict().kind, "unrecognized");

  await rm(join(path, ".."), { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The session's mode, from the lines observed on 2026-10-18 (see applyModeLines)
// ---------------------------------------------------------------------------

import { applyModeLines } from "./retroarch-log.ts";

const SOFTCORE_LOAD = [
  "[INFO] [RCHEEVOS] Hardcore disabled",
  "[INFO] [RCHEEVOS] Unofficial disabled",
  "[INFO] [RCHEEVOS] Load started, hardcore not active",
  '[INFO] [RCHEEVOS] Identified game: 355 "The Legend of Zelda: A Link to the Past" (608c22b8ff930c62dc2de54bcd6eba72)',
  "[INFO] [RCHEEVOS] Game 355 loaded, hardcore disabled",
  "[INFO] [RCHEEVOS] Set 368: 35/109 achievements active, 16 leaderboards",
].join("\n");

test("a softcore launch reads softcore, a hardcore one hardcore", () => {
  strictEqual(applyModeLines(null, SOFTCORE_LOAD), false);
  strictEqual(applyModeLines(null, CART_SESSION), true);
});

test("switching hardcore on mid-game reads hardcore at once", () => {
  const on = [
    "[INFO] Mode Hardcore activé pour les succès, la sauvegarde instantanée et le rembobinage ont été désactivés.",
    "[INFO] [RCHEEVOS] Hardcore enabled, waiting for reset",
    "[INFO] [Core] Réinitialisation.",
    "[INFO] [RCHEEVOS] Resetting runtime",
  ].join("\n");
  strictEqual(applyModeLines(false, on), true);
});

test("pausing hardcore from the Quick Menu reads softcore", () => {
  strictEqual(applyModeLines(true, "[INFO] [RCHEEVOS] Hardcore disabled"), false);
});

test("lines that say nothing about the mode keep it, and other subsystems are ignored", () => {
  strictEqual(applyModeLines(true, "[INFO] [RCHEEVOS] Set 368: 35/109 achievements active"), true);
  strictEqual(applyModeLines(null, "[INFO] [Core] Hardcore disabled"), null);
  strictEqual(applyModeLines(false, "[INFO] [RCHEEVOS] Unloading game 355"), false, "the setting outlives the content");
});

test("an unknown ROM ends in softcore, as rcheevos runs it", () => {
  strictEqual(applyModeLines(null, RANDO_SESSION), false);
});

test("the tail follows the mode, from the backlog on and through a switch", async () => {
  const path = await scratchLog(); // opens with "Load started, hardcore active"
  const tail = createLogTail();
  await tail.poll(path);
  strictEqual(tail.hardcore(), true, "read from the file's backlog when attaching");

  await appendFile(path, "[INFO] [RCHEEVOS] Hardcore disabled\n");
  await tail.poll(path);
  strictEqual(tail.hardcore(), false);

  await tail.poll(null);
  strictEqual(tail.hardcore(), null, "detached: a new launch says nothing yet");
  await rm(join(path, ".."), { recursive: true, force: true });
});
