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
