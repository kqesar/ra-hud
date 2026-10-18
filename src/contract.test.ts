import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NO_MISSABLES } from "./missables.ts";
import { SCHEMA_VERSION, toLiveState, toSlowState, type HudState } from "./state.ts";

/**
 * The panel reads the state files by field name, and QML forgives everything:
 * `data.logTp` is `undefined`, not an error, and a block quietly never shows.
 * The schema went from 10 to 18 in one day; these tests are what keeps the two
 * sides of the contract naming the same fields.
 */

const SHELL = join(dirname(fileURLToPath(import.meta.url)), "..", "shell");

/**
 * Every QML file in the panel and every logic module it imports, with string
 * literals emptied and comments stripped, so neither a path like "/live.json"
 * nor prose can match.
 */
function panelSources(): Map<string, string> {
  const files = [
    ...readdirSync(SHELL).filter((file) => file.endsWith(".qml")),
    ...readdirSync(join(SHELL, "logic"))
      .filter((file) => file.endsWith(".mjs") && !file.endsWith(".test.mjs"))
      .map((file) => `logic/${file}`),
  ];
  const out = new Map<string, string>();
  for (const name of files) {
    const text = readFileSync(join(SHELL, name), "utf8")
      .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    out.set(name, text);
  }
  return out;
}

/**
 * A state with every field set, typed as `HudState` so that adding a field to
 * the contract fails to compile here until this test knows about it.
 */
const FULL: HudState = {
  schemaVersion: SCHEMA_VERSION,
  updatedAt: "2026-10-18T12:00:00.000Z",
  retroarchRunning: true,
  contentLoaded: true,
  detection: "command-interface",
  session: { system: "super_nes", game: "Vault Quest", startedAt: "2026-10-18T11:00:00.000Z", stats: { unlocks: 0, points: 0, elapsedMs: 0 } },
  syncing: false,
  suppressed: null,
  stale: false,
  hardcore: true,
  hardcoreSource: "retroarch-config",
  profile: { user: "player", totalPoints: 0, rank: null, rankTotal: null, topPct: null, avatarUrl: null, url: "" },
  game: { id: 1, title: "Vault Quest", console: "SNES", boxArtUrl: null, iconUrl: null, richPresence: "", richPresenceAt: null, richPresenceSource: "local", url: "" },
  progress: null,
  recent: [],
  achievements: [],
  consoles: [],
  trackers: [],
  leaderboards: [],
  challenges: [],
  here: null,
  missables: NO_MISSABLES,
  memory: { available: true, reason: null },
  paused: false,
  richPresenceFallback: null,
  logTap: true,
  latestCapture: null,
  recap: null,
  onThisGame: {
    evenings: 1, pastMs: 0, rank: null, players: null, share: null, remainingSeconds: null, byEvening: [],
    lastTime: { presence: "In the Cellar", endedAt: "2026-10-15T21:00:00.000Z" },
  },
  boards: [],
  subsets: [{ gameId: 2, title: "Low%", earned: 0, total: 14, url: "" }],
  weekly: {
    achievementId: 3, title: "Melted Away", description: "", points: 2, badgeUrl: null, url: "",
    gameId: 9, gameTitle: "Vault Quest DS", console: "Nintendo DS", startAt: "2026-10-12T00:00:00.000Z", earned: null,
  },
  award: "beaten",
  overview: {
    week: { ms: 0, evenings: 0, unlocks: 0, points: 0, games: [] },
    month: { ms: 0, evenings: 0, unlocks: 0, points: 0, games: [{ title: "Vault Quest", ms: 0, unlocks: 0, points: 0 }] },
  },
  requests: { total: 1, byEndpoint: [{ name: "API_GetUserSummary", count: 1 }], throttled: 0, at: "2026-10-18T12:00:00.000Z" },
  suggestions: { shown: 4, hits: 3, medianMs: 95_000 },
  next: { id: 1, title: "", description: "", badgeUrl: null, url: "", type: "", points: 5, reason: "order", missing: ["X ↑"] },
};

test("every field the panel reads from the state files is one the daemon writes", () => {
  const slow = new Set(Object.keys(toSlowState(FULL)));
  const live = new Set(Object.keys(toLiveState(FULL)));
  const missing: string[] = [];
  for (const [file, text] of panelSources()) {
    for (const [, root, field] of text.matchAll(/\b(data|live|liveData)\.([A-Za-z_]\w*)/g)) {
      const known = root === "data" ? slow : live;
      if (!known.has(field!)) missing.push(`${file}: ${root}.${field}`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});

/** The members a singleton declares: properties (readonly or not), aliases, functions, signals. */
function declaredMembers(source: string): Set<string> {
  const names = new Set<string>();
  for (const [, name] of source.matchAll(/^\s*(?:readonly\s+)?property\s+(?:[\w<>.]+)\s+(\w+)/gm)) names.add(name!);
  for (const [, name] of source.matchAll(/^\s*function\s+(\w+)/gm)) names.add(name!);
  for (const [, name] of source.matchAll(/^\s*signal\s+(\w+)/gm)) names.add(name!);
  return names;
}

test("every singleton member the panel uses is one the singleton declares", () => {
  const sources = panelSources();
  const singletons = [...sources]
    .filter(([, text]) => /^\s*pragma Singleton/m.test(text))
    .map(([file, text]) => [file.replace(/\.qml$/, ""), declaredMembers(text)] as const);
  assert.ok(singletons.length >= 5, "the singletons were found");

  const unknown: string[] = [];
  for (const [file, text] of sources) {
    for (const [name, members] of singletons) {
      for (const [, member] of text.matchAll(new RegExp(`\\b${name}\\.(\\w+)`, "g"))) {
        if (!members.has(member!)) unknown.push(`${file}: ${name}.${member}`);
      }
    }
  }
  assert.deepEqual([...new Set(unknown)], []);
});

test("every logic function the panel calls is one its module exports", async () => {
  const unknown: string[] = [];
  let imports = 0;
  for (const [file, raw] of panelSources()) {
    if (!file.endsWith(".qml")) continue;
    // Read the imports from the unstripped file: the path is a string literal.
    const source = readFileSync(join(SHELL, file), "utf8");
    for (const [, path, alias] of source.matchAll(/^import\s+"(logic\/[\w-]+\.mjs)"\s+as\s+(\w+)/gm)) {
      imports++;
      const exported = new Set(Object.keys(await import(pathToFileURL(join(SHELL, path!)).href)));
      for (const [, member] of raw.matchAll(new RegExp(`\\b${alias}\\.(\\w+)`, "g"))) {
        if (!exported.has(member!)) unknown.push(`${file}: ${alias}.${member} (${path})`);
      }
    }
  }
  assert.ok(imports >= 4, "the logic imports were found");
  assert.deepEqual([...new Set(unknown)], []);
});

test("the panel watches every logic module for its reload", () => {
  const modules = readdirSync(join(SHELL, "logic"))
    .filter((file) => file.endsWith(".mjs") && !file.endsWith(".test.mjs"))
    .map((file) => file.replace(/\.mjs$/, ""))
    .sort();
  const shell = readFileSync(join(SHELL, "shell.qml"), "utf8");
  const listed = /model:\s*\[([^\]]*)\]\s*\n\s*\n\s*delegate:\s*Component\s*\{\s*FileView/.exec(shell);
  assert.ok(listed, "the watch list was found in shell.qml");
  const watched = [...listed[1]!.matchAll(/"([\w-]+)"/g)].map(([, name]) => name!).sort();
  assert.deepEqual(watched, modules);
});

test("the panel reads the time from Clock alone, so a capture can freeze it", () => {
  const direct = [...panelSources()]
    .filter(([file, text]) => file.endsWith(".qml") && file !== "Clock.qml" && /\bDate\.now\(\)/.test(text))
    .map(([file]) => file);
  assert.deepEqual(direct, []);
});
