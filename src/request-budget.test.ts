import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { budgetLine, endpointOf, RequestBudget } from "./request-budget.ts";

test("the last hour is counted by endpoint, 429s apart, and older requests drop out", () => {
  const budget = new RequestBudget();
  budget.note("API_GetUserSummary", 200, 0);
  budget.note("API_GetUserSummary", 200, 10 * 60_000);
  budget.note("API_GetUserProgress", 429, 20 * 60_000);
  budget.note("connect:patch", 200, 30 * 60_000);
  const at50 = budget.snapshot(50 * 60_000);
  strictEqual(at50.total, 4);
  strictEqual(at50.throttled, 1);
  deepStrictEqual(at50.byEndpoint, [
    { name: "API_GetUserSummary", count: 2 },
    { name: "API_GetUserProgress", count: 1 },
    { name: "connect:patch", count: 1 },
  ]);
  const at65 = budget.snapshot(65 * 60_000);
  strictEqual(at65.total, 3, "the request from 65 minutes ago is out");
});

test("each 429 is reported as it happens", () => {
  const heard: string[] = [];
  const budget = new RequestBudget((name) => heard.push(name));
  budget.note("API_GetUserSummary", 200, 0);
  budget.note("API_GetGameLeaderboards", 429, 1);
  strictEqual(heard.join(), "API_GetGameLeaderboards");
});

test("a web API URL names its endpoint; the key never reaches the name", () => {
  strictEqual(endpointOf("https://retroachievements.org/API/API_GetUserSummary.php?u=x&y=secret"), "API_GetUserSummary");
});

test("the hourly line reads at a glance", () => {
  const budget = new RequestBudget();
  for (let i = 0; i < 3; i += 1) budget.note("API_GetUserSummary", 200, i);
  budget.note("API_GetUserProgress", 429, 5);
  strictEqual(budgetLine(budget.snapshot(10)), "RA, last hour: 4 requests (API_GetUserSummary 3, API_GetUserProgress 1), 1 × 429");
});
