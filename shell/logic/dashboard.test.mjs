import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { openingTab, revisionLabel, TABS, techLines } from "./dashboard.mjs";

test("the dashboard opens on the tab last chosen", () => {
  strictEqual(openingTab("tech", true), "tech");
  strictEqual(openingTab("evenings", false), "evenings");
  strictEqual(openingTab("game", true), "game");
});

test("with no game, the game tab gives way to the evenings", () => {
  strictEqual(openingTab("game", false), "evenings");
});

test("an unknown saved tab opens the first", () => {
  strictEqual(openingTab("graphs", true), TABS[0].key);
  strictEqual(openingTab(undefined, false), "evenings", "the first is the game tab, which gives way too");
});

test("the deployed revision, short, or the checkout it runs from", () => {
  strictEqual(revisionLabel("3a0656d626e696d1d33fe9e7bc821327885b143e\n"), "3a0656d");
  strictEqual(revisionLabel(""), "arbre de travail (dev)");
  strictEqual(revisionLabel(null), "arbre de travail (dev)");
});

test("the technical lines name each mechanism, and flag the fallbacks", () => {
  const healthy = { detection: "command-interface", logTap: true, hardcoreSource: "log" };
  deepStrictEqual(techLines(healthy, { memory: { available: true, reason: null } }).map(l => l.warn), [false, false, false, false]);
  const slow = techLines({ detection: "rich-presence-freshness", logTap: false, hardcoreSource: "retroarch-config" },
                         { memory: { available: false, reason: "no memory map" } });
  deepStrictEqual(slow.map(l => l.warn), [true, true, false, true]);
  strictEqual(slow[3].value, "illisible : no memory map");
  strictEqual(techLines({ detection: "none", logTap: true, hardcoreSource: "log" }, null).length, 3, "no live payload, no memory line");
  deepStrictEqual(techLines(null, null), []);
});
