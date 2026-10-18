import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { THROTTLED_BACKOFF_MS } from "./api-schedule.ts";
import { OWED_RETRY_MS, runOwed, type OwedContext, type OwedJob } from "./owed.ts";
import { RaApiError } from "./ra-api.ts";
import { newSession, type Session } from "./session.ts";

const NOW = 1_000_000;
const signal = new AbortController().signal;

/** A session with A Link to the Past (355) loaded and its standings owed at NOW. */
function owing(): Session {
  const s = newSession("super_nes/alttp", new Date(NOW), null);
  s.liveGameId = 355;
  s.standingsDue = { gameId: 355, at: NOW, attempt: 0 };
  return s;
}

/** A job recording what it was asked and what it applied; `answer` decides the outcome. */
function job(answer: (gameId: number) => Promise<string>) {
  const calls: number[] = [];
  const applied: Array<[string, number]> = [];
  const j: OwedJob<string> = {
    key: "standingsDue",
    label: "standings",
    fetch: (gameId) => {
      calls.push(gameId);
      return answer(gameId);
    },
    apply: (result, gameId) => {
      applied.push([result, gameId]);
    },
  };
  return { j, calls, applied };
}

function context(current: () => Session | null) {
  const logs: string[] = [];
  const c: OwedContext = { current, clock: () => NOW + 5_000, log: (m) => logs.push(m) };
  return { c, logs };
}

test("nothing goes out before the due time, or for a game no longer loaded", async () => {
  const s = owing();
  const { j, calls } = job(async () => "ok");
  const { c } = context(() => s);
  await runOwed(s, j, NOW - 1, signal, c);
  s.liveGameId = 1;
  await runOwed(s, j, NOW, signal, c);
  deepStrictEqual(calls, []);
  deepStrictEqual(s.standingsDue, { gameId: 355, at: NOW, attempt: 0 }, "the debt is kept, not dropped");
});

test("a due fetch runs once, clears the debt first, and applies its answer", async () => {
  const s = owing();
  const { j, calls, applied } = job(async () => "boards");
  const { c } = context(() => s);
  const out = runOwed(s, j, NOW, signal, c);
  strictEqual(s.standingsDue, null, "cleared before the answer lands, so a slow answer is not fetched twice");
  await out;
  await runOwed(s, j, NOW, signal, c);
  deepStrictEqual(calls, [355]);
  deepStrictEqual(applied, [["boards", 355]]);
});

test("an answer for a session or game that has moved on is dropped", async () => {
  const s = owing();
  const { j, applied } = job(async () => "boards");
  let current: Session | null = s;
  const { c } = context(() => current);
  const out = runOwed(s, j, NOW, signal, c);
  current = null; // the game closed while the request was out
  await out;
  deepStrictEqual(applied, []);

  const t = owing();
  const second = job(async () => "boards");
  const out2 = runOwed(t, second.j, NOW, signal, context(() => t).c);
  t.liveGameId = 1; // another game loaded in the same session
  await out2;
  deepStrictEqual(second.applied, []);
});

test("a failure is retried on the schedule, then given up", async () => {
  const s = owing();
  const { j, calls } = job(async () => {
    throw new Error("socket hang up");
  });
  const { c, logs } = context(() => s);
  await runOwed(s, j, NOW, signal, c);
  deepStrictEqual(s.standingsDue, { gameId: 355, at: NOW + 5_000 + OWED_RETRY_MS[0]!, attempt: 1 });
  await runOwed(s, j, s.standingsDue!.at, signal, c);
  deepStrictEqual(s.standingsDue, { gameId: 355, at: NOW + 5_000 + OWED_RETRY_MS[1]!, attempt: 2 });
  await runOwed(s, j, s.standingsDue!.at, signal, c);
  strictEqual(s.standingsDue, null, "past the last retry the game goes without");
  deepStrictEqual(calls, [355, 355, 355]);
  strictEqual(logs[0], "standings unavailable for game 355: socket hang up; retrying in 30 s");
  strictEqual(logs[2], "standings unavailable for game 355: socket hang up");
});

test("a 429 waits for the throttle floor rather than the ordinary retry", async () => {
  const s = owing();
  const { j } = job(async () => {
    throw new RaApiError("Too Many Requests", 429);
  });
  await runOwed(s, j, NOW, signal, context(() => s).c);
  deepStrictEqual(s.standingsDue, { gameId: 355, at: NOW + 5_000 + THROTTLED_BACKOFF_MS, attempt: 1 });
});

test("a fresh request made meanwhile is not overwritten by a retry", async () => {
  const s = owing();
  const fresh = { gameId: 355, at: NOW + 1, attempt: 0 };
  const { j } = job(async () => {
    s.standingsDue = fresh; // a leaderboard submission re-owed the standings
    throw new Error("timeout");
  });
  await runOwed(s, j, NOW, signal, context(() => s).c);
  strictEqual(s.standingsDue, fresh);
});

test("no retry is scheduled for a session that has ended", async () => {
  const s = owing();
  let current: Session | null = s;
  const { j } = job(async () => {
    current = null;
    throw new Error("aborted");
  });
  const { c, logs } = context(() => current);
  await runOwed(s, j, NOW, signal, c);
  strictEqual(s.standingsDue, null);
  strictEqual(logs[0], "standings unavailable for game 355: aborted");
});
