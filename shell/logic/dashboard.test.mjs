import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { openingTab, revisionLabel, suggestionLine, TABS, techLines } from "./dashboard.mjs";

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

test("the suggestions' record reads as a share and a delay", () => {
  strictEqual(suggestionLine({ shown: 12, hits: 9, medianMs: 140_000 }), "12 affichées · 9 suivies du succès (75 %) · délai médian 2 min");
  strictEqual(suggestionLine({ shown: 1, hits: 1, medianMs: 40_000 }), "1 affichée · 1 suivie du succès (100 %) · délai médian 40 s");
  strictEqual(suggestionLine({ shown: 3, hits: 0, medianMs: null }), "3 affichées · 0 suivie du succès (0 %)");
  strictEqual(suggestionLine({ shown: 0, hits: 0, medianMs: null }), "");
  strictEqual(suggestionLine(null), "");
});
