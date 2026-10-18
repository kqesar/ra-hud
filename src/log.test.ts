import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { logLine, parseLogLine } from "./log.ts";

const AT = new Date("2026-10-18T20:15:00.000Z");

test("a line is one JSON object: time, level, event, message, fields", () => {
  strictEqual(
    logLine("warn", "ra.throttled", "RA answered 429", { endpoint: "API_GetGameLeaderboards" }, AT, false),
    '{"t":"2026-10-18T20:15:00.000Z","level":"warn","event":"ra.throttled","msg":"RA answered 429","endpoint":"API_GetGameLeaderboards"}',
  );
});

test("under journald a line carries its syslog priority, which journald strips and records", () => {
  strictEqual(logLine("error", "tick.failed", "x", {}, AT, true).slice(0, 4), "<3>{");
  strictEqual(logLine("warn", "ra.failed", "x", {}, AT, true).slice(0, 4), "<4>{");
  strictEqual(logLine("info", "state", "x", {}, AT, true).slice(0, 4), "<6>{");
});

test("lines read back, prefixed or not; anything else is not ours", () => {
  const line = logLine("info", "state", "hello", { game: 355 }, AT, true);
  deepStrictEqual(parseLogLine(line), { t: "2026-10-18T20:15:00.000Z", level: "info", event: "state", msg: "hello", game: 355 });
  strictEqual(parseLogLine("2026-10-17T18:46:04.881Z leaderboard standings unavailable for game 355: HTTP 429"), null);
  strictEqual(parseLogLine("{not json"), null);
});
