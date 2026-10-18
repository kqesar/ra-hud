import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyScenario, baseState, DEFAULT_PREFS, type Scenario } from "./scenario.ts";
import { SCHEMA_VERSION, toLiveState, toSlowState } from "./state.ts";

/**
 * A scenario file is hand-written JSON, so a misspelt field would silently
 * change nothing and the scenario would show the base instead. These tests hold
 * every file to the contract's field names.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = join(ROOT, "src", "fixtures", "scenarios");
const NOW = Date.parse("2026-10-18T12:00:00Z");

function scenarios(): [string, Scenario][] {
  return readdirSync(DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => [f, JSON.parse(readFileSync(join(DIR, f), "utf8")) as Scenario]);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

test("every scenario names only fields the contract has", () => {
  const base = baseState(NOW);
  const row = Object.keys(base.achievements[0]!).sort();
  const problems: string[] = [];
  for (const [file, s] of scenarios()) {
    for (const key of Object.keys(s)) {
      if (!["description", "state", "achievementPatch", "extraAchievements", "prefs", "sessionMinutes"].includes(key)) problems.push(`${file}: ${key}`);
    }
    if (typeof s.description !== "string" || s.description === "") problems.push(`${file}: no description`);
    for (const [key, value] of Object.entries(s.state ?? {})) {
      if (!(key in base)) {
        problems.push(`${file}: state.${key}`);
        continue;
      }
      // One level down, wherever the base has an object to compare with.
      const known = (base as Record<string, unknown>)[key];
      if (isObject(value) && isObject(known)) {
        for (const inner of Object.keys(value)) if (!(inner in known)) problems.push(`${file}: state.${key}.${inner}`);
      }
    }
    for (const [id, patch] of Object.entries(s.achievementPatch ?? {})) {
      if (!base.achievements.some((a) => String(a.id) === id)) problems.push(`${file}: achievementPatch ${id}`);
      for (const key of Object.keys(patch)) if (!row.includes(key)) problems.push(`${file}: achievementPatch.${key}`);
    }
    for (const extra of s.extraAchievements ?? []) {
      if (JSON.stringify(Object.keys(extra).sort()) !== JSON.stringify(row)) problems.push(`${file}: extra row ${extra.id}`);
    }
    for (const key of Object.keys(s.prefs ?? {})) if (!(key in DEFAULT_PREFS)) problems.push(`${file}: prefs.${key}`);
  }
  assert.deepEqual(problems, []);
});

test("every scenario builds a state both files can be written from", () => {
  for (const [file, s] of scenarios()) {
    const state = applyScenario(baseState(NOW), s, NOW);
    assert.equal(state.schemaVersion, SCHEMA_VERSION, file);
    assert.equal(toSlowState(state).schemaVersion, SCHEMA_VERSION, file);
    assert.equal(toLiveState(state).gameId, state.game?.id ?? null, file);
  }
  assert.ok(scenarios().length >= 10, "the scenario files were found");
});

test("times that only make sense relative to now are set by the harness", () => {
  const recap = scenarios().find(([f]) => f === "recap.json")![1];
  assert.equal(applyScenario(baseState(NOW), recap, NOW).recap?.until, "2026-10-18T12:10:00.000Z");
  const record = scenarios().find(([f]) => f === "record.json")![1];
  const running = applyScenario(baseState(NOW), record, NOW).leaderboards.find((b) => b.running);
  assert.equal(running?.anchorAt, "2026-10-18T11:59:48.000Z");
});

test("the harness's prefs are the panel's own, defaults included", () => {
  // The JsonAdapter in Prefs.qml is what the panel reads; a pref missing here
  // could not be set by a scenario, and one missing there would be ignored.
  const qml = readFileSync(join(ROOT, "shell", "Prefs.qml"), "utf8");
  const adapter = qml.slice(qml.indexOf("JsonAdapter"));
  const declared = [...adapter.matchAll(/^\s*property\s+[\w<>]+\s+(\w+)\s*:\s*(.+)$/gm)];
  const panel = Object.fromEntries(declared.map(([, name, value]) => [name, JSON.parse(value!.trim())]));
  assert.deepEqual(panel, DEFAULT_PREFS);
});

test("the core progress follows the patched list, subsets left out", () => {
  const award = scenarios().find(([f]) => f === "award.json")![1];
  const state = applyScenario(baseState(NOW), award, NOW);
  const core = state.achievements.filter((a) => a.set === null);
  assert.equal(state.progress?.earned, core.filter((a) => a.unlocked).length);
  const subsets = scenarios().find(([f]) => f === "subsets.json")![1];
  assert.equal(applyScenario(baseState(NOW), subsets, NOW).progress?.total, 12, "the subset's rows are not in the core count");
});
