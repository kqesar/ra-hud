import { deepStrictEqual } from "node:assert/strict";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PanelPrefs } from "./panel-prefs.ts";

async function prefsFile(content: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "ra-hud-prefs-")), "panel-prefs.json");
  await writeFile(path, content);
  return path;
}

test("the pins of the game loaded, as the panel keys them", async () => {
  const path = await prefsFile(JSON.stringify({ filter: "missing", pinned: ["355:12", "355:40", "900:9003"] }));
  const prefs = new PanelPrefs(path, () => {});
  await prefs.refresh();
  deepStrictEqual(prefs.pinnedFor(355), [12, 40]);
  deepStrictEqual(prefs.pinnedFor(900), [9003]);
  deepStrictEqual(prefs.pinnedFor(1), []);
});

test("a file not shaped as the panel writes it is reported once, and pins nothing", async () => {
  const path = await prefsFile(JSON.stringify({ pinned: "355:12" }));
  const reports: string[] = [];
  const prefs = new PanelPrefs(path, (message) => reports.push(message));
  await prefs.refresh();
  await prefs.refresh();
  deepStrictEqual(prefs.pinnedFor(355), []);
  deepStrictEqual(reports.length, 1);

  // Half written, then whole: read again because the file moved.
  await writeFile(path, '{"pinned": ["355:');
  await utimes(path, new Date(), new Date(Date.now() + 1_000));
  await prefs.refresh();
  deepStrictEqual(reports.length, 1, "still the same fault: not reported twice");
  await writeFile(path, JSON.stringify({ pinned: ["355:12"] }));
  await utimes(path, new Date(), new Date(Date.now() + 2_000));
  await prefs.refresh();
  deepStrictEqual(prefs.pinnedFor(355), [12]);
});

test("no file yet pins nothing", async () => {
  const prefs = new PanelPrefs(join(tmpdir(), "ra-hud-no-such-dir", "panel-prefs.json"), () => {});
  await prefs.refresh();
  deepStrictEqual(prefs.pinnedFor(355), []);
});

test("a file from a panel older than pins pins nothing, and is not a fault", async () => {
  // The real file on 2026-10-18, written before pins existed.
  const path = await prefsFile(JSON.stringify({ ascending: false, filter: "missing", sortKey: "rarity", typeFilter: "" }));
  const reports: string[] = [];
  const prefs = new PanelPrefs(path, (message) => reports.push(message));
  await prefs.refresh();
  deepStrictEqual([prefs.pinnedFor(355), reports], [[], []]);
});
