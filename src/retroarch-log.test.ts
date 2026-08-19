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
