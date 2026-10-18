import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  ApiSchedule,
  BURST_DURATION_MS,
  BURST_SENTINEL_MS,
  MAX_BACKOFF_MS,
  THROTTLED_BACKOFF_MS,
} from "./api-schedule.ts";

const POLL = 60_000;
const SENTINEL = 15_000;

test("failures double the delay, up to ten minutes", () => {
  const schedule = new ApiSchedule(POLL, SENTINEL);
  const delays = [1, 2, 3, 4, 5, 6].map(() => schedule.failed(false, 0));
  strictEqual(delays.join(","), [60_000, 120_000, 240_000, 480_000, MAX_BACKOFF_MS, MAX_BACKOFF_MS].join(","));
  strictEqual(schedule.consecutiveFailures, 6);
  strictEqual(schedule.apiFailing, true);
});

test("all three polled calls move together", () => {
  const schedule = new ApiSchedule(POLL, SENTINEL);
  schedule.failed(false, 1_000);
  strictEqual(schedule.summaryAt, 61_000);
  strictEqual(schedule.sentinelAt, 61_000);
  strictEqual(schedule.gameSetAt, 61_000);
});

test("a backoff never pulls a later due time earlier", () => {
  const schedule = new ApiSchedule(POLL, SENTINEL);
  schedule.gameSetAt = 500_000;
  schedule.failed(false, 0);
  strictEqual(schedule.gameSetAt, 500_000);
  strictEqual(schedule.summaryAt, 60_000);
});

/** RA throttles readily; the ordinary curve would retry a 429 within a minute. */
test("a 429 waits at least five minutes, even as the first failure", () => {
  const schedule = new ApiSchedule(POLL, SENTINEL);
  strictEqual(schedule.failed(true, 0), THROTTLED_BACKOFF_MS);
  strictEqual(schedule.summaryAt, THROTTLED_BACKOFF_MS);
});

test("one success clears the failure state", () => {
  const schedule = new ApiSchedule(POLL, SENTINEL);
  schedule.failed(false, 0);
  schedule.failed(false, 0);
  schedule.succeeded();
  strictEqual(schedule.consecutiveFailures, 0);
  strictEqual(schedule.apiFailing, false);
  strictEqual(schedule.failed(false, 0), POLL, "the curve starts over");
});

test("an unlock tightens the sentinel for a minute", () => {
  const schedule = new ApiSchedule(POLL, SENTINEL);
  strictEqual(schedule.sentinelInterval(0), SENTINEL);
  schedule.burst(10_000);
  strictEqual(schedule.sentinelInterval(10_000), BURST_SENTINEL_MS);
  strictEqual(schedule.sentinelInterval(10_000 + BURST_DURATION_MS - 1), BURST_SENTINEL_MS);
  strictEqual(schedule.sentinelInterval(10_000 + BURST_DURATION_MS), SENTINEL);
});

test("a burst never slows a sentinel configured faster than it", () => {
  const schedule = new ApiSchedule(POLL, 2_000);
  schedule.burst(0);
  strictEqual(schedule.sentinelInterval(0), 2_000);
});

test("new content asks at once and forgets the burst, but keeps the failure count", () => {
  const schedule = new ApiSchedule(POLL, SENTINEL);
  schedule.failed(false, 0);
  schedule.burst(0);
  schedule.newContent();
  strictEqual(schedule.summaryAt, 0);
  strictEqual(schedule.sentinelAt, 0);
  strictEqual(schedule.gameSetAt, 0);
  strictEqual(schedule.sentinelInterval(0), SENTINEL);
  strictEqual(schedule.failed(false, 0), 2 * POLL, "the curve continues");
});
