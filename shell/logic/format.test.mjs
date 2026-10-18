import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { ago, approximate, attemptNote, periodGameLine, periodLine, requestEndpointLine, requestsLine, clock, decimal, percent, placeLabel, playtime, standing, thousands } from "./format.mjs";

const T = " ";

test("thousands are grouped with a narrow no-break space", () => {
  strictEqual(thousands(153970), `153${T}970`);
  strictEqual(thousands(1234567), `1${T}234${T}567`);
  strictEqual(thousands(999), "999");
  strictEqual(thousands(-1234), `-1${T}234`, "no space between the sign and the digits");
  strictEqual(thousands("12345"), `12${T}345`);
  strictEqual(thousands(null), "");
  strictEqual(thousands(undefined), "");
});

test("decimals take a comma, and only the digits the daemon published", () => {
  strictEqual(decimal(15.6), "15,6");
  strictEqual(decimal(1234.5), `1${T}234,5`, "grouping applies to the whole part only");
  strictEqual(decimal(0.05), "0,05");
  strictEqual(decimal(42), "42");
  strictEqual(decimal(null), "");
});

test("a percent sign is set off by the same narrow space", () => {
  strictEqual(percent(15.6), `15,6${T}%`);
  strictEqual(percent(100), `100${T}%`);
  strictEqual(percent(undefined), "");
});

test("playtime stays coarse: minutes under an hour, then hours and padded minutes", () => {
  strictEqual(playtime(2520), "42 min");
  strictEqual(playtime(19500), "5 h 25");
  strictEqual(playtime(36_480), "10 h 08");
  strictEqual(playtime(3570), "1 h 00", "59.5 minutes round up into the hour");
  strictEqual(playtime(null), "");
});

test("a clock keeps stopwatch notation, dot included", () => {
  strictEqual(clock(62_350), "1:02.35");
  strictEqual(clock(16_100), "0:16.10");
  strictEqual(clock(3_849_200), "1:04:09.20");
  strictEqual(clock(-500), "0:00.00", "a clock read before its start shows zero");
});

test("a clock rounding up carries into the minute instead of printing 60 seconds", () => {
  strictEqual(clock(59_996), "1:00.00");
  strictEqual(clock(3_599_996), "1:00:00.00");
  strictEqual(clock(59_994), "0:59.99");
});

test("an approximation is marked once, however the figure arrives", () => {
  strictEqual(approximate("10 h 08", false), "~10 h 08");
  // The regression: a caller that wrote its own "~" got "~~10 h 08".
  strictEqual(approximate("~10 h 08", false), "~10 h 08");
  strictEqual(approximate("1:02.35", true), "1:02.35");
});

test("a place label names the first place and counts the rest", () => {
  strictEqual(placeLabel(["Palais de l'Est"]), "Palais de l'Est");
  strictEqual(placeLabel(["Palais de l'Est", "Hyrule"]), "Palais de l'Est +1");
  strictEqual(placeLabel([]), "");
  strictEqual(placeLabel(undefined), "");
});

test("one attempt claims nothing; later ones state best, median and earlier evenings", () => {
  strictEqual(attemptNote(1, 16_100, 16_100, null), "");
  strictEqual(attemptNote(3, 16_100, 17_000, 16_100), "3 essais · record 0:16.10 · médiane 0:17.00");
  strictEqual(attemptNote(3, 16_100, 17_000, 15_900),
              "3 essais · record 0:16.10 · médiane 0:17.00 · toutes soirées 0:15.90");
});

test("a standing passes RA's figures through and groups the rank", () => {
  strictEqual(standing({ best: "0:16.10", rank: 1234, top: "0:12.00", topUser: "ace" }),
              `record 0:16.10 · #1${T}234   #1 0:12.00 (ace)`);
  strictEqual(standing({ best: null, rank: null, top: "0:12.00", topUser: null }), "#1 0:12.00");
  strictEqual(standing(null), "");
});

test("how long ago, coarsely, by elapsed time", () => {
  strictEqual(ago(30_000), "à l'instant");
  strictEqual(ago(12 * 60_000), "il y a 12 min");
  strictEqual(ago(3 * 3600_000 + 59 * 60_000), "il y a 3 h");
  strictEqual(ago(20 * 3600_000), "il y a 20 h", "not 'hier': elapsed, not calendar");
  strictEqual(ago(3 * 86_400_000), "il y a 3 j");
  strictEqual(ago(65 * 86_400_000), "il y a 2 mois");
  strictEqual(ago(-5000), "à l'instant", "a clock slightly behind the daemon's");
});

test("an overview period reads as time, evenings, then what it earned", () => {
  strictEqual(periodLine({ ms: 9_900_000, evenings: 2, unlocks: 12, points: 1450, games: [] }), `2 h 45 · 2 soirées · 12 succès · 1${T}450 pts`);
  strictEqual(periodLine({ ms: 2_700_000, evenings: 1, unlocks: 0, points: 0, games: [] }), "45 min · 1 soirée");
  strictEqual(periodLine({ ms: 0, evenings: 0, unlocks: 0, points: 0, games: [] }), "rien de joué");
  strictEqual(periodGameLine({ title: "Vault Quest", ms: 7_500_000, unlocks: 4, points: 35 }), "Vault Quest · 2 h 05 · 4 succès");
  strictEqual(periodGameLine({ title: "Sky Garden", ms: 600_000, unlocks: 0, points: 0 }), "Sky Garden · 10 min");
});

test("the request budget reads as a total and the 429s, then each endpoint", () => {
  strictEqual(requestsLine({ total: 1083, byEndpoint: [], throttled: 2, at: "" }), `1${T}083 requêtes · 2 × 429`);
  strictEqual(requestsLine({ total: 1, byEndpoint: [], throttled: 0, at: "" }), "1 requête · 0 × 429");
  strictEqual(requestsLine(null), "");
  strictEqual(requestEndpointLine({ name: "API_GetUserSummary", count: 60 }), "GetUserSummary · 60");
  strictEqual(requestEndpointLine({ name: "connect:patch", count: 1 }), "connect:patch · 1");
});
